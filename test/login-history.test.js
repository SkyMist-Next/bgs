'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomBytes } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { Sequelize, DataTypes } = require('sequelize');
const {
    LoginHistory,
    recordLogin,
    retentionDays,
    poolBusy,
    DEFAULT_DAYS,
    MAX_IN_FLIGHT,
    INSERT_TIMEOUT_MS,
    PRUNE_BATCH,
    INSERT_DEADLINE_S,
    SELECT_DEADLINE_S,
    DELETE_DEADLINE_S,
} = require('../utils/login-history');
const migration = require('../migrations/20261213000003-account-logins');
const { fixture, tick } = require('./support/server-fixture');
const worker = require('../server');

const NOW = Date.UTC(2026, 11, 13, 1, 2, 3, 456);
const NOW_SQL = '2026-12-13 01:02:03.456';
const DAY = 86400000;
const ACCOUNT = '9007199254740993';
const GAME = '9007199254740995';
const REALM = '11111111-1111-4111-8111-111111111111';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quiet = () => ({ info() {}, error() {} });

function recorder({ insert } = {}) {
    const calls = [];
    const logs = [];
    const sequelize = {
        query(sql, options) {
            calls.push({ sql, options });
            return insert ? insert(sql, options) : Promise.resolve([1, 1]);
        },
    };
    const logger = {
        info: (message, fields) => logs.push({ message, ...fields }),
        error: (message, fields) => logs.push({ level: 'error', message, ...fields }),
    };
    return { calls, logs, sequelize, logger };
}

function history(f, options = {}) {
    return new LoginHistory({
        sequelize: f.sequelize,
        logger: f.logger,
        now: () => NOW,
        ...options,
    });
}

test('contract constants: 90 days by default, 5000-row batches, a small bounded insert', () => {
    assert.equal(DEFAULT_DAYS, 90);
    assert.equal(PRUNE_BATCH, 5000);
    assert.ok(MAX_IN_FLIGHT >= 1 && MAX_IN_FLIGHT < 5, 'below the default pool maximum');
    assert.ok(INSERT_TIMEOUT_MS > 0 && INSERT_TIMEOUT_MS <= 2000);
    assert.equal(INSERT_DEADLINE_S * 1000, INSERT_TIMEOUT_MS, 'the server aborts when the client stops waiting');
    assert.ok(SELECT_DEADLINE_S > 0 && SELECT_DEADLINE_S <= DELETE_DEADLINE_S && DELETE_DEADLINE_S <= 60);
});

test('LOGIN_HISTORY_DAYS: unset means 90, 0 turns it off, anything unparsable turns it off', () => {
    for (const value of [undefined, null, '']) {
        assert.deepEqual(retentionDays(value), { days: 90, valid: true });
    }
    assert.deepEqual(retentionDays('0'), { days: 0, valid: true });
    assert.deepEqual(retentionDays(0), { days: 0, valid: true });
    assert.deepEqual(retentionDays('30'), { days: 30, valid: true });
    assert.deepEqual(retentionDays('36500'), { days: 36500, valid: true });
    for (const value of ['abc', '-1', '1.5', ' 30', '30d', '0x10', '1e3', '36501', '999999', 'NaN']) {
        assert.deepEqual(retentionDays(value), { days: 0, valid: false }, value);
    }
});

test('record writes the contract columns for each event, deferred and outside any transaction', async () => {
    const f = recorder();
    const h = history(f, { maxInFlight: 3 });
    assert.equal(
        h.record({ event: 'client', accountId: ACCOUNT, address: '192.0.2.1', build: 15595 }),
        undefined,
    );
    assert.equal(f.calls.length, 0, 'the insert starts after the caller continues');
    h.record({
        event: 'web',
        accountId: ACCOUNT,
        gameAccountId: GAME,
        realmUid: REALM,
        address: '192.0.2.2',
        build: '',
    });
    h.record({
        event: 'join',
        accountId: '1',
        gameAccountId: GAME,
        realmUid: REALM,
        address: '2001:db8::1',
        build: 26972,
    });
    await h.close();
    assert.deepEqual(
        f.calls.map((call) => call.options.replacements),
        [
            ['client', BigInt(ACCOUNT), null, null, '192.0.2.1', 15595, NOW_SQL],
            ['web', BigInt(ACCOUNT), null, null, '192.0.2.2', null, NOW_SQL],
            ['join', 1n, BigInt(GAME), REALM, '2001:db8::1', 26972, NOW_SQL],
        ],
    );
    for (const { sql, options } of f.calls) {
        assert.match(
            sql.replace(/\s+/g, ' '),
            /^SET STATEMENT max_statement_time=2 FOR INSERT INTO account_logins \(event, account_id, game_account_id, realm_uid, address, build, created_at\) VALUES \(\?, \?, \?, \?, \?, \?, \?\)$/,
        );
        assert.equal(options.transaction, null);
        assert.equal(options.type, 'INSERT');
    }
    assert.equal(h.counts.recorded, 3);
});

