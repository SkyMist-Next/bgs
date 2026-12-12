'use strict';

// The open point of SkyMist-Next/bgs#21: admin writes a sanction on a subject while the import
// statement for that subject's source runs. Two connections, one delayed commit, every order:
//
// - import-first: the import statement has inserted and holds its locks; admin starts.
// - admin-first: admin has written the enforced state and its entry and holds its commit; the
//   import statement starts.
// - lock-then-write: admin holds only its subject lock; the import statement starts and reaches
//   the subject; admin then writes (the case that ends in an InnoDB deadlock).
//
// None may end with two active entries for one subject and kind, an active imported entry for a
// sanction admin lifted or replaced, or a failed migration. The READ COMMITTED runs are the negative
// control: without the locking reads REPEATABLE READ gives the INSERT ... SELECT, the same races
// end with two active entries, so the check can fail. In game-account lock-then-write ban InnoDB
// picks the import as the deadlock victim; without the migration's retry that run fails it.
//
// Opt-in only: BGS_SOCIAL_TEST_PORT=33421 node --test --test-concurrency=1 test/sanction-import-race.test.js
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DataTypes } = require('sequelize');
const migration = require('../migrations/20261214000001-sanction-import');
const {
    createDatabase,
    insertAccount,
    insertGameAccount,
    insertOptions,
    insertIPBan,
    adminSanction,
    lockWait,
    sleep,
} = require('./support/sanction-ledger');

const SOURCES = {
    account: {
        kind: 'account-ban',
        column: 'account_id',
        subject: '6',
        target: { kind: 'account', id: '6' },
        issue: 'ban',
        lift: 'unban',
    },
    'game-account': {
        kind: 'game-account-ban',
        column: 'game_account_id',
        subject: '16',
        target: { kind: 'game-account', id: '16', parent_id: '1' },
        issue: 'ban',
        lift: 'unban',
    },
    ip: {
        kind: 'ip-ban',
        column: 'address',
        subject: '192.0.2.20',
        target: { kind: 'ip', address: '192.0.2.20' },
        issue: 'ban',
        lift: 'unban',
    },
    // An address with no ip_bans row: admin's lock is a gap lock on the address index.
    'ip-no-row': {
        kind: 'ip-ban',
        column: 'address',
        subject: '192.0.2.30',
        target: { kind: 'ip', address: '192.0.2.30' },
        issue: 'ban',
    },
    mute: {
        kind: 'mute',
        column: 'game_account_id',
        subject: '16',
        target: { kind: 'game-account', id: '16', parent_id: '1' },
        issue: 'mute',
        lift: 'unmute',
    },
};

// Every source has a subject below the raced one that the import takes first, so the import holds
// the ledger gap above it when it reaches the raced subject. The ledger starts empty.
async function fixture(db) {
    const [[{ epoch }]] = await db.query('SELECT UNIX_TIMESTAMP() AS epoch');
    const now = Number(epoch);
    for (const id of [1, 2, 3, 4]) {
        await insertAccount(db, id, 0, null, null);
    }
    await insertAccount(db, 5, 1, null, 'ban 5');
    await insertAccount(db, 6, 1, null, 'ban 6');
    await insertGameAccount(db, 15, 1, 1, null, 'ban 15');
    await insertGameAccount(db, 16, 1, 1, null, 'ban 16');
    await insertOptions(db, 15, { mute_reason: 'mute 15', mute_until: now + 600 });
    await insertOptions(db, 16, { mute_reason: 'mute 16', mute_until: now + 600 });
    await insertIPBan(db, '192.0.2.10', null, 'ip 10', '2026-12-01 00:00:00.000');
    await insertIPBan(db, '192.0.2.20', null, 'ip 20', '2026-12-01 00:00:00.000');
}

// The migration on a QueryInterface stand-in that runs the real statements on `db`, with hooks
// around the first attempt of the statement for `kind`, and a record of its attempts.
function instrumented(db, kind, { isolation, beforeStatement, afterInsert } = {}) {
    const trace = { attempts: 0, errors: [], threadId: undefined };
    const q = {
        sequelize: {
            transaction: (options, work) =>
                db.transaction(isolation ? { ...options, isolationLevel: isolation } : options, work),
            query: async (sql, options) => {
                const mine = sql.includes(`SELECT '${kind}'`);
                if (!mine) {
                    return db.query(sql, options);
                }
                trace.attempts++;
                trace.threadId = options.transaction.connection.threadId;
                if (trace.attempts === 1) {
                    await beforeStatement?.();
                }
                try {
                    const result = await db.query(sql, options);
                    if (trace.attempts === 1) {
                        await afterInsert?.();
                    }
                    return result;
                } catch (error) {
                    trace.errors.push(error?.original?.errno ?? error?.message);
                    throw error;
                }
            },
        },
    };
    return { q, trace };
}

function gate() {
    let open;
    const opened = new Promise((resolve) => {
        open = resolve;
    });
    return { open, opened };
}

