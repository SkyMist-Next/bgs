'use strict';

// The two timed jobs on support cases (SkyMist-Next/bgs#32), built like the login history
// pruning: in-process, in batches, safe on several replicas, yielding to a busy pool.
//
// - Expiry: a case `answered` for SUPPORT_ANSWERED_DAYS with nothing from the player is closed
//   with outcome `resolved`, and a `change` event `expired` by `system` is appended. The period
//   is measured from the case's `updated_at`, its last change: every writer sets it, so a staff
//   reply, note, escalation or assignment starts the period again. A player's submission makes
//   the case `open`, so an `answered` case has had nothing from the player since.
// - Retention: SUPPORT_RETENTION_DAYS after a case closed, and after every sanction naming it
//   ended (SANCTION_END below), the content is deleted: each event's `body` and `attachment`,
//   the case's `contact` and `summary`. `content_deleted_at` is stamped; the rest of the case
//   row and the events' `details` stay. A sanction in force, a permanent one included, keeps
//   the content.
//
// ADR 0003: ids are selected with a plain read, then each case is changed by primary key in a
// transaction of its own, on that transaction's connection only, with the case row locked and
// the selection checked again under the lock. Expiry frees the account's open slot, so it locks
// the account row first, as a realm submission and admin's reopen do. Neither job logs content.

const { QueryTypes } = require('sequelize');
const {
    daySetting,
    poolBusy,
    sqlTime,
    deadlock,
    deadlineExceeded,
} = require('./login-history');
const { failureDetail } = require('./failure-detail');

const DEFAULT_ANSWERED_DAYS = 7;
const DEFAULT_RETENTION_DAYS = 365;
const DAY_MS = 86400000;
// Cases per id lookup. Each case is still its own short transaction.
const CASE_BATCH = 500;
// Events cleared per statement within one case's transaction.
const EVENT_BATCH = 1000;
const PAUSE_MS = 250;
const INTERVAL_MS = 3600000;
const MIN_DELAY_MS = 60000;
const CLOSE_TIMEOUT_MS = 2000;
const DEADLINE_LOG_INTERVAL_MS = 86400000;
// Server-side deadlines, in seconds (MariaDB max_statement_time), as for login history. They
// abort lock and metadata-lock waits, so a job never holds a pooled connection for long. A run
// that hits one ends (the case's transaction rolls back) and the next hour retries.
const SELECT_DEADLINE_S = 5;
const LOCK_DEADLINE_S = 5;
const WRITE_DEADLINE_S = 15;
const ID = /^[0-9]{1,19}$/;

// SET STATEMENT applies the deadline to this statement only; nothing stays set on the connection.
const deadline = (seconds, sql) => `SET STATEMENT max_statement_time=${seconds} FOR ${sql}`;

// support_cases_queue (state, category, updated_at, id). account_id never changes on a case.
const SELECT_ANSWERED = deadline(SELECT_DEADLINE_S, `SELECT id, account_id FROM support_cases
    WHERE state = 'answered' AND updated_at < ? ORDER BY updated_at, id LIMIT ?`);
const LOCK_ACCOUNT = deadline(LOCK_DEADLINE_S, 'SELECT id FROM accounts WHERE id = ? FOR UPDATE');
const LOCK_ANSWERED = deadline(LOCK_DEADLINE_S, `SELECT state = 'answered' AND updated_at < ? AS due,
    CAST(updated_at AS CHAR) AS since FROM support_cases WHERE id = ? FOR UPDATE`);
const CLOSE_EXPIRED = deadline(WRITE_DEADLINE_S, `UPDATE support_cases
    SET state = 'closed', outcome = 'resolved', closed_at = ?, updated_at = ? WHERE id = ?`);
const APPEND_EXPIRED = deadline(WRITE_DEADLINE_S, `INSERT INTO support_case_events
    (case_id, kind, author, account_id, staff_member_id, details, created_at)
    VALUES (?, 'change', 'system', NULL, NULL, ?, ?)`);