test('record stores the canonical address the IP-ban checks use and drops unusable rows', async () => {
    const f = recorder();
    const h = history(f);
    h.record({ event: 'client', accountId: ACCOUNT, address: '::ffff:192.0.2.7' });
    h.record({ event: 'client', accountId: ACCOUNT, address: '2001:0DB8:0000::0001' });
    for (const entry of [
        { event: 'client', accountId: ACCOUNT, address: 'not-an-address' },
        { event: 'client', accountId: ACCOUNT, address: 'fe80::1%eth0' },
        { event: 'client', accountId: ACCOUNT },
        { event: 'client', accountId: 'x', address: '192.0.2.1' },
        { event: 'client', accountId: undefined, address: '192.0.2.1' },
        { event: 'other', accountId: ACCOUNT, address: '192.0.2.1' },
        { event: 'join', accountId: ACCOUNT, address: '192.0.2.1', realmUid: REALM },
        { event: 'join', accountId: ACCOUNT, gameAccountId: GAME, address: '192.0.2.1' },
        undefined,
    ]) {
        assert.equal(h.record(entry), undefined);
    }
    await h.close();
    assert.deepEqual(
        f.calls.map((call) => call.options.replacements[4]),
        ['192.0.2.7', '2001:db8::1'],
    );
    assert.equal(h.counts.invalid, 8);
});

test('a rejected insert neither rejects nor delays the caller and logs counters only', async () => {
    let unhandled = 0;
    const onUnhandled = () => unhandled++;
    process.on('unhandledRejection', onUnhandled);
    try {
        for (const insert of [
            () => Promise.reject(Object.assign(new Error('secret 192.0.2.1'), { code: 'ER_LOCK_DEADLOCK' })),
            () => {
                throw new Error('synchronous driver failure');
            },
        ]) {
            const f = recorder({ insert });
            const h = history(f);
            assert.equal(
                h.record({ event: 'client', accountId: ACCOUNT, address: '192.0.2.1' }),
                undefined,
            );
            await h.close();
            assert.equal(h.counts.failed, 1);
            assert.equal(f.logs.length, 1);
            assert.equal(f.logs[0].message, 'Login history row not recorded');
            assert.equal(f.logs[0].reason, 'failed');
            assert.doesNotMatch(JSON.stringify(f.logs), /192\.0\.2\.1|9007199254740993|secret/);
        }
        await delay(5);
        assert.equal(unhandled, 0);
    } finally {
        process.removeListener('unhandledRejection', onUnhandled);
    }
});

test('a never-resolving insert times out, keeps its slot and does not delay the caller or shutdown', async () => {
    const f = recorder({ insert: () => new Promise(() => {}) });
    const h = history(f, { insertTimeout: 20, maxInFlight: 1 });
    const started = performance.now();
    assert.equal(
        h.record({ event: 'client', accountId: ACCOUNT, address: '192.0.2.1' }),
        undefined,
    );
    assert.ok(performance.now() - started < 20);
    await delay(40);
    assert.equal(h.counts.timedOut, 1);
    // The hung query still holds its connection: no second one is taken for history.
    assert.equal(h.inFlight.size, 1);
    h.record({ event: 'client', accountId: ACCOUNT, address: '192.0.2.1' });
    await tick();
    assert.equal(f.calls.length, 1);
    assert.equal(h.counts.dropped, 1);
    const closing = performance.now();
    await h.close();
    assert.ok(performance.now() - closing < 1000, 'shutdown waits at most the insert timeout');
});