async function race(t, { source, order, operation, isolation, hold = 300 }) {
    const spec = SOURCES[source];
    const { db, connect } = await createDatabase(t, { prefix: 'sanction_race_' });
    await fixture(db);
    const adminConnection = await connect();
    const [[{ adminThread }]] = await adminConnection.query('SELECT CONNECTION_ID() AS adminThread');
    const poller = await connect();
    const request = {
        operation,
        target: spec.target,
        requestId: 'race-1',
        args: ['ban', 'mute'].includes(operation)
            ? { expiresInSeconds: 86400, reason: `staff ${operation}` }
            : {},
    };
    const evidence = { source, order, operation, isolation: isolation ?? 'REPEATABLE READ' };
    const ready = gate(), go = gate(), held = gate(), release = gate();
    let migrationError = null;
    let admin, imported;

    if (order === 'import-first') {
        imported = instrumented(db, spec.kind, {
            isolation,
            afterInsert: async () => {
                held.open();
                await release.opened;
            },
        });
        const importing = migration.up(imported.q, DataTypes).catch((error) => {
            migrationError = error;
        });
        await Promise.race([held.opened, importing]);
        const adminDone = adminSanction(adminConnection, request);
        evidence.adminWaited = await lockWait(poller, adminThread, 1500);
        await sleep(hold);
        release.open();
        [admin] = await Promise.all([adminDone, importing]);
    } else {
        // The import first reaches its statement, after the earlier statements committed; admin
        // then takes its locks and holds; then the statement runs.
        imported = instrumented(db, spec.kind, {
            isolation,
            beforeStatement: async () => {
                ready.open();
                await go.opened;
            },
        });
        const importing = migration.up(imported.q, DataTypes).catch((error) => {
            migrationError = error;
        });
        await Promise.race([ready.opened, importing]);
        const hook = order === 'admin-first' ? 'beforeCommit' : 'afterLock';
        const adminDone = adminSanction(adminConnection, request, {
            [hook]: async () => {
                held.open();
                await release.opened;
            },
        });
        // A failed admin request never reaches its hook; the check below reports it.
        await Promise.race([held.opened, adminDone]);
        go.open();
        evidence.importWaited = await lockWait(poller, () => imported.trace.threadId, 1500);
        await sleep(hold);
        release.open();
        [admin] = await Promise.all([adminDone, importing]);
    }
    evidence.admin = { status: admin.status, attempts: admin.attempts, errors: admin.errors };
    evidence.import = { attempts: imported.trace.attempts, errors: imported.trace.errors };
    evidence.migrationFailed = migrationError ? String(migrationError.message) : false;
    return { db, spec, admin, evidence, migrationError };
}

// What the ledger and the enforced state show afterwards. Returns the violations found.
async function check({ db, spec, admin, migrationError }) {
    const violations = [];
    if (migrationError) {
        violations.push(`migration failed: ${migrationError.message}`);
    }
    const [doubles] = await db.query(`SELECT kind, COALESCE(address, CAST(game_account_id AS CHAR),
            CAST(account_id AS CHAR)) AS subject, COUNT(*) AS n FROM sanctions
        WHERE replaced_by IS NULL AND lifted_at IS NULL
            AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP(3))
        GROUP BY kind, subject HAVING COUNT(*) > 1`);
    for (const row of doubles) {
        violations.push(`${row.n} active ${row.kind} entries for ${row.subject}`);
    }
    // The subjects nobody raced are imported once each.
    const [others] = await db.query(`SELECT kind, COUNT(*) AS n FROM sanctions
        WHERE origin = 'import' AND (account_id = 5 OR game_account_id = 15 OR address = '192.0.2.10')
        GROUP BY kind ORDER BY kind`);
    assert.deepEqual(
        others.map((row) => [row.kind, Number(row.n)]),
        [['account-ban', 1], ['game-account-ban', 1], ['ip-ban', 1], ['mute', 1]],
    );

    const [entries] = await db.query(
        `SELECT CAST(id AS CHAR) AS id, origin, CAST(replaced_by AS CHAR) AS replaced_by,
            lifted_by, (replaced_by IS NULL AND lifted_at IS NULL
                AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP(3))) AS active
        FROM sanctions WHERE kind = ? AND ${spec.column} = ? ORDER BY id`,
        { replacements: [spec.kind, spec.subject] },
    );
    const active = entries.filter((entry) => Number(entry.active) === 1);
    const imports = entries.filter((entry) => entry.origin === 'import');
    let inForce;
    if (spec.kind === 'ip-ban') {
        const [[row]] = await db.query(
            'SELECT COUNT(*) AS n FROM ip_bans WHERE address = ? AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP(3))',
            { replacements: [spec.subject] },
        );
        inForce = Number(row.n) === 1;
    } else if (spec.kind === 'mute') {
        const [[row]] = await db.query(
            `SELECT JSON_VALUE(options, '$.mute_until') > UNIX_TIMESTAMP() AS muted
            FROM game_account_options WHERE game_account_id = ?`,
            { replacements: [spec.subject] },
        );
        inForce = Number(row.muted) === 1;
    } else {
        const table = spec.kind === 'account-ban' ? 'accounts' : 'game_accounts';
        const [[row]] = await db.query(`SELECT banned FROM ${table} WHERE id = ?`, {
            replacements: [spec.subject],
        });
        inForce = Number(row.banned) === 1;
    }
    // The ledger agrees with what is enforced: one active entry while the sanction is in force.
    if (active.length !== (inForce ? 1 : 0)) {
        violations.push(`${active.length} active entries, sanction ${inForce ? '' : 'not '}in force`);
    }
    if (admin.status === 'ok' && admin.entry) {
        // An issued sanction is the active one; an imported entry, if any, was replaced by it.
        if (active.length !== 1 || active[0].id !== admin.entry) {
            violations.push('the active entry is not the one admin issued');
        }
        for (const entry of imports) {
            if (entry.replaced_by !== admin.entry) {
                violations.push(`imported entry ${entry.id} not replaced by admin's entry`);
            }
        }
    } else if (admin.status === 'ok') {
        // A lift: an imported entry, if any, was lifted by it.
        for (const entry of imports) {
            if (entry.lifted_by !== 'staff:1') {
                violations.push(`imported entry ${entry.id} not lifted`);
            }
        }
    }
    return violations;
}

