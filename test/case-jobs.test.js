'use strict';

// The control flow of the case jobs (SkyMist-Next/bgs#32) with a substitute database: settings,
// statements, batches, yielding, deadlocks and deadlines, the timer, logging and server wiring.
// What the statements do to real rows is in case-jobs-mariadb.test.js.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { performance } = require('node:perf_hooks');
const {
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
    statements: S,
} = require('../utils/case-jobs');
const { fixture, tick } = require('./support/server-fixture');
const worker = require('../server');

const NOW = Date.UTC(2027, 0, 15, 12, 0, 0, 0);
const flat = (sql) => sql.replace(/\s+/g, ' ');

// Cases due for each job, by id. A locked re-check passes while the case is still pending, and a
// change removes it, as the real statements would.
function substitute({ due = [], closed = [], busyAfter = Infinity, fail } = {}) {
    const pending = { expiry: new Set(due.map(String)), retention: new Set(closed.map(String)) };
    const statements = [];
    const transactions = [];
    const pool = { size: 1, available: 1, waiting: 0, maxSize: 5 };
    const sequelize = {
        connectionManager: { pool },
        async query(sql, options) {
            statements.push({ sql, options });
            if (statements.length >= busyAfter) {
                pool.waiting = 1;
            }
            await tick();
            fail?.(sql, statements);
            const [first, second, third] = options.replacements;
            const limited = (set) => [...set].slice(0, options.replacements.at(-1));
            switch (sql) {
                case S.SELECT_ANSWERED:
                    return limited(pending.expiry).map((id) => ({ id, account_id: '1' }));
                case S.SELECT_RETAINED:
                    return limited(pending.retention).map((id) => ({ id }));
                case S.LOCK_ACCOUNT:
                    return [{ id: '1' }];
                case S.LOCK_ANSWERED:
                    return [{ due: pending.expiry.has(String(second)) ? 1 : 0, since: '2027-01-01 00:00:00.000' }];
                case S.CLOSE_EXPIRED:
                    pending.expiry.delete(String(third));
                    return 1;
                case S.APPEND_EXPIRED:
                    return [1, 1];
                case S.LOCK_CLOSED:
                    return [{ due: pending.retention.has(String(second)) ? '1' : '0' }];
                case S.SANCTION_KEEPS:
                case S.SELECT_CONTENT:
                    return [];
                case S.CLEAR_CASE:
                    pending.retention.delete(String(second));
                    return 1;
                default:
                    throw new Error('unexpected statement ' + first);
            }
        },
        async transaction(callback) {
            const transaction = { id: transactions.length + 1 };
            transactions.push(transaction);
            return callback(transaction);
        },
    };
    return { sequelize, statements, transactions, pending, pool };
}

const jobs = (f, options = {}) =>
    new CaseJobs({ sequelize: f.sequelize, now: () => NOW, pause: 0, ...options });
const range = (n, from = 1) => Array.from({ length: n }, (_, i) => String(from + i));

test('contract defaults: 7 days answered, 365 days retention, bounded batches and deadlines', () => {
    assert.equal(DEFAULT_ANSWERED_DAYS, 7);
    assert.equal(DEFAULT_RETENTION_DAYS, 365);
    assert.equal(CASE_BATCH, 500);
    assert.equal(EVENT_BATCH, 1000);
    assert.ok(SELECT_DEADLINE_S > 0 && LOCK_DEADLINE_S > 0 && WRITE_DEADLINE_S <= 60);
});

test('SUPPORT_ANSWERED_DAYS and SUPPORT_RETENTION_DAYS: unset means the default, 0 off, invalid off', () => {
    for (const [parse, days] of [[answeredDays, 7], [caseRetentionDays, 365]]) {
        for (const value of [undefined, null, '']) {
            assert.deepEqual(parse(value), { days, valid: true });
        }
        assert.deepEqual(parse('0'), { days: 0, valid: true });
        assert.deepEqual(parse('30'), { days: 30, valid: true });
        assert.deepEqual(parse('36500'), { days: 36500, valid: true });
        for (const value of ['seven', '-1', '1.5', ' 7', '7d', '1e3', '36501']) {
            assert.deepEqual(parse(value), { days: 0, valid: false }, value);
        }
    }
});