test('the in-flight cap drops rows instead of queueing them', async () => {
    const pending = [];
    const f = recorder({
        insert: () => new Promise((resolve) => pending.push(resolve)),
    });
    const h = history(f, { maxInFlight: 2 });
    for (let i = 0; i < 5; i++) {
        h.record({ event: 'client', accountId: ACCOUNT, address: '192.0.2.1' });
    }
    await tick();
    assert.equal(f.calls.length, 2);
    assert.equal(h.counts.dropped, 3);
    pending.splice(0).forEach((resolve) => resolve([1, 1]));
    await tick();
    assert.equal(h.inFlight.size, 0);
    h.record({ event: 'client', accountId: ACCOUNT, address: '192.0.2.1' });
    await tick();
    assert.equal(f.calls.length, 3, 'nothing queued was replayed; a free slot is used again');
    pending.splice(0).forEach((resolve) => resolve([1, 1]));
    await h.close();
});

test('a saturated or contended connection pool drops the row rather than wait for a connection', async () => {
    const f = recorder();
    const h = history(f);
    const pool = { size: 5, available: 0, using: 5, waiting: 0, maxSize: 5 };
    f.sequelize.connectionManager = { pool };
    assert.equal(poolBusy(f.sequelize), true);
    h.record({ event: 'client', accountId: ACCOUNT, address: '192.0.2.1' });
    Object.assign(pool, { available: 1, using: 4, waiting: 1 });
    assert.equal(poolBusy(f.sequelize), true);
    h.record({ event: 'client', accountId: ACCOUNT, address: '192.0.2.1' });
    Object.assign(pool, { size: 3, available: 0, using: 3, waiting: 0 });
    assert.equal(poolBusy(f.sequelize), false, 'the pool can still grow');
    h.record({ event: 'client', accountId: ACCOUNT, address: '192.0.2.1' });
    await h.close();
    assert.equal(h.counts.dropped, 2);
    assert.equal(f.calls.length, 1);
    assert.equal(poolBusy({}), false);
});

test('LOGIN_HISTORY_DAYS=0 writes nothing, prunes nothing and starts no timer', async () => {
    const f = recorder();
    const h = history(f, { days: 0 });
    assert.equal(h.enabled, false);
    h.record({ event: 'client', accountId: ACCOUNT, address: '192.0.2.1' });
    assert.equal(await h.prune(), 0);
    h.startPruning();
    assert.equal(h.timer, null);
    await h.close();
    assert.equal(f.calls.length, 0);
});

test('failures log one summary line a minute with running counters', async () => {
    let now = NOW;
    const f = recorder({ insert: () => Promise.reject(new Error('down')) });
    const h = history(f, { now: () => now });
    for (let i = 0; i < 3; i++) {
        h.record({ event: 'client', accountId: ACCOUNT, address: '192.0.2.1' });
        await tick();
    }
    assert.equal(f.logs.length, 1);
    now += 60000;
    h.record({ event: 'client', accountId: ACCOUNT, address: '192.0.2.1' });
    await h.close();
    assert.equal(f.logs.length, 2);
    assert.equal(f.logs[1].failed, 4);
});

test('recordLogin shields the caller from a history that throws, rejects or hangs', async () => {
    let unhandled = 0;
    const onUnhandled = () => unhandled++;
    process.on('unhandledRejection', onUnhandled);
    try {
        const entry = { event: 'client', accountId: ACCOUNT, address: '192.0.2.1' };
        assert.equal(recordLogin(undefined, entry), undefined);
        assert.equal(recordLogin({}, entry), undefined);
        assert.equal(
            recordLogin(
                {
                    record() {
                        throw new Error('synchronous');
                    },
                },
                entry,
            ),
            undefined,
        );
        assert.equal(recordLogin({ record: async () => Promise.reject(new Error('async')) }, entry), undefined);
        assert.equal(recordLogin({ record: () => new Promise(() => {}) }, entry), undefined);
        await delay(5);
        assert.equal(unhandled, 0);
    } finally {
        process.removeListener('unhandledRejection', onUnhandled);
    }
});