// When a sanction `s` ends, for the retention rule (pinned on SkyMist-Next/bgs#32 after the
// review of #36), with `r` the sanction that replaced it (LEFT JOIN on s.replaced_by):
// - lifted: lifted_at;
// - replaced: when the replacing sanction was issued; its own issued_at if that row is missing;
// - a warning: when it was issued (a warning is never in force);
// - otherwise expires_at; none means it never ends.
// Where several apply (lifted and replaced, say) the earliest counts. MariaDB's LEAST is NULL
// when any argument is, so an end that does not apply is NEVER, and a sanction whose ends are
// all NEVER never ends. One definition for the selection and the re-check under the lock.
const NEVER = "CAST('9999-12-31 23:59:59.999' AS DATETIME(3))";
const SANCTION_END = `LEAST(
        COALESCE(s.lifted_at, ${NEVER}),
        IF(s.replaced_by IS NULL, ${NEVER}, COALESCE(r.issued_at, s.issued_at)),
        IF(s.kind = 'warning', s.issued_at, COALESCE(s.expires_at, ${NEVER})))`;
// The sanctions naming a case, each with the row that replaced it (by primary key).
const NAMING = 'sanctions s LEFT JOIN sanctions r ON r.id = s.replaced_by';
// A sanction keeps the case's content while it has not ended, or ended at the cutoff or later.
const KEEPS = `${SANCTION_END} >= ?`;
// support_cases_closed (closed_at); sanctions_case (case_id) for the sanction rule.
const SELECT_RETAINED = deadline(SELECT_DEADLINE_S, `SELECT c.id FROM support_cases c
    WHERE c.closed_at < ? AND c.content_deleted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM ${NAMING} WHERE s.case_id = c.id AND ${KEEPS})
    ORDER BY c.closed_at, c.id LIMIT ?`);
const LOCK_CLOSED = deadline(LOCK_DEADLINE_S, `SELECT state = 'closed' AND closed_at < ?
    AND content_deleted_at IS NULL AS due FROM support_cases WHERE id = ? FOR UPDATE`);
// A locking read: it waits for a sanction naming the case that is written but not committed,
// and for a replacement or lift of one that is, since both change when it ends.
const SANCTION_KEEPS = deadline(LOCK_DEADLINE_S, `SELECT s.id FROM ${NAMING}
    WHERE s.case_id = ? AND ${KEEPS} LIMIT 1 LOCK IN SHARE MODE`);
// Every event writer locks the case row first, and this transaction holds it: the plain read
// sees every event of the case. It moves on by id, so each event is read once.
const SELECT_CONTENT = deadline(SELECT_DEADLINE_S, `SELECT id FROM support_case_events
    WHERE case_id = ? AND id > ? AND (body IS NOT NULL OR attachment IS NOT NULL)
    ORDER BY id LIMIT ?`);
const CLEAR_EVENTS = deadline(WRITE_DEADLINE_S, `UPDATE support_case_events
    SET body = NULL, attachment = NULL WHERE id IN (?)`);
// updated_at stays: it orders the staff queue, and deleting old content is not activity on the case.
const CLEAR_CASE = deadline(WRITE_DEADLINE_S, `UPDATE support_cases
    SET contact = NULL, summary = '', content_deleted_at = ? WHERE id = ?`);

// SUPPORT_ANSWERED_DAYS: unset or empty means 7; 0 turns expiry off; invalid also turns it off.
const answeredDays = (value) => daySetting(value, DEFAULT_ANSWERED_DAYS);
// SUPPORT_RETENTION_DAYS: unset or empty means 365; 0 turns retention off; invalid also turns it
// off. A typo never deletes content: deletion cannot be undone, keeping it longer can be.
const caseRetentionDays = (value) => daySetting(value, DEFAULT_RETENTION_DAYS);

function id(value) {
    const text = String(value);
    if (!ID.test(text)) {
        throw new Error('Invalid identifier');
    }
    return BigInt(text);
}

// DATETIME text from MariaDB (UTC, as every writer stores it) as ISO 8601.
const iso = (text) => String(text).replace(' ', 'T') + 'Z';

class CaseJobs {
    constructor({
        sequelize,
        logger,
        answeredDays = DEFAULT_ANSWERED_DAYS,
        retentionDays = DEFAULT_RETENTION_DAYS,
        now = Date.now,
        random = Math.random,
        batch = CASE_BATCH,
        eventBatch = EVENT_BATCH,
        pause = PAUSE_MS,
        interval = INTERVAL_MS,
        minDelay = MIN_DELAY_MS,
        closeTimeout = CLOSE_TIMEOUT_MS,
    } = {}) {
        Object.assign(this, {
            sequelize,
            logger,
            answeredDays,
            retentionDays,
            now,
            random,
            batch,
            eventBatch,
            pause,
            interval,
            minDelay,
            closeTimeout,
        });
        this.counts = { expired: 0, deleted: 0, deadlines: 0, deadlocks: 0 };
        this.lastDeadlineLog = -Infinity;
        this.stopped = false;
        this.running = { expiry: null, retention: null };
        this.timer = null;
        this.wake = null;
    }