test('ids are selected with a plain read outside a transaction; changes go by primary key under a lock', async () => {
    const f = substitute({ due: ['5'], closed: ['9'] });
    const job = jobs(f);
    assert.deepEqual(await job.run(), { expired: 1, deleted: 1 });
    const [select, ...expiry] = f.statements.slice(0, 5);
    assert.equal(
        flat(select.sql),
        "SET STATEMENT max_statement_time=5 FOR SELECT id, account_id FROM support_cases WHERE state = 'answered' AND updated_at < ? ORDER BY updated_at, id LIMIT ?",
    );
    assert.deepEqual(select.options.replacements, ['2027-01-08 12:00:00.000', 500]);
    assert.equal(select.options.transaction, null);
    assert.deepEqual(
        expiry.map(({ sql }) => sql),
        [S.LOCK_ACCOUNT, S.LOCK_ANSWERED, S.CLOSE_EXPIRED, S.APPEND_EXPIRED],
        'the account row, then the case row, then the writes',
    );
    assert.ok(expiry.every(({ options }) => options.transaction === f.transactions[0]));
    assert.deepEqual(expiry[0].options.replacements, [1n]);
    assert.deepEqual(expiry[1].options.replacements, ['2027-01-08 12:00:00.000', 5n]);
    assert.deepEqual(expiry[2].options.replacements, ['2027-01-15 12:00:00.000', '2027-01-15 12:00:00.000', 5n]);
    assert.deepEqual(expiry[3].options.replacements, [
        5n,
        '{"change":"expired","outcome":"resolved","days":7,"since":"2027-01-01T00:00:00.000Z"}',
        '2027-01-15 12:00:00.000',
    ]);
    const retention = f.statements.slice(5);
    assert.deepEqual(
        retention.map(({ sql }) => sql),
        [S.SELECT_RETAINED, S.LOCK_CLOSED, S.SANCTION_KEEPS, S.SELECT_CONTENT, S.CLEAR_CASE],
    );
    assert.deepEqual(retention[0].options.replacements, ['2026-01-15 12:00:00.000', '2026-01-15 12:00:00.000', 500]);
    assert.equal(retention[0].options.transaction, null);
    for (const sql of [S.SELECT_ANSWERED, S.SELECT_RETAINED]) {
        assert.doesNotMatch(sql, /FOR UPDATE|LOCK IN SHARE MODE/);
    }
    for (const sql of [S.LOCK_ACCOUNT, S.LOCK_ANSWERED, S.LOCK_CLOSED]) {
        assert.match(flat(sql), /WHERE id = \? FOR UPDATE$/);
    }
    assert.match(flat(S.CLEAR_EVENTS), /SET body = NULL, attachment = NULL WHERE id IN \(\?\)$/);
    assert.match(flat(S.CLEAR_CASE), /SET contact = NULL, summary = '', content_deleted_at = \? WHERE id = \?$/);
    assert.doesNotMatch(S.CLEAR_CASE, /updated_at/, 'retention does not move the case in the queue');
    for (const sql of Object.values(S)) {
        assert.match(sql, /^SET STATEMENT max_statement_time=(5|15) FOR /);
    }
});

test('each job turned off with 0 runs no statement, and with both off no timer starts', async () => {
    const f = substitute({ due: ['1'], closed: ['2'] });
    const off = jobs(f, { answeredDays: 0, retentionDays: 0 });
    assert.deepEqual(await off.run(), { expired: 0, deleted: 0 });
    assert.equal(f.statements.length, 0);
    off.start();
    assert.equal(off.timer, null);
    assert.deepEqual(await jobs(f, { answeredDays: 0 }).run(), { expired: 0, deleted: 1 });
    assert.ok(f.statements.every(({ sql }) => ![S.SELECT_ANSWERED, S.LOCK_ANSWERED].includes(sql)));
    f.statements.length = 0;
    assert.deepEqual(await jobs(f, { retentionDays: 0 }).run(), { expired: 1, deleted: 0 });
    assert.ok(f.statements.every(({ sql }) => ![S.SELECT_RETAINED, S.LOCK_CLOSED].includes(sql)));
    const one = jobs(f, { retentionDays: 0 });
    one.start();
    assert.ok(one.timer, 'one job on is enough for the timer');
    one.stop();
});

test('a run works in batches, stops at a short batch, and stops when a full batch changed nothing', async () => {
    const f = substitute({ due: range(7) });
    assert.equal(await jobs(f, { batch: 3 }).expire(), 7);
    assert.equal(f.statements.filter(({ sql }) => sql === S.SELECT_ANSWERED).length, 3);

    // Another writer wins every case of the batch: the selection would return the same rows again.
    const lost = substitute({ due: range(6) });
    const query = lost.sequelize.query;
    lost.sequelize.query = async (sql, options) =>
        sql === S.LOCK_ANSWERED ? [{ due: 0 }] : query(sql, options);
    assert.equal(await jobs(lost, { batch: 3 }).expire(), 0);
    assert.equal(lost.statements.filter(({ sql }) => sql === S.SELECT_ANSWERED).length, 1);
});