// An in-memory account_logins answering the two prune statements.
function table(ages, { busyAfter } = {}) {
    const rows = new Map(ages.map((age, i) => [String(i + 1), NOW - age]));
    const statements = [];
    const sequelize = {
        connectionManager: { pool: { size: 1, available: 1, using: 0, waiting: 0, maxSize: 5 } },
        async query(sql, options) {
            statements.push({ sql, options });
            if (busyAfter !== undefined && statements.length >= busyAfter) {
                sequelize.connectionManager.pool.waiting = 1;
            }
            if (/ FOR SELECT /.test(sql.replace(/\s+/g, ' '))) {
                const [cutoff, limit] = options.replacements;
                const before = Date.parse(cutoff.replace(' ', 'T') + 'Z');
                return [...rows]
                    .filter(([, created]) => created < before)
                    .sort((a, b) => a[1] - b[1])
                    .slice(0, limit)
                    .map(([id]) => ({ id }));
            }
            await tick();
            let deleted = 0;
            for (const id of options.replacements[0]) {
                deleted += rows.delete(String(id)) ? 1 : 0;
            }
            return deleted;
        },
    };
    return { rows, statements, sequelize };
}

test('prune deletes only rows older than the limit by primary key, without locking reads', async () => {
    const t = table([100 * DAY, 91 * DAY, 90 * DAY + 1, 90 * DAY - 1000, DAY, 0]);
    const h = new LoginHistory({ sequelize: t.sequelize, now: () => NOW });
    assert.equal(await h.prune(), 3);
    assert.deepEqual([...t.rows.keys()], ['4', '5', '6']);
    const [select, remove] = t.statements;
    assert.equal(
        select.sql.replace(/\s+/g, ' '),
        'SET STATEMENT max_statement_time=5 FOR SELECT id FROM account_logins WHERE created_at < ? ORDER BY created_at LIMIT ?',
    );
    assert.deepEqual(select.options.replacements, ['2026-09-14 01:02:03.456', 5000]);
    assert.equal(
        remove.sql.replace(/\s+/g, ' '),
        'SET STATEMENT max_statement_time=15 FOR DELETE FROM account_logins WHERE id IN (?)',
    );
    assert.deepEqual(remove.options.replacements, [[1n, 2n, 3n]]);
    for (const { options } of t.statements) {
        assert.equal(options.transaction, null);
    }
});

test('prune works in batches, pauses between them, and stops at the first short or empty batch', async () => {
    for (const [old, selects, deletes] of [
        [7, 3, 3],
        [6, 3, 2],
        [0, 1, 0],
    ]) {
        const t = table([...Array(old).fill(200 * DAY), DAY]);
        const h = new LoginHistory({ sequelize: t.sequelize, now: () => NOW, batch: 3, pause: 1 });
        assert.equal(await h.prune(), old);
        const kinds = t.statements.map(({ sql }) => sql.replace(/\s+/g, ' ').split(' ')[4]);
        assert.equal(kinds.filter((kind) => kind === 'SELECT').length, selects);
        assert.equal(kinds.filter((kind) => kind === 'DELETE').length, deletes);
        assert.equal(t.rows.size, 1);
    }
});

test('prune is single-flight per process and safe with several instances at once', async () => {
    const t = table(Array(20).fill(200 * DAY));
    const a = new LoginHistory({ sequelize: t.sequelize, now: () => NOW, batch: 3, pause: 0 });
    const b = new LoginHistory({ sequelize: t.sequelize, now: () => NOW, batch: 3, pause: 0 });
    assert.equal(a.prune(), a.prune());
    const [first, second] = await Promise.all([a.prune(), b.prune()]);
    assert.equal(first + second, 20, 'each row is counted by the instance that removed it');
    assert.equal(t.rows.size, 0);
});

const STATEMENT_TIMEOUT = () =>
    Object.assign(new Error('secret statement text'), {
        name: 'SequelizeDatabaseError',
        original: { code: 'ER_STATEMENT_TIMEOUT', errno: 1969 },
    });

test('an insert the server aborts at its deadline is counted with its code only', async () => {
    const f = recorder({ insert: () => Promise.reject(STATEMENT_TIMEOUT()) });
    const h = history(f);
    h.record({ event: 'client', accountId: ACCOUNT, address: '192.0.2.1' });
    await h.close();
    assert.equal(h.counts.failed, 1);
    assert.equal(f.logs[0].reason, 'failed');
    assert.equal(f.logs[0].code, 'ER_STATEMENT_TIMEOUT');
    assert.equal(f.logs[0].errno, 1969);
    assert.doesNotMatch(JSON.stringify(f.logs), /secret|192\.0\.2\.1|9007199254740993/);
});