const SCENARIOS = [];
for (const source of ['account', 'game-account', 'ip', 'mute']) {
    for (const order of ['import-first', 'admin-first', 'lock-then-write']) {
        for (const verb of ['issue', 'lift']) {
            SCENARIOS.push({ source, order, operation: SOURCES[source][verb] });
        }
    }
}
for (const order of ['import-first', 'admin-first', 'lock-then-write']) {
    SCENARIOS.push({ source: 'ip-no-row', order, operation: 'ban' });
}

test(
    'MariaDB: admin sanctions racing the import end with one active entry per subject and no failed migration',
    { skip: !process.env.BGS_SOCIAL_TEST_PORT, timeout: 180000 },
    async (t) => {
        const deadlocks = { import: 0, admin: 0 };
        for (const scenario of SCENARIOS) {
            await t.test(`${scenario.source} ${scenario.order} ${scenario.operation}`, async (st) => {
                const result = await race(st, scenario);
                st.diagnostic(JSON.stringify(result.evidence));
                assert.deepEqual(await check(result), []);
                const { evidence } = result;
                assert.equal(evidence.admin.status, 'ok');
                // Who waits for whom: the side that comes second waits for the subject.
                if (scenario.order === 'import-first' && scenario.source !== 'ip-no-row') {
                    assert.ok(evidence.adminWaited, 'admin waits for the import');
                }
                if (scenario.order === 'admin-first') {
                    assert.ok(evidence.importWaited, 'the import waits for admin');
                }
                if (scenario.order === 'lock-then-write') {
                    // No ip_bans row: admin's gap lock is on the address index, the import reads
                    // PRIMARY, so the import does not wait and there is nothing to import.
                    assert.equal(Boolean(evidence.importWaited), scenario.source !== 'ip-no-row');
                }
                deadlocks.import += evidence.import.errors.filter((errno) => errno === 1213).length;
                deadlocks.admin += evidence.admin.errors.filter((errno) => errno === 1213).length;
            });
        }
        t.diagnostic(`deadlock victims: ${JSON.stringify(deadlocks)}`);
    },
);

test(
    'MariaDB: an import that holds the subject past admin\'s 2 s lock wait fails the admin request, not the ledger',
    { skip: !process.env.BGS_SOCIAL_TEST_PORT, timeout: 30000 },
    async (t) => {
        const result = await race(t, {
            source: 'account',
            order: 'import-first',
            operation: 'unban',
            hold: 2500,
        });
        t.diagnostic(JSON.stringify(result.evidence));
        assert.deepEqual(result.evidence.admin, { status: 'failed', attempts: 1, errors: [1205] });
        // The unban rolled back: the account is still banned and its imported entry active.
        assert.deepEqual(await check(result), []);
    },
);

test(
    'MariaDB negative control: a non-locking (READ COMMITTED) import leaves two active entries',
    { skip: !process.env.BGS_SOCIAL_TEST_PORT, timeout: 30000 },
    async (t) => {
        for (const order of ['import-first', 'admin-first']) {
            const result = await race(t, {
                source: 'account',
                order,
                operation: 'ban',
                isolation: 'READ COMMITTED',
            });
            t.diagnostic(JSON.stringify(result.evidence));
            const violations = await check(result);
            assert.ok(
                violations.includes('2 active account-ban entries for 6'),
                `${order}: ${JSON.stringify(violations)}`,
            );
        }
    },
);