test('a run yields to a contended pool between cases and ends early when stopping', async () => {
    const busy = substitute({ due: range(10), busyAfter: 5 });
    assert.equal(await jobs(busy, { batch: 5 }).expire(), 1, 'the pool turned busy during the first case');
    assert.equal(busy.pending.expiry.size, 9);
    busy.pool.waiting = 0;
    busy.pool.available = 0;
    busy.pool.size = 5;
    const before = busy.statements.length;
    assert.equal(await jobs(busy).expire(), 0, 'no idle connection: nothing starts');
    assert.equal(busy.statements.length, before);

    const f = substitute({ closed: range(10) });
    const stopping = jobs(f, { batch: 3, pause: 60000 });
    const run = stopping.deleteContent();
    while (f.pending.retention.size > 7) {
        await tick();
    }
    const started = performance.now();
    stopping.stop();
    assert.equal(await run, 3);
    assert.ok(performance.now() - started < 1000, 'the pause is cut short');
    assert.equal(await stopping.deleteContent(), 0, 'a stopped instance never runs again');
});

test('each job is single-flight per process', async () => {
    const f = substitute({ due: range(4), closed: range(4, 10) });
    const job = jobs(f);
    assert.equal(job.expire(), job.expire());
    assert.equal(job.deleteContent(), job.deleteContent());
    assert.deepEqual(await job.run(), { expired: 4, deleted: 4 });
});

const failure = (code, errno) =>
    Object.assign(new Error('SECRET statement text with player@example.test'), {
        name: 'SequelizeDatabaseError',
        original: { code, errno },
    });

test('a deadlock ends the run quietly; a deadline ends it logged once a day; anything else rejects', async () => {
    const logs = [];
    const logger = {
        info: (message, fields) => logs.push({ message, ...fields }),
        error: (message, fields) => logs.push({ level: 'error', message, ...fields }),
    };
    let now = NOW;
    for (const [code, errno, outcome] of [
        ['ER_LOCK_DEADLOCK', 1213, 'quiet'],
        ['ER_STATEMENT_TIMEOUT', 1969, 'logged'],
        ['ER_LOCK_WAIT_TIMEOUT', 1205, 'reject'],
    ]) {
        let locks = 0;
        const f = substitute({
            closed: range(6),
            fail: (sql) => {
                if (sql === S.LOCK_CLOSED && ++locks === 2) {
                    throw failure(code, errno);
                }
            },
        });
        const job = new CaseJobs({ sequelize: f.sequelize, logger, now: () => now, pause: 0, answeredDays: 0 });
        if (outcome === 'reject') {
            await assert.rejects(job.deleteContent(), /SECRET/);
        } else {
            assert.equal(await job.deleteContent(), 1, code);
        }
        assert.equal(f.pending.retention.size, 5, 'no further case after the failure');
        if (outcome === 'logged') {
            assert.deepEqual(logs, [
                {
                    message: 'Support case job stopped at a statement deadline',
                    job: 'retention',
                    errorName: 'SequelizeDatabaseError',
                    code: 'ER_STATEMENT_TIMEOUT',
                    errno: 1969,
                    changed: 1,
                    deadlines: 1,
                },
            ]);
            locks = 0;
            await job.deleteContent();
            assert.equal(logs.length, 1, 'logged at most once a day');
            now += 86400000;
            locks = 0;
            await job.deleteContent();
            assert.equal(logs.length, 2);
        } else {
            assert.equal(logs.length, outcome === 'quiet' ? 0 : 2);
        }
        if (outcome === 'quiet') {
            assert.equal(job.counts.deadlocks, 1);
        }
    }
    assert.doesNotMatch(JSON.stringify(logs), /SECRET|player@example/);
});

test('the timer is unref\'d, jittered after a minimum delay, hourly, and cleared on stop', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const runs = [];
    const job = new CaseJobs({ sequelize: {}, logger: { info() {}, error() {} }, random: () => 0.5 });
    job.run = async () => {
        runs.push(Date.now());
        return { expired: 0, deleted: 0 };
    };
    job.start();
    job.start(); // Idempotent.
    t.mock.timers.tick(60000 + 1800000 - 1);
    await tick();
    assert.equal(runs.length, 0);
    t.mock.timers.tick(1);
    await tick();
    assert.equal(runs.length, 1);
    t.mock.timers.tick(3600000);
    await tick();
    assert.equal(runs.length, 2);
    job.stop();
    assert.equal(job.timer, null);
    t.mock.timers.tick(10 * 3600000);
    await tick();
    assert.equal(runs.length, 2);
    job.start();
    assert.equal(job.timer, null, 'a stopped instance never restarts');
});