test('a prune statement aborted at its deadline ends the run quietly, logged once a day', async () => {
    let now = NOW;
    for (const kind of ['SELECT', 'DELETE']) {
        const t = table(Array(10).fill(200 * DAY));
        const query = t.sequelize.query;
        let aborts = true;
        t.sequelize.query = async (sql, options) => {
            const statement = sql.replace(/\s+/g, ' ');
            if (aborts && statement.includes(' FOR ' + kind + ' ') && t.statements.length >= 2) {
                t.statements.push({ sql, options });
                throw STATEMENT_TIMEOUT();
            }
            return query(sql, options);
        };
        const logs = [];
        const h = new LoginHistory({
            sequelize: t.sequelize,
            logger: {
                info: (message, fields) => logs.push({ message, ...fields }),
                error: (message) => logs.push({ level: 'error', message }),
            },
            now: () => now,
            batch: 3,
            pause: 0,
        });
        assert.equal(await h.prune(), 3, kind);
        assert.equal(await h.prune(), 0, 'the next run tries again and stops again');
        assert.equal(h.counts.pruneDeadlines, 2);
        assert.deepEqual(logs, [
            {
                message: 'Login history pruning stopped at a statement deadline',
                errorName: 'SequelizeDatabaseError',
                code: 'ER_STATEMENT_TIMEOUT',
                errno: 1969,
                deleted: 3,
                pruneDeadlines: 1,
            },
        ]);
        now += DAY;
        await h.prune();
        assert.equal(logs.length, 2, 'a persistent stall is reported again a day later');
        aborts = false;
        now += DAY;
    }
});

test('a deadlock with another pruning instance ends the run quietly; other failures reject', async () => {
    for (const [failure, outcome] of [
        [{ original: { code: 'ER_LOCK_DEADLOCK', errno: 1213 } }, 'quiet'],
        [{ parent: { errno: 1213 } }, 'quiet'],
        [{ original: { code: 'ER_LOCK_WAIT_TIMEOUT', errno: 1205 } }, 'reject'],
    ]) {
        const t = table(Array(10).fill(200 * DAY));
        const query = t.sequelize.query;
        let deletes = 0;
        t.sequelize.query = async (sql, options) => {
            if (/ FOR DELETE /.test(sql.replace(/\s+/g, ' ')) && ++deletes === 2) {
                throw Object.assign(new Error('conflict'), failure);
            }
            return query(sql, options);
        };
        const h = new LoginHistory({ sequelize: t.sequelize, now: () => NOW, batch: 3, pause: 0 });
        if (outcome === 'quiet') {
            assert.equal(await h.prune(), 3);
        } else {
            await assert.rejects(h.prune(), /conflict/);
        }
        assert.equal(deletes, 2, 'no further batch after the failure');
    }
});

test('prune yields to a contended pool and ends early when pruning stops', async () => {
    const busy = table(Array(10).fill(200 * DAY), { busyAfter: 2 });
    const h = new LoginHistory({ sequelize: busy.sequelize, now: () => NOW, batch: 3, pause: 0 });
    assert.equal(await h.prune(), 3);
    assert.equal(busy.rows.size, 7);

    const t = table(Array(10).fill(200 * DAY));
    const stopping = new LoginHistory({ sequelize: t.sequelize, now: () => NOW, batch: 3, pause: 60000 });
    const run = stopping.prune();
    while (t.statements.length < 2) {
        await tick();
    }
    const started = performance.now();
    stopping.stopPruning();
    assert.equal(await run, 3);
    assert.ok(performance.now() - started < 1000, 'the pause is cut short');
    assert.equal(await stopping.prune(), 0);
});

test('the prune timer is unref\'d, jittered after a minimum delay, hourly, and cleared on stop', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const runs = [];
    const h = new LoginHistory({
        sequelize: {},
        logger: { info() {}, error() {} },
        random: () => 0.25,
    });
    h.prune = async () => {
        runs.push(Date.now());
        return 0;
    };
    h.startPruning();
    assert.ok(h.timer);
    h.startPruning(); // Idempotent.
    t.mock.timers.tick(60000 + 900000 - 1);
    await tick();
    assert.equal(runs.length, 0);
    t.mock.timers.tick(1);
    await tick();
    assert.equal(runs.length, 1);
    t.mock.timers.tick(3600000 - 1);
    await tick();
    assert.equal(runs.length, 1);
    t.mock.timers.tick(1);
    await tick();
    assert.equal(runs.length, 2);
    h.stopPruning();
    assert.equal(h.timer, null);
    t.mock.timers.tick(10 * 3600000);
    await tick();
    assert.equal(runs.length, 2);
    h.startPruning();
    assert.equal(h.timer, null, 'a stopped history never restarts');
});

