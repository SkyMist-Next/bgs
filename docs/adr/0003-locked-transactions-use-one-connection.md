# A transaction holding row locks uses only its own connection

## Context

On 2026-11-28 and 2026-11-29 production bgs-social logged 66 "MySQL dependency unavailable" episodes, with a median of 48 seconds, and two pods exited. The database was healthy.

A live `information_schema.innodb_trx` / `innodb_lock_waits` capture on 2026-11-29 found the cause:

- **The lock holder.** `SocialRuntime.reconcileRow` held one presence subscription row `FOR UPDATE`. Its connection sat idle while Node built the snapshot.
- **Its Node-side wait.** The snapshot opened a second transaction, on another pool connection, to take the subject's `Account` row `FOR UPDATE`.
- **The other side.** That account's Unsubscribe held the `Account` row and waited for the subscription row.
- **The queue.** Eight more `Account` lock waiters filled both pods' Sequelize pools, which default to a maximum of five connections.

InnoDB sees only the two row locks. It cannot see that one transaction is waiting in Node for another connection, so it detects no deadlock. Every participant waits the full `innodb_lock_wait_timeout` of 50 seconds. Meanwhile the readiness probe cannot get a connection, and after 60 seconds unhealthy the worker exits.

The codebase had the same shape in other places:

- realm RPCs read the realm directory on a second connection while holding outcome and session locks;
- legacy chat ran liveness, friendship, session-block and route reads on other connections while holding up to twelve `Account` locks.

## Decision

Two rules apply to any transaction that holds row locks:

- **One connection.** All of its SQL runs on that transaction, including reads made by helpers it calls. It never waits for another pool connection, and it never waits for a lock that another transaction of ours may be waiting to release.
- **Lock order.** Locks are taken `Account` rows first, in ascending id order, then child rows.

Waits outside the database stay bounded while locks are held: Redis is 2 s and AMQP publish confirmation is 2 s.

Where a step must open its own transaction, or must lock an `Account`, it runs before the locks are taken:

- `reconcileRow` computes the snapshot with nothing locked. A short claim then locks the row (`SKIP LOCKED`), skips delivery when the route or the stored snapshot changed since the compute, and diffs, notifies and persists.
- Expiry selects expired subscription ids without locking and deletes them by primary key. The ranged `DELETE … WHERE expires_at < ? LIMIT n` took the `expires_at` index before PRIMARY, the reverse of the reconcile `UPDATE`, which caused thousands of InnoDB deadlocks.

## Considered options

- **Thread the transaction into the projectors.** Rejected. It would make presence `state()` lock the subject `Account` while the subscription row is already held, which is the wrong order. The cross-account case, two friends reconciling each other, would then deadlock inside InnoDB instead.
- **Optimistic `revision` column on subscriptions.** Rejected. Comparing the stored route and snapshot gives the same stale-compute protection without a migration.
- **A larger pool.** Rejected. The runtime database user is capped at 100 connections across all pods, and a larger pool only lengthens the queue before the same cycle.
- **A separate pool for the readiness probe.** Rejected. A probe that never sees a starved pool would hide this failure. The probe now logs the pool counters instead.

## Consequences

Persisted reconciliation snapshots still change only after confirmed delivery. A compute that turns out to be stale is not retried within the pulse: the next pass, or a post-mutation reconcile, picks it up.

Legacy chat `send` still publishes inside its `Account` locks, for ordering and its send claim, so its locks are held for up to the bounded publication time.
