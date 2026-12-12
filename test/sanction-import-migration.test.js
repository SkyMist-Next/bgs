'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DataTypes } = require('sequelize');
const migration = require('../migrations/20261214000001-sanction-import');
const {
    createDatabase,
    utc,
    insertAccount,
    insertGameAccount,
    insertOptions,
    insertIPBan,
    ledger,
} = require('./support/sanction-ledger');

const ACTIVE = `s.replaced_by IS NULL AND s.lifted_at IS NULL
    AND (s.expires_at IS NULL OR s.expires_at > UTC_TIMESTAMP(3))`;
// The four statements of SkyMist-Next/bgs#21, in order.
const STATEMENTS = [
    `INSERT INTO sanctions (kind, account_id, reason, origin, issued_by, issued_at, expires_at)
    SELECT 'account-ban', a.id, COALESCE(a.ban_reason, ''), 'import', 'import',
        UTC_TIMESTAMP(3), a.ban_expires_at
    FROM accounts a
    WHERE a.banned <> 0 AND (a.ban_expires_at IS NULL OR a.ban_expires_at > UTC_TIMESTAMP(3))
        AND NOT EXISTS (SELECT 1 FROM sanctions s WHERE s.kind = 'account-ban'
            AND s.account_id = a.id AND ${ACTIVE})
    ORDER BY a.id`,
    `INSERT INTO sanctions
    (kind, account_id, game_account_id, reason, origin, issued_by, issued_at, expires_at)
    SELECT 'game-account-ban', g.account_id, g.id, COALESCE(g.ban_reason, ''), 'import', 'import',
        UTC_TIMESTAMP(3), g.ban_expires_at
    FROM game_accounts g
    WHERE g.banned <> 0 AND (g.ban_expires_at IS NULL OR g.ban_expires_at > UTC_TIMESTAMP(3))
        AND NOT EXISTS (SELECT 1 FROM sanctions s WHERE s.kind = 'game-account-ban'
            AND s.game_account_id = g.id AND ${ACTIVE})
    ORDER BY g.id`,
    `INSERT INTO sanctions (kind, address, reason, origin, issued_by, issued_at, expires_at)
    SELECT 'ip-ban', i.address, COALESCE(i.reason, ''), 'import', 'import',
        i.created_at, i.expires_at
    FROM ip_bans i
    WHERE (i.expires_at IS NULL OR i.expires_at > UTC_TIMESTAMP(3))
        AND NOT EXISTS (SELECT 1 FROM sanctions s WHERE s.kind = 'ip-ban'
            AND s.address = i.address AND ${ACTIVE})
    ORDER BY i.id`,
    `INSERT INTO sanctions
    (kind, account_id, game_account_id, reason, origin, issued_by, issued_at, expires_at)
    SELECT 'mute', g.account_id, g.id, COALESCE(m.reason, ''), 'import', 'import',
        UTC_TIMESTAMP(3), TIMESTAMPADD(SECOND, m.mute_until, '1970-01-01 00:00:00')
    FROM (SELECT o.game_account_id,
        CASE WHEN JSON_VALID(o.options) THEN
            CASE WHEN JSON_TYPE(JSON_EXTRACT(o.options, '$.mute_until')) = 'INTEGER'
                AND CHAR_LENGTH(JSON_VALUE(o.options, '$.mute_until')) <= 12
            THEN CAST(JSON_VALUE(o.options, '$.mute_until') AS SIGNED) END END AS mute_until,
        CASE WHEN JSON_VALID(o.options) THEN
            CASE WHEN JSON_TYPE(JSON_EXTRACT(o.options, '$.mute_reason')) = 'STRING'
            THEN LEFT(JSON_VALUE(o.options, '$.mute_reason'), 1024) END END AS reason
        FROM game_account_options o) m
    JOIN game_accounts g ON g.id = m.game_account_id
    WHERE m.mute_until > UNIX_TIMESTAMP() AND m.mute_until <= 253402300799
        AND NOT EXISTS (SELECT 1 FROM sanctions s WHERE s.kind = 'mute'
            AND s.game_account_id = g.id AND ${ACTIVE})
    ORDER BY g.id`,
];
const normalize = (sql) => sql.replace(/\s+/g, ' ').replace(/\( /g, '(').trim();

// Records every statement and the transaction options it ran under; `fail` may throw per call.
function recorder(fail = () => {}) {
    const calls = [];
    let open = null;
    const q = {
        sequelize: {
            query: async (sql, options) => {
                assert.equal(options?.transaction, open, 'every statement runs in its transaction');
                calls.push({ sql, isolation: open.options.isolationLevel });
                fail(calls.length, sql);
                return [[], 0];
            },
            transaction: async (options, work) => {
                assert.equal(open, null, 'one transaction at a time');
                open = { options };
                try {
                    return await work(open);
                } finally {
                    open = null;
                }
            },
        },
    };
    return { q, calls };
}
const lockError = (errno) => Object.assign(new Error('lock'), { original: { errno }, parent: { errno } });

test('sanction import runs the four pinned statements, each in its own REPEATABLE READ transaction', async () => {
    const { q, calls } = recorder();
    await migration.up(q, DataTypes);
    const first = calls.splice(0);
    await migration.up(q, DataTypes); // Resumable: the same statements on every run.
    assert.deepEqual(calls, first);
    assert.deepEqual(
        first.map((call) => normalize(call.sql)),
        STATEMENTS.map(normalize),
    );
    assert.ok(first.every((call) => call.isolation === 'REPEATABLE READ'));
    for (const call of first) {
        // Only the session-independent clock functions.
        assert.doesNotMatch(call.sql, /\bNOW\(|FROM_UNIXTIME|CURRENT_TIMESTAMP|CURDATE|SYSDATE/);
        assert.doesNotMatch(call.sql, /UNIX_TIMESTAMP\([^)]/);
    }
    await assert.rejects(migration.down(q, DataTypes), /additive.*preserved/);
});

test('sanction import retries a statement after a deadlock or lock wait timeout, and nothing else', async () => {
    // A deadlock on the first try of statement 2 and a lock wait timeout on the first try of statement 3.
    const { q, calls } = recorder((n) => {
        if (n === 2) {
            throw lockError(1213);
        }
        if (n === 4) {
            throw lockError(1205);
        }
    });
    await migration.up(q, DataTypes);
    assert.deepEqual(
        calls.map((call) => STATEMENTS.map(normalize).indexOf(normalize(call.sql))),
        [0, 1, 1, 2, 2, 3],
    );

    // Any other error ends the migration at once.
    const other = recorder((n) => {
        if (n === 1) {
            throw lockError(1062);
        }
    });
    await assert.rejects(migration.up(other.q, DataTypes), /lock/);
    assert.equal(other.calls.length, 1);

    // Five attempts at most.
    const stuck = recorder(() => {
        throw lockError(1213);
    });
    await assert.rejects(migration.up(stuck.q, DataTypes), /lock/);
    assert.equal(stuck.calls.length, 5);
});

// Builds the fixture, runs the import twice and checks every column of every entry.
async function importFixture(t, timezone) {
    const { db, q } = await createDatabase(t, { timezone });
    const [[{ zone, epoch }]] = await db.query(
        'SELECT @@session.time_zone AS zone, UNIX_TIMESTAMP() AS epoch',
    );
    assert.equal(zone, timezone);
    const now = Number(epoch);
    const at = (seconds) => utc((now + seconds) * 1000).slice(0, 19);

    // Account bans. 2 is expired if the session clock (+05:00) is taken for UTC, 3 is not expired
    // if the session clock (-05:00) is.
    await insertAccount(db, 1, 1, null, 'cheating'); // Active, permanent.
    await insertAccount(db, 2, 1, at(7200), null); // Active, timed, no reason.
    await insertAccount(db, 3, 1, at(-7200), 'old'); // Expired.
    await insertAccount(db, 4, 0, at(86400), 'stale'); // Not banned; leftover columns.
    await insertAccount(db, 5, 0, null, null);
    for (const id of [6, 7, 8, 9, 10]) {
        await insertAccount(db, id, 1, null, `ban ${id}`); // Ledger states below.
    }

    // Game account bans, with the parent as account_id.
    await insertGameAccount(db, 20, 5, 1, null, 'botting'); // Active, permanent.
    await insertGameAccount(db, 21, 5, 1, at(-3600), 'expired'); // Expired.
    await insertGameAccount(db, 22, 4, 0, null, null);
    await insertGameAccount(db, 23, 1, 0, null, null);
    await insertGameAccount(db, 24, 2, 0, null, null);
    await insertGameAccount(db, 25, 3, 0, null, null);
    await insertGameAccount(db, 26, 3, 0, null, null);
    await insertGameAccount(db, 27, 5, 1, at(10800), 'gold selling'); // Active, timed.
    for (const [id, parent] of [[28, 6], [29, 7], [30, 8], [31, 9], [32, 10], [33, 10]]) {
        await insertGameAccount(db, id, parent, 1, null, `ban ${id}`); // Ledger states below.
    }
    for (const id of [34, 35, 36, 37, 38, 39, 40]) {
        await insertGameAccount(db, id, 5, 0, null, null);
    }

    // Mutes: mute_until is Unix seconds.
    const long = 'é'.repeat(700) + 'x'.repeat(800); // 1500 characters, 2200 bytes.
    await insertOptions(db, 22, { mute_reason: 'spam', mute_until: now + 600 });
    await insertOptions(db, 23, { mute_reason: 'past', mute_until: now - 600 });
    await insertOptions(db, 24, { premium: { active: true } }); // No mute_until.
    await insertOptions(db, 26, { mute_until: String(now + 600) }); // Not an integer.
    await insertOptions(db, 27, { mute_reason: 'say "hi" é', mute_until: 4294967295, premium: {} });
    for (const id of [28, 29, 30, 31, 32, 33]) {
        await insertOptions(db, id, { mute_reason: `mute ${id}`, mute_until: now + 900 });
    }
    await insertOptions(db, 34, `{"mute_until": ${now + 600}.5}`); // A double.
    await insertOptions(db, 35, { mute_until: 253402300799 }); // The last DATETIME second.
    await insertOptions(db, 36, { mute_until: 253402300800 }); // Past the DATETIME range.
    await insertOptions(db, 37, '{"mute_until": 99999999999999999999}'); // Past BIGINT.
    await insertOptions(db, 38, { mute_reason: long, mute_until: now + 600 }); // Cut to 1024.
    await insertOptions(db, 39, { mute_reason: 42, mute_until: now + 600 }); // Reason not a string.
    await insertOptions(db, 40, { mute_until: -5 });
    await insertOptions(db, 99, { mute_until: now + 600 }); // No game account.
    await db.transaction(async (transaction) => {
        // MariaDB's JSON alias checks validity; bypass it to plant a malformed row.
        await db.query('SET SESSION check_constraint_checks = 0', { transaction });
        await db.query(
            "INSERT INTO game_account_options (game_account_id, options) VALUES (25, '{\"mute_until\":')",
            { transaction },
        );
        await db.query('SET SESSION check_constraint_checks = 1', { transaction });
    });

    // IP bans: issued_at is created_at.
    await insertIPBan(db, '192.0.2.1', null, 'abuse', '2026-11-01 10:00:00.123'); // Permanent.
    await insertIPBan(db, '2001:db8::1', utc((now + 3600) * 1000 + 250), '', '2026-12-01 00:00:00.000');
    await insertIPBan(db, '192.0.2.2', utc((now - 3600) * 1000), 'expired', '2026-10-01 00:00:00.000');
    for (const n of [3, 4, 5, 6]) {
        await insertIPBan(db, `192.0.2.${n}`, null, `ip ${n}`, `2026-09-0${n} 00:00:00.000`);
    }

    // Entries already in the ledger. Only an active one of the same kind (not replaced, not lifted,
    // not expired), whatever its origin, keeps a subject from being imported.
    const entry = (kind, subject, origin, state) =>
        db.query(
            `INSERT INTO sanctions (kind, account_id, game_account_id, address, reason, origin,
                issued_by, issued_at, expires_at, lifted_at, lifted_by, replaced_by)
            VALUES (?, ?, ?, ?, 'earlier', ?, ?, '2026-12-01 00:00:00.000', ?, ?, ?, ?)`,
            {
                replacements: [
                    kind,
                    subject.account_id ?? null,
                    subject.game_account_id ?? null,
                    subject.address ?? null,
                    origin,
                    origin === 'staff' ? 'staff:1' : 'token-a',
                    state === 'expired' ? at(-60) : null,
                    state === 'lifted' ? '2026-12-02 00:00:00.000' : null,
                    state === 'lifted' ? 'staff:1' : null,
                    state === 'replaced' ? 1 : null,
                ],
            },
        );
    const states = [['active', 6], ['lifted', 7], ['replaced', 8], ['expired', 9]];
    for (const [state, n] of states) {
        await entry('account-ban', { account_id: n }, 'staff', state);
        await entry('game-account-ban', { account_id: n, game_account_id: 22 + n }, 'staff', state);
        await entry('mute', { account_id: n, game_account_id: 22 + n }, 'staff', state);
        await entry('ip-ban', { address: `192.0.2.${n - 3}` }, 'token', state);
    }
    // Another kind does not count: account 10 has active game account and mute entries only,
    // game account 32 an active mute, game account 33 an active game account ban.
    await entry('game-account-ban', { account_id: 10, game_account_id: 33 }, 'staff', 'active');
    await entry('mute', { account_id: 10, game_account_id: 32 }, 'staff', 'active');
    const earlier = await ledger(db);
    assert.equal(earlier.length, 18);

    const clock = async () => (await db.query('SELECT CAST(UTC_TIMESTAMP(3) AS CHAR) AS t'))[0][0].t;
    const before = await clock();
    await migration.up(q, DataTypes);
    const after = await clock();
    const first = await ledger(db);
    assert.deepEqual(first.slice(0, earlier.length), earlier, 'earlier entries are untouched');
    const imported = first.slice(earlier.length);
    // One statement per kind, so one migration time per kind.
    const issuedAt = {};
    for (const kind of ['account-ban', 'game-account-ban', 'mute']) {
        issuedAt[kind] = imported.find((row) => row.kind === kind).issued_at;
        assert.ok(before <= issuedAt[kind] && issuedAt[kind] <= after, `${kind} at migration time`);
    }
    const ids = imported.map((row) => BigInt(row.id));
    assert.ok(ids.every((id, index) => index === 0 || id > ids[index - 1]));
    const expected = (kind, fields) => ({
        kind,
        account_id: null,
        game_account_id: null,
        address: null,
        realm_uid: '',
        character_id: null,
        reason: '',
        case_id: null,
        origin: 'import',
        issued_by: 'import',
        issued_request_id: null,
        issued_at: issuedAt[kind],
        expires_at: null,
        lifted_at: null,
        lifted_by: null,
        lifted_request_id: null,
        lift_reason: null,
        replaced_by: null,
        ...fields,
    });
    const withoutIds = imported.map(({ id, ...row }) => {
        assert.match(id, /^[0-9]+$/);
        return row;
    });
    assert.deepEqual(withoutIds, [
        expected('account-ban', { account_id: '1', reason: 'cheating' }),
        expected('account-ban', { account_id: '2', expires_at: at(7200) + '.000' }),
        expected('account-ban', { account_id: '7', reason: 'ban 7' }),
        expected('account-ban', { account_id: '8', reason: 'ban 8' }),
        expected('account-ban', { account_id: '9', reason: 'ban 9' }),
        expected('account-ban', { account_id: '10', reason: 'ban 10' }),
        expected('game-account-ban', { account_id: '5', game_account_id: '20', reason: 'botting' }),
        expected('game-account-ban', {
            account_id: '5',
            game_account_id: '27',
            reason: 'gold selling',
            expires_at: at(10800) + '.000',
        }),
        expected('game-account-ban', { account_id: '7', game_account_id: '29', reason: 'ban 29' }),
        expected('game-account-ban', { account_id: '8', game_account_id: '30', reason: 'ban 30' }),
        expected('game-account-ban', { account_id: '9', game_account_id: '31', reason: 'ban 31' }),
        expected('game-account-ban', { account_id: '10', game_account_id: '32', reason: 'ban 32' }),
        expected('ip-ban', {
            address: '192.0.2.1',
            reason: 'abuse',
            issued_at: '2026-11-01 10:00:00.123',
        }),
        expected('ip-ban', {
            address: '2001:db8::1',
            issued_at: '2026-12-01 00:00:00.000',
            expires_at: utc((now + 3600) * 1000 + 250),
        }),
        expected('ip-ban', { address: '192.0.2.4', reason: 'ip 4', issued_at: '2026-09-04 00:00:00.000' }),
        expected('ip-ban', { address: '192.0.2.5', reason: 'ip 5', issued_at: '2026-09-05 00:00:00.000' }),
        expected('ip-ban', { address: '192.0.2.6', reason: 'ip 6', issued_at: '2026-09-06 00:00:00.000' }),
        expected('mute', {
            account_id: '4',
            game_account_id: '22',
            reason: 'spam',
            expires_at: utc((now + 600) * 1000),
        }),
        expected('mute', {
            account_id: '5',
            game_account_id: '27',
            reason: 'say "hi" é',
            expires_at: '2106-02-07 06:28:15.000',
        }),
        ...[29, 30, 31, 33].map((id) =>
            expected('mute', {
                account_id: String(id === 33 ? 10 : id - 22),
                game_account_id: String(id),
                reason: `mute ${id}`,
                expires_at: utc((now + 900) * 1000),
            }),
        ),
        expected('mute', {
            account_id: '5',
            game_account_id: '35',
            expires_at: '9999-12-31 23:59:59.000',
        }),
        expected('mute', {
            account_id: '5',
            game_account_id: '38',
            reason: long.slice(0, 1024),
            expires_at: utc((now + 600) * 1000),
        }),
        expected('mute', {
            account_id: '5',
            game_account_id: '39',
            expires_at: utc((now + 600) * 1000),
        }),
    ]);

    await migration.up(q, DataTypes); // A second run adds nothing.
    assert.deepEqual(await ledger(db), first);
    // Comparable across runs that start in different seconds: times relative to this run's clock.
    const relative = (value) => {
        const offset = value && Date.parse(value.replace(' ', 'T') + 'Z') / 1000 - now;
        return value && Math.abs(offset) < 86400 ? `now + ${offset}` : value;
    };
    return withoutIds.map(({ issued_at: issued, expires_at: expires, ...row }) => ({
        ...row,
        issued_at: row.kind === 'ip-ban' ? issued : 'migration time',
        expires_at: relative(expires),
    }));
}

// Opt-in only: create and remove uniquely named databases on the isolated loopback test server.
// BGS_SOCIAL_TEST_PORT=33421 node --test --test-concurrency=1 test/sanction-import-migration.test.js
test(
    'MariaDB imports exactly the bans and mutes in force once, the same under any session time zone',
    { skip: !process.env.BGS_SOCIAL_TEST_PORT, timeout: 60000 },
    async (t) => {
        const east = await importFixture(t, '+05:00');
        const west = await importFixture(t, '-05:00');
        assert.deepEqual(west, east);
    },
);