test('a real prune timer does not keep the process alive', () => {
    const h = new LoginHistory({ sequelize: {} });
    h.startPruning();
    try {
        assert.equal(h.timer.hasRef(), false);
    } finally {
        h.stopPruning();
    }
});

test('a prune failure is logged without detail and the next run is still scheduled', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const logs = [];
    const h = new LoginHistory({
        sequelize: {},
        logger: { info() {}, error: (message, fields) => logs.push({ message, ...fields }) },
        random: () => 0,
        minDelay: 10,
        interval: 100,
    });
    let calls = 0;
    h.prune = async () => {
        calls++;
        throw Object.assign(new Error('secret'), { code: 'ER_LOCK_WAIT_TIMEOUT' });
    };
    h.startPruning();
    t.mock.timers.tick(10);
    await tick();
    t.mock.timers.tick(100);
    await tick();
    h.stopPruning();
    assert.equal(calls, 2);
    assert.deepEqual(logs[0], {
        message: 'Login history pruning failed',
        errorName: 'Error',
        code: 'ER_LOCK_WAIT_TIMEOUT',
    });
});

test('only the authentication worker prunes, and its timer is cleared on shutdown', async (t) => {
    class TestService {
        getServiceName() {
            return 'TestService';
        }
        getServiceHash() {
            return 123;
        }
        async handleCall() {
            return Buffer.from('reply');
        }
        async sendError() {
            return Buffer.from('error');
        }
    }
    for (const [config, pruning] of [
        [{ service: 'authentication' }, true],
        [{ service: 'account' }, false],
        [{ service: 'authentication', loginHistoryDays: '0' }, false],
        [{ service: 'authentication', loginHistoryDays: 'ninety' }, false],
    ]) {
        const state = fixture(config);
        const errors = [];
        state.options.logger = { ...state.options.logger, error: (message) => errors.push(message) };
        const server = worker.createServer({ ...state.options, Service: TestService });
        t.after(() => server.stop());
        await server.start();
        const loginHistory = server.dependencies.models.loginHistory;
        assert.ok(loginHistory instanceof LoginHistory);
        assert.equal(Boolean(loginHistory.timer), pruning, JSON.stringify(config));
        if (pruning) {
            assert.equal(loginHistory.timer.hasRef(), false);
        }
        assert.equal(
            errors.includes('LOGIN_HISTORY_DAYS is invalid; login history is off'),
            config.loginHistoryDays === 'ninety',
        );
        const stopping = server.stop();
        assert.equal(loginHistory.timer, null, 'cleared synchronously when stopping begins');
        assert.equal(loginHistory.stopped, true);
        assert.equal((await stopping).exitCode, 0);
        assert.equal(loginHistory.closed, true);
    }
});

test('the server waits for an in-flight insert before closing SQL', async (t) => {
    const state = fixture();
    let finish;
    const order = [];
    state.models.sequelize.query = () =>
        new Promise((resolve) => {
            finish = () => {
                order.push('insert');
                resolve([1, 1]);
            };
        });
    const close = state.models.sequelize.close;
    state.models.sequelize.close = async () => {
        order.push('sql.close');
        return close();
    };
    const rest = require('../rest').createServer(state.options);
    t.after(() => rest.stop());
    await rest.start();
    rest.dependencies.models.loginHistory.record({ event: 'web', accountId: ACCOUNT, address: '192.0.2.1' });
    await tick();
    const stopping = rest.stop();
    await tick();
    finish();
    assert.equal((await stopping).exitCode, 0);
    assert.deepEqual(order, ['insert', 'sql.close']);
});