test('a real timer does not keep the process alive', () => {
    const job = new CaseJobs({ sequelize: {} });
    job.start();
    try {
        assert.equal(job.timer.hasRef(), false);
    } finally {
        job.stop();
    }
});

test('a failed job is logged with its class and code only, the other job still runs, and the next run is scheduled', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const logs = [];
    const job = new CaseJobs({
        sequelize: {},
        logger: {
            info: (message, fields) => logs.push({ message, ...fields }),
            error: (message, fields) => logs.push({ message, ...fields }),
        },
        random: () => 0,
        minDelay: 10,
        interval: 100,
    });
    let runs = 0;
    job.expire = async () => {
        runs++;
        if (runs === 1) {
            throw failure('ER_LOCK_WAIT_TIMEOUT', 1205);
        }
        return 2;
    };
    job.deleteContent = async () => 3;
    job.start();
    t.mock.timers.tick(10);
    await tick();
    t.mock.timers.tick(100);
    await tick();
    job.stop();
    assert.equal(runs, 2);
    assert.deepEqual(logs, [
        { message: 'Support case job failed', job: 'expiry', errorName: 'SequelizeDatabaseError', code: 'ER_LOCK_WAIT_TIMEOUT', errno: 1205 },
        { message: 'Support case content deleted', cases: 3 },
        { message: 'Support cases expired', expired: 2 },
        { message: 'Support case content deleted', cases: 3 },
    ]);
    assert.doesNotMatch(JSON.stringify(logs), /SECRET|player@example/);
});

test('close waits for the current case a bounded time', async () => {
    const f = substitute({ due: range(3) });
    let finish;
    const query = f.sequelize.query;
    f.sequelize.query = async (sql, options) => {
        if (sql === S.CLOSE_EXPIRED) {
            await new Promise((resolve) => {
                finish = resolve;
            });
        }
        return query(sql, options);
    };
    const job = jobs(f, { closeTimeout: 50 });
    const run = job.expire();
    while (!finish) {
        await tick();
    }
    const started = performance.now();
    await job.close();
    assert.ok(performance.now() - started >= 40, 'waited for the case');
    finish();
    assert.equal(await run, 1, 'the case in hand finishes; no further case starts');
});

test('only the authentication worker runs the case jobs; invalid settings turn a job off', async (t) => {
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
    for (const [config, timer, days] of [
        [{ service: 'authentication' }, true, [7, 365]],
        [{ service: 'account' }, false, [7, 365]],
        [{ service: 'authentication', supportAnsweredDays: '0', supportRetentionDays: '0' }, false, [0, 0]],
        [{ service: 'authentication', supportAnsweredDays: 'seven', supportRetentionDays: '30' }, true, [0, 30]],
        [{ service: 'authentication', supportAnsweredDays: '3', supportRetentionDays: '1y' }, true, [3, 0]],
        [{ service: 'authentication', supportAnsweredDays: '', supportRetentionDays: '' }, true, [7, 365]],
    ]) {
        const state = fixture(config);
        const errors = [];
        state.options.logger = { ...state.options.logger, error: (message) => errors.push(message) };
        const server = worker.createServer({ ...state.options, Service: TestService });
        t.after(() => server.stop());
        await server.start();
        const caseJobs = server.dependencies.models.caseJobs;
        assert.ok(caseJobs instanceof CaseJobs);
        assert.deepEqual([caseJobs.answeredDays, caseJobs.retentionDays], days, JSON.stringify(config));
        assert.equal(Boolean(caseJobs.timer), timer, JSON.stringify(config));
        if (timer) {
            assert.equal(caseJobs.timer.hasRef(), false);
        }
        assert.equal(
            errors.includes('SUPPORT_ANSWERED_DAYS is invalid; case expiry is off'),
            config.supportAnsweredDays === 'seven',
        );
        assert.equal(
            errors.includes('SUPPORT_RETENTION_DAYS is invalid; case content retention is off'),
            config.supportRetentionDays === '1y',
        );
        const stopping = server.stop();
        assert.equal(caseJobs.timer, null, 'cleared synchronously when stopping begins');
        assert.equal(caseJobs.stopped, true);
        assert.equal((await stopping).exitCode, 0);
    }
});