    get enabled() {
        return this.answeredDays > 0 || this.retentionDays > 0;
    }

    // Closes answered cases past the period; resolves to the number closed by this instance.
    expire() {
        return this.single('expiry', this.answeredDays, {
            select: SELECT_ANSWERED,
            replacements: (cutoff) => [cutoff, this.batch],
            change: (row, cutoff, now) => this.expireCase(row, cutoff, now),
        });
    }

    // Deletes the content of closed cases past retention; resolves to the number of cases.
    deleteContent() {
        return this.single('retention', this.retentionDays, {
            select: SELECT_RETAINED,
            replacements: (cutoff) => [cutoff, cutoff, this.batch],
            change: (row, cutoff, now) => this.deleteCaseContent(row, cutoff, now),
        });
    }

    // Both jobs, one after the other, each logged on its own: a failing expiry does not hold up
    // retention. Counts only, and a failure's class and code; never case content.
    async run() {
        const result = { expired: 0, deleted: 0 };
        for (const [name, key, start, message, field] of [
            ['expiry', 'expired', () => this.expire(), 'Support cases expired', 'expired'],
            ['retention', 'deleted', () => this.deleteContent(), 'Support case content deleted', 'cases'],
        ]) {
            try {
                result[key] = await start();
                if (result[key]) {
                    this.logger?.info?.(message, { [field]: result[key] });
                }
            } catch (error) {
                this.logger?.error?.('Support case job failed', { job: name, ...failureDetail(error) });
            }
        }
        return result;
    }

    single(name, days, job) {
        if (!(days > 0) || this.stopped) {
            return Promise.resolve(0);
        }
        this.running[name] ??= this.runJob(name, days, job).finally(() => {
            this.running[name] = null;
        });
        return this.running[name];
    }

    async runJob(name, days, job) {
        const progress = { changed: 0 };
        try {
            await this.loop(days, job, progress);
        } catch (error) {
            // Another replica (InnoDB victim, or a Galera certification failure) or a player's
            // submission won a lock cycle; that case's transaction rolled back, the next run retries.
            if (deadlock(error)) {
                this.counts.deadlocks++;
                return progress.changed;
            }
            if (!deadlineExceeded(error)) {
                throw error;
            }
            this.counts.deadlines++;
            const time = this.now();
            if (time - this.lastDeadlineLog >= DEADLINE_LOG_INTERVAL_MS) {
                this.lastDeadlineLog = time;
                this.logger?.info?.('Support case job stopped at a statement deadline', {
                    job: name,
                    ...failureDetail(error),
                    changed: progress.changed,
                    deadlines: this.counts.deadlines,
                });
            }
        }
        return progress.changed;
    }

    yielding() {
        return this.stopped || poolBusy(this.sequelize);
    }