// Opt-in only: the real statements against an isolated loopback MariaDB.
// BGS_SOCIAL_TEST_PORT=33323 node --test --test-concurrency=1 test/login-history.test.js
test(
    'MariaDB stores each event and prunes only old rows in batches, with two instances at once',
    { skip: !process.env.BGS_SOCIAL_TEST_PORT, timeout: 60000 },
    async (t) => {
        const port = Number(process.env.BGS_SOCIAL_TEST_PORT);
        assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
        const database = 'login_history_test_' + randomBytes(6).toString('hex');
        const options = {
            host: '127.0.0.1',
            port,
            dialect: 'mysql',
            logging: false,
            timezone: '+00:00',
            dialectOptions: {
                supportBigNumbers: true,
                bigNumberStrings: true,
                charset: 'utf8mb4',
            },
        };
        const admin = new Sequelize('', 'root', '', options),
            db = new Sequelize(database, 'root', '', options);
        t.after(async () => {
            try {
                await db.close();
                await admin.query(`DROP DATABASE IF EXISTS ${database}`);
            } finally {
                await admin.close();
            }
        });
        await admin.query(
            `CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
        );
        await migration.up(db.getQueryInterface(), DataTypes);

        const recorderHistory = new LoginHistory({ sequelize: db, now: () => NOW });
        recorderHistory.record({ event: 'client', accountId: ACCOUNT, address: '::ffff:192.0.2.9', build: 15595 });
        await recorderHistory.close();
        const second = new LoginHistory({ sequelize: db, now: () => NOW + 1 });
        second.record({ event: 'web', accountId: ACCOUNT, address: '2001:db8::2' });
        second.record({
            event: 'join',
            accountId: ACCOUNT,
            gameAccountId: GAME,
            realmUid: REALM,
            address: '192.0.2.9',
            build: 4294967295,
        });
        await second.close();
        assert.equal(recorderHistory.counts.recorded + second.counts.recorded, 3);
        const [stored] = await db.query(`SELECT event, CAST(account_id AS CHAR) AS account,
            CAST(game_account_id AS CHAR) AS game, realm_uid, address, build,
            DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s.%f') AS created
            FROM account_logins ORDER BY event`);
        assert.deepEqual(
            stored.map((row) => ({ ...row, build: row.build === null ? null : Number(row.build) })),
            [
                {
                    event: 'client',
                    account: ACCOUNT,
                    game: null,
                    realm_uid: null,
                    address: '192.0.2.9',
                    build: 15595,
                    created: '2026-12-13 01:02:03.456000',
                },
                {
                    event: 'join',
                    account: ACCOUNT,
                    game: GAME,
                    realm_uid: REALM,
                    address: '192.0.2.9',
                    build: 4294967295,
                    created: '2026-12-13 01:02:03.457000',
                },
                {
                    event: 'web',
                    account: ACCOUNT,
                    game: null,
                    realm_uid: null,
                    address: '2001:db8::2',
                    build: null,
                    created: '2026-12-13 01:02:03.457000',
                },
            ],
        );

        // 23 rows past the limit, one just inside it, plus the three above.
        const old = [];
        for (let i = 0; i < 23; i++) {
            old.push(new Date(NOW - 91 * DAY - i * 1000).toISOString().replace('T', ' ').replace('Z', ''));
        }
        old.push(new Date(NOW - 90 * DAY + 1000).toISOString().replace('T', ' ').replace('Z', ''));
        for (const created of old) {
            await db.query(
                `INSERT INTO account_logins (event, account_id, address, created_at)
                VALUES ('client', 1, '192.0.2.1', ?)`,
                { replacements: [created] },
            );
        }
        const pruneA = new LoginHistory({ sequelize: db, now: () => NOW, batch: 5, pause: 0 });
        const pruneB = new LoginHistory({ sequelize: db, now: () => NOW, batch: 5, pause: 0 });
        const [a, b] = await Promise.all([pruneA.prune(), pruneB.prune()]);
        assert.equal(a + b, 23);
        const [[{ count }]] = await db.query('SELECT COUNT(*) AS count FROM account_logins');
        assert.equal(Number(count), 4);
        assert.equal(await pruneA.prune(), 0, 'nothing left to delete');

        // The id lookup uses the created_at index; deletion is by primary key.
        const [[plan]] = await db.query(
            `EXPLAIN SELECT id FROM account_logins
            WHERE created_at < '2026-01-01' ORDER BY created_at LIMIT 5000`,
        );
        assert.equal(plan.key, 'account_logins_created');
    },
);

// Opt-in only: the server-side deadline aborts lock waits and leaves the pooled connection clean.
// BGS_SOCIAL_TEST_PORT=33323 node --test --test-concurrency=1 test/login-history.test.js
test(
    'MariaDB aborts history statements stuck on a metadata lock or a gap lock and reuses the connection',
    { skip: !process.env.BGS_SOCIAL_TEST_PORT, timeout: 60000 },
    async (t) => {
        const port = Number(process.env.BGS_SOCIAL_TEST_PORT);
        assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
        const database = 'login_history_lock_' + randomBytes(6).toString('hex');
        const options = (max) => ({
            host: '127.0.0.1',
            port,
            dialect: 'mysql',
            logging: false,
            timezone: '+00:00',
            pool: { max, min: 0 },
            dialectOptions: { supportBigNumbers: true, bigNumberStrings: true },
        });
        const admin = new Sequelize('', 'root', '', options(1));
        await admin.query(`CREATE DATABASE ${database}`);
        // One connection each: history must reuse the very connection it was aborted on.
        const db = new Sequelize(database, 'root', '', options(1)),
            holder = new Sequelize(database, 'root', '', options(1));
        t.after(async () => {
            try {
                await holder.close();
                await db.close();
                await admin.query(`DROP DATABASE IF EXISTS ${database}`);
            } finally {
                await admin.close();
            }
        });
        await migration.up(db.getQueryInterface(), DataTypes);
        await db.query(
            `INSERT INTO account_logins (event, account_id, address, created_at)
            VALUES ('client', 1, '192.0.2.1', '2000-01-01 00:00:00.000')`,
        );
        const settled = async (h) => {
            const started = performance.now();
            while (h.inFlight.size) {
                assert.ok(performance.now() - started < 10000, 'the insert was not aborted');
                await delay(20);
            }
            return performance.now() - started;
        };
        const entry = { event: 'client', accountId: ACCOUNT, address: '192.0.2.1' };

        // (a) Metadata lock: another session holds the table for writing.
        await holder.query('LOCK TABLES account_logins WRITE');
        const h = new LoginHistory({ sequelize: db, now: () => NOW, logger: quiet() });
        h.record(entry);
        const metadataMs = await settled(h);
        t.diagnostic(`insert behind a metadata lock aborted after ${Math.round(metadataMs)} ms`);
        assert.ok(metadataMs >= 1500 && metadataMs < 5000, String(metadataMs));
        assert.equal(h.counts.recorded, 0);
        assert.equal(h.counts.failed + h.counts.timedOut, 1);
        // The id lookup of a prune is bounded the same way and ends its run quietly.
        const pruner = new LoginHistory({ sequelize: db, now: () => NOW, logger: quiet() });
        const pruneStarted = performance.now();
        assert.equal(await pruner.prune(), 0);
        const pruneMs = performance.now() - pruneStarted;
        t.diagnostic(`prune lookup behind a metadata lock ended after ${Math.round(pruneMs)} ms`);
        assert.ok(pruneMs >= 4000 && pruneMs < 8000, 'stopped by the 5 s deadline');
        assert.equal(pruner.counts.pruneDeadlines, 1);
        await holder.query('UNLOCK TABLES');

        // The aborted statement left nothing set on the pooled connection.
        const [[session]] = await db.query(
            'SELECT @@max_statement_time AS deadline, CONNECTION_ID() AS id',
        );
        assert.equal(Number(session.deadline), 0);
        h.record(entry);
        await settled(h);
        assert.equal(h.counts.recorded, 1, 'the same connection records again');
        const [[again]] = await db.query('SELECT CONNECTION_ID() AS id');
        assert.equal(again.id, session.id);

        // (b) Gap lock: an open transaction locks every id above the last row.
        const lock = await holder.transaction();
        await holder.query('SELECT id FROM account_logins WHERE id > 0 FOR UPDATE', {
            transaction: lock,
        });
        h.record(entry);
        const gapMs = await settled(h);
        t.diagnostic(`insert behind a gap lock aborted after ${Math.round(gapMs)} ms`);
        assert.ok(gapMs >= 1500 && gapMs < 5000, String(gapMs));
        assert.equal(h.counts.recorded, 1);
        await lock.rollback();
        h.record(entry);
        await settled(h);
        assert.equal(h.counts.recorded, 2);
        const [[{ count }]] = await db.query(
            "SELECT COUNT(*) AS count FROM account_logins WHERE address = '192.0.2.1' AND account_id = ?",
            { replacements: [ACCOUNT] },
        );
        assert.equal(Number(count), 2, 'the aborted inserts wrote nothing');
    },
);