    async loop(days, job, progress) {
        while (!this.yielding()) {
            const now = this.now();
            const cutoff = sqlTime(now - days * DAY_MS);
            const rows = await this.sequelize.query(job.select, {
                replacements: job.replacements(cutoff),
                type: QueryTypes.SELECT,
                transaction: null,
            });
            let changed = 0;
            for (const row of rows) {
                if (this.yielding()) {
                    return;
                }
                if (await job.change(row, cutoff, this.now())) {
                    changed++;
                    progress.changed++;
                }
            }
            // A full batch of which nothing changed was lost to other writers; the next run retries.
            if (rows.length < this.batch || !changed || this.stopped) {
                return;
            }
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, this.pause);
                timer.unref?.();
                this.wake = () => {
                    clearTimeout(timer);
                    resolve();
                };
            });
            this.wake = null;
        }
    }

    query(transaction, sql, replacements, type) {
        return this.sequelize.query(sql, { replacements, type, transaction });
    }

    // Locks: the account row, then the case row (ADR 0003), the order of a realm submission and of
    // admin's reopen. Admin's other changes lock only the case row. Under the lock the case must
    // still be answered and still past the period: a submission that reopened it, or any staff
    // change since the selection, wins.
    expireCase(row, cutoff, now) {
        const caseId = id(row.id);
        return this.sequelize.transaction(async (transaction) => {
            await this.query(transaction, LOCK_ACCOUNT, [id(row.account_id)], QueryTypes.SELECT);
            const [locked] = await this.query(
                transaction,
                LOCK_ANSWERED,
                [cutoff, caseId],
                QueryTypes.SELECT,
            );
            if (!locked || Number(locked.due) !== 1) {
                return false;
            }
            const at = sqlTime(now);
            await this.query(transaction, CLOSE_EXPIRED, [at, at, caseId], QueryTypes.BULKUPDATE);
            const details = {
                change: 'expired',
                outcome: 'resolved',
                days: this.answeredDays,
                since: iso(locked.since),
            };
            await this.query(
                transaction,
                APPEND_EXPIRED,
                [caseId, JSON.stringify(details), at],
                QueryTypes.INSERT,
            );
            this.counts.expired++;
            return true;
        });
    }

    // Locks: the case row only (retention does not touch the open slot), then a shared lock on the
    // sanctions naming the case. Under the lock the case must still be closed, still past the
    // period, not yet stamped, and kept by no sanction: a reopen in between wins.
    deleteCaseContent(row, cutoff, now) {
        const caseId = id(row.id);
        return this.sequelize.transaction(async (transaction) => {
            const [locked] = await this.query(
                transaction,
                LOCK_CLOSED,
                [cutoff, caseId],
                QueryTypes.SELECT,
            );
            if (!locked || Number(locked.due) !== 1) {
                return false;
            }
            const keeping = await this.query(
                transaction,
                SANCTION_KEEPS,
                [caseId, cutoff],
                QueryTypes.SELECT,
            );
            if (keeping.length) {
                return false;
            }
            for (let after = 0n; ;) {
                const events = await this.query(
                    transaction,
                    SELECT_CONTENT,
                    [caseId, after, this.eventBatch],
                    QueryTypes.SELECT,
                );
                const ids = events.map((event) => id(event.id));
                if (ids.length) {
                    await this.query(transaction, CLEAR_EVENTS, [ids], QueryTypes.BULKUPDATE);
                    after = ids.at(-1);
                }
                if (ids.length < this.eventBatch) {
                    break;
                }
            }
            await this.query(
                transaction,
                CLEAR_CASE,
                [sqlTime(now), caseId],
                QueryTypes.BULKUPDATE,
            );
            this.counts.deleted++;
            return true;
        });
    }

    // Hourly; the first run waits one to sixty-one minutes so pods spread out.
    start() {
        if (!this.enabled || this.stopped || this.timer) {
            return;
        }
        const schedule = (delay) => {
            this.timer = setTimeout(run, delay);
            this.timer.unref?.();
        };
        const run = () => {
            this.run()
                .catch((error) =>
                    this.logger?.error?.('Support case job failed', failureDetail(error)),
                )
                .finally(() => {
                    if (!this.stopped) {
                        schedule(this.interval);
                    }
                });
        };
        schedule(this.minDelay + Math.floor(this.random() * this.interval));
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.timer);
        this.timer = null;
        this.wake?.();
    }

    // Shutdown: no new case is started; wait a bounded time for the current one. A transaction
    // cut off when SQL closes rolls back whole.
    async close() {
        this.stop();
        const pending = Object.values(this.running).filter(Boolean);
        if (!pending.length) {
            return;
        }
        let timer;
        await Promise.race([
            Promise.allSettled(pending),
            new Promise((resolve) => {
                timer = setTimeout(resolve, this.closeTimeout);
                timer.unref?.();
            }),
        ]);
        clearTimeout(timer);
    }
}

module.exports = {
    CaseJobs,
    answeredDays,
    caseRetentionDays,
    DEFAULT_ANSWERED_DAYS,
    DEFAULT_RETENTION_DAYS,
    CASE_BATCH,
    EVENT_BATCH,
    SELECT_DEADLINE_S,
    LOCK_DEADLINE_S,
    WRITE_DEADLINE_S,
    SANCTION_END,
    statements: {
        SELECT_ANSWERED,
        SELECT_RETAINED,
        LOCK_ACCOUNT,
        LOCK_ANSWERED,
        CLOSE_EXPIRED,
        APPEND_EXPIRED,
        LOCK_CLOSED,
        SANCTION_KEEPS,
        SELECT_CONTENT,
        CLEAR_EVENTS,
        CLEAR_CASE,
    },
};
