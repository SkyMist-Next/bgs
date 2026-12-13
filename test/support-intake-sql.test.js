'use strict';
// The support operations of the realm RPC against MariaDB (SkyMist-Next/bgs#30): what each one
// writes, every refusal and limit, the journal, and the races for an open slot.
//
// Opt-in only: one uniquely named database on the isolated loopback test server, migrated as
// scripts/deploy.js migrates (every file in migrations/, in order), dropped afterwards.
// BGS_SOCIAL_TEST_PORT=33930 node --test --test-concurrency=1 test/support-intake-sql.test.js
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { Sequelize, DataTypes, QueryTypes } = require('sequelize');
const mysql = require('mysql2/promise');
const createDatabase = require('../utils/database');
const RealmService = require('../realm/service');

const mariadb = { skip: !process.env.BGS_SOCIAL_TEST_PORT, timeout: 60000 };
const REALM = '22222222-2222-4222-8222-222222222222';
const POD = '33333333-3333-4333-8333-333333333333';
const INSTANCE = '44444444-4444-4444-8444-444444444444';
const SESSION = '55555555-5555-4555-8555-555555555555';
const START = Date.parse('2026-12-13T10:00:00.000Z');
const HOUR = 3600000;
const DAY = 86400000;
// Battle.net accounts and their game accounts: 101 owns 1001 and 1011.
const PLAYERS = { 1001: '101', 1011: '101', 1002: '102', 1003: '103', 1004: '104' };
const ACCOUNTS = [...new Set(Object.values(PLAYERS))];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stamp = (millis) => new Date(millis).toISOString().replace('T', ' ').replace('Z', '');

let shared;
function database() {
    shared ??= open();
    return shared;
}
after(async () => {
    if (!shared) {
        return;
    }
    const f = await shared;
    await Promise.allSettled(f.connections.map((connection) => connection.end()));
    await f.models.sequelize.close();
    await f.root.query(`DROP DATABASE IF EXISTS ${f.name}`);
    await f.root.close();
});

async function open() {
    const port = Number(process.env.BGS_SOCIAL_TEST_PORT);
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
    const name = 'support_intake_test_' + randomBytes(6).toString('hex');
    const root = new Sequelize('', 'root', '', {
        host: '127.0.0.1',
        port,
        dialect: 'mysql',
        logging: false,
    });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    const statements = [];
    // The realm worker's own database construction (time zone, JSON and BIGINT handling), with
    // the SQL trace a BGS_SQL_LOG_FILE would get.
    const models = createDatabase(
        {
            dialect: 'mysql',
            host: '127.0.0.1',
            port,
            username: 'root',
            password: '',
            database: name,
            pool: { max: 5 },
        },
        (sql) => statements.push(sql),
    );
    const q = models.sequelize.getQueryInterface();
    for (const file of fs.readdirSync(path.join(__dirname, '../migrations')).sort()) {
        if (file.endsWith('.js')) {
            await require('../migrations/' + file).up(q, DataTypes);
        }
    }
    const connections = [];
    const connect = async () => {
        const connection = await mysql.createConnection({
            host: '127.0.0.1',
            port,
            user: 'root',
            database: name,
            dateStrings: true,
            supportBigNumbers: true,
            bigNumberStrings: true,
            charset: 'utf8mb4',
        });
        connections.push(connection);
        return connection;
    };
    const sql = await connect();
    for (const account of ACCOUNTS) {
        await sql.query(
            `INSERT INTO accounts (id, email, hash, battle_tag, banned, suspended,
                wow_license_index_high_water, created_at, updated_at)
            VALUES (?, ?, 'x', ?, 0, 0, 2, '2026-01-01', '2026-01-01')`,
            [account, `a${account}@example.test`, `A${account}#1`],
        );
    }
    for (const [game, account] of Object.entries(PLAYERS)) {
        await sql.query(
            `INSERT INTO game_accounts (id, account_id, region, program, display_name, banned,
                suspended, wow_license_index, created_at, updated_at)
            VALUES (?, ?, 1, 'WoW', 'WoW1', 0, 0, ?, '2026-01-01', '2026-01-01')`,
            [game, account, game === '1011' ? 2 : 1],
        );
    }
    return { name, root, models, statements, connect, connections, sql };
}

// A fresh state for one test: no cases, reports, journal or sessions; the clock at START.
async function fixture(t) {
    const f = await database();
    // Connections a test opens end with it, so a failed test leaves no transaction behind.
    const mark = f.connections.length;
    t.after(() => Promise.allSettled(f.connections.splice(mark).map((c) => c.end())));
    for (const table of [
        'support_case_events',
        'support_cases',
        'social_reports',
        'realm_rpc_outcomes',
        'game_account_sessions',
    ]) {
        await f.sql.query(`DELETE FROM ${table}`);
    }
    for (const game of Object.keys(PLAYERS)) {
        await f.sql.query(
            `INSERT INTO game_account_sessions
                (game_account_id, generation, session_id, realm_uid, pod_uid, instance_id)
            VALUES (?, 1, ?, ?, ?, ?)`,
            [game, SESSION, REALM, POD, INSTANCE],
        );
    }
    const clock = { now: START };
    const service = new RealmService({
        models: f.models,
        store: null,
        realmDirectory: null,
        clock: () => clock.now,
    });
    // Authorization (lease, proof, bans, realm) is realm-authority.test.js's; this resolves the
    // calling game account's Battle.net account as authorizeSession does, on the transaction.
    service.authorize = async (request, transaction) => {
        const [row] = await f.models.sequelize.query(
            'SELECT CAST(account_id AS CHAR) AS account_id FROM game_accounts WHERE id = ?',
            { replacements: [request.game_account_id], transaction, type: QueryTypes.SELECT },
        );
        return { account_id: row.account_id, game_account_id: request.game_account_id };
    };
    const request = (operation, args, { game = '1001', id = randomUUID() } = {}) => ({
        version: 1,
        request_id: id,
        operation,
        deadline: new Date(clock.now + 60000).toISOString(),
        realm: { namespace: 'test', realm_uid: REALM, pod_uid: POD, instance_id: INSTANCE },
        game_account_id: game,
        session_id: SESSION,
        generation: '1',
        arguments: args,
    });
    const call = async (operation, args, options) => {
        const response = await service.execute(request(operation, args, options));
        assert.equal(response.status, 'success');
        return response.result;
    };
    const cases = async () =>
        (
            await f.sql.query(
                `SELECT CAST(id AS CHAR) AS id, category, state, outcome,
                    CAST(account_id AS CHAR) AS account_id,
                    CAST(game_account_id AS CHAR) AS game_account_id, realm_uid,
                    CAST(character_id AS CHAR) AS character_id, character_name, channel, contact,
                    summary, escalation, assigned_to, opened_at, updated_at, closed_at, open_slot
                FROM support_cases ORDER BY support_cases.id`,
            )
        )[0];
    const events = async (caseId) =>
        (
            await f.sql.query(
                `SELECT CAST(id AS CHAR) AS id, CAST(case_id AS CHAR) AS case_id, kind, author,
                    CAST(account_id AS CHAR) AS account_id, staff_member_id, request_id, body,
                    attachment, details, delivered_at, created_at
                FROM support_case_events ${caseId ? 'WHERE case_id = ?' : ''} ORDER BY support_case_events.id`,
                caseId ? [caseId] : [],
            )
        )[0].map((row) => ({
            ...row,
            details: typeof row.details === 'string' ? JSON.parse(row.details) : row.details,
            attachment: row.attachment === null ? null : JSON.parse(row.attachment),
        }));
    return { ...f, clock, service, request, call, cases, events };
}

function submission(overrides = {}) {
    return {
        kind: 'help',
        character: { id: '9001', name: 'Thrall' },
        text: 'I am stuck in a wall\nnear the inn',
        location: { map: 1, x: 1.5, y: -2.25, z: 30 },
        report: null,
        chat_log: [],
        ...overrides,
    };
}
function report(target = '1002', overrides = {}) {
    return submission({
        kind: 'report',
        character: { id: '9003', name: 'Jaina' },
        text: '',
        report: {
            reason: 'spam',
            target: { character_id: '7', character_name: 'Spammer', game_account_id: target },
        },
        ...overrides,
    });
}

// admin's side, as skymist_admin/cases.py writes it (origin/spec-4-support).
async function staffReply(f, caseId, body, at) {
    const c = await f.connect();
    await c.query('BEGIN');
    await c.query('SELECT id FROM support_cases WHERE id = ? FOR UPDATE', [caseId]);
    await c.query("UPDATE support_cases SET state = 'answered', updated_at = ? WHERE id = ?", [
        at,
        caseId,
    ]);
    const [inserted] = await c.query(
        `INSERT INTO support_case_events (case_id, kind, author, account_id, staff_member_id,
            request_id, body, created_at) VALUES (?, ?, 'staff', NULL, 1, ?, ?, ?)`,
        [caseId, 'reply', randomUUID(), body, at],
    );
    await c.query('COMMIT');
    await c.end();
    return String(inserted.insertId);
}
async function staffNote(f, caseId, body, at) {
    const c = await f.connect();
    await c.query('BEGIN');
    await c.query('SELECT id FROM support_cases WHERE id = ? FOR UPDATE', [caseId]);
    await c.query('UPDATE support_cases SET updated_at = ? WHERE id = ?', [at, caseId]);
    const [inserted] = await c.query(
        `INSERT INTO support_case_events (case_id, kind, author, staff_member_id, request_id,
            body, created_at) VALUES (?, 'note', 'staff', 1, ?, ?, ?)`,
        [caseId, randomUUID(), body, at],
    );
    await c.query('COMMIT');
    await c.end();
    return String(inserted.insertId);
}
async function staffClose(f, caseId, at) {
    const c = await f.connect();
    await c.query('BEGIN');
    await c.query('SELECT id FROM support_cases WHERE id = ? FOR UPDATE', [caseId]);
    await c.query(
        `UPDATE support_cases SET state = 'closed', outcome = 'no-action', closed_at = ?,
            updated_at = ? WHERE id = ?`,
        [at, at, caseId],
    );
    await c.query('COMMIT');
    await c.end();
}
// Until `count` statements of this database have waited 200 ms on a locking read: the test
// holds the lock they need. (MariaDB 11.4 does not list these waiters in innodb_trx.)
async function waiting(f, count) {
    for (let i = 0; i < 200; i++) {
        const [[row]] = await f.sql.query(
            `SELECT COUNT(*) AS n FROM information_schema.processlist
            WHERE db = ? AND id <> CONNECTION_ID() AND info LIKE '%FOR UPDATE%' AND time_ms >= 200`,
            [f.name],
        );
        if (Number(row.n) >= count) {
            return;
        }
        await sleep(25);
    }
    assert.fail(`${count} lock waits expected`);
}
async function holdAccount(f, account) {
    const holder = await f.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM accounts WHERE id = ? FOR UPDATE', [account]);
    return holder;
}
const refused = (promise, code) => assert.rejects(promise, { code, retryable: false });

test('a help submission opens a case and later ones join it', mariadb, async (t) => {
    const f = await fixture(t);
    const chat = [
        { at: 1765620000, text: 'hello' },
        { at: null, text: 'Ünïcode ✓' },
    ];
    const first = f.request('support.submit', submission({ chat_log: chat }));
    const opened = await f.service.execute(first);
    assert.match(opened.result.case_id, /^[1-9][0-9]*$/);
    const caseId = opened.result.case_id;
    assert.deepEqual(await f.cases(), [
        {
            id: caseId,
            category: 'help',
            state: 'open',
            outcome: null,
            account_id: '101',
            game_account_id: '1001',
            realm_uid: REALM,
            character_id: '9001',
            character_name: 'Thrall',
            channel: 'game',
            contact: null,
            summary: 'I am stuck in a wall',
            escalation: 1,
            assigned_to: null,
            opened_at: '2026-12-13 10:00:00.000',
            updated_at: '2026-12-13 10:00:00.000',
            closed_at: null,
            open_slot: 'help:101',
        },
    ]);
    const [change, sent] = await f.events(caseId);
    assert.deepEqual(
        { ...change, id: undefined },
        {
            id: undefined,
            case_id: caseId,
            kind: 'change',
            author: 'player',
            account_id: '101',
            staff_member_id: null,
            request_id: first.request_id,
            body: null,
            attachment: null,
            details: { change: 'opened', kind: 'help', source: 'realm', realm_uid: REALM },
            delivered_at: null,
            created_at: '2026-12-13 10:00:00.000',
        },
    );
    assert.deepEqual(
        { ...sent, id: undefined },
        {
            id: undefined,
            case_id: caseId,
            kind: 'submission',
            author: 'player',
            account_id: '101',
            staff_member_id: null,
            request_id: first.request_id,
            body: 'I am stuck in a wall\nnear the inn',
            attachment: chat,
            details: {
                kind: 'help',
                source: 'realm',
                realm_uid: REALM,
                character: { id: '9001', name: 'Thrall' },
                location: { map: 1, x: 1.5, y: -2.25, z: 30 },
                report: null,
            },
            delivered_at: null,
            created_at: '2026-12-13 10:00:00.000',
        },
    );

    // Another game account of the same Battle.net account, another character: the same case.
    f.clock.now += 60000;
    const joined = await f.call(
        'support.submit',
        submission({ character: { id: '9002', name: 'Garrosh' }, text: 'still stuck', location: null }),
        { game: '1011' },
    );
    assert.deepEqual(joined, { case_id: caseId });
    const [row] = await f.cases();
    assert.equal(row.state, 'open');
    assert.equal(row.updated_at, '2026-12-13 10:01:00.000');
    assert.equal(row.summary, 'I am stuck in a wall');
    assert.equal(row.character_name, 'Thrall');
    const all = await f.events(caseId);
    assert.deepEqual(
        all.map((event) => [event.kind, event.body, event.attachment]),
        [
            ['change', null, null],
            ['submission', 'I am stuck in a wall\nnear the inn', chat],
            ['submission', 'still stuck', null],
        ],
    );
    assert.deepEqual(all[2].details.character, { id: '9002', name: 'Garrosh' });
    assert.equal(all[2].details.location, null);

    // A player's submission to an answered case sets it to open (bgs#29).
    await staffReply(f, caseId, 'Try /unstuck', stamp(f.clock.now + 1000));
    f.clock.now += 120000;
    assert.deepEqual(await f.call('support.submit', submission({ text: 'did not work' })), {
        case_id: caseId,
    });
    const [reopened] = await f.cases();
    assert.equal(reopened.state, 'open');
    assert.equal(reopened.updated_at, '2026-12-13 10:03:00.000');
    assert.equal((await f.events(caseId)).length, 5);
});

test('bugs and suggestions each open a case of their own and answer no case', mariadb, async (t) => {
    const f = await fixture(t);
    for (const kind of ['bug', 'suggestion', 'bug']) {
        assert.deepEqual(await f.call('support.submit', submission({ kind, text: kind })), {
            case_id: null,
        });
    }
    const rows = await f.cases();
    assert.deepEqual(
        rows.map((row) => [row.category, row.state, row.account_id, row.channel, row.open_slot]),
        [
            ['bug', 'open', '101', 'game', null],
            ['suggestion', 'open', '101', 'game', null],
            ['bug', 'open', '101', 'game', null],
        ],
    );
    for (const row of rows) {
        assert.deepEqual(
            (await f.events(row.id)).map((event) => [event.kind, event.details.change ?? event.details.kind]),
            [
                ['change', 'opened'],
                ['submission', row.category],
            ],
        );
    }
});

test('a report joins the reported account\'s report case and tells the reporter nothing', mariadb, async (t) => {
    const f = await fixture(t);
    await refused(f.call('support.submit', report('9999')), 'TARGET_UNKNOWN');
    // Another game account of the reporter's own Battle.net account is the reporter's account.
    await refused(f.call('support.submit', report('1011')), 'INVALID_SUBMISSION');
    await refused(f.call('support.submit', report('1001')), 'INVALID_SUBMISSION');
    assert.deepEqual(await f.cases(), []);

    const first = await f.service.execute(
        f.request('support.submit', report('1002', { text: 'gold spam' })),
    );
    f.clock.now += 1000;
    const second = await f.service.execute(
        f.request(
            'support.submit',
            report('1002', {
                character: { id: '9004', name: 'Sylvanas' },
                report: {
                    reason: 'harassment',
                    target: { character_id: '8', character_name: 'Alt', game_account_id: '1002' },
                },
                chat_log: [{ at: 5, text: 'rude words' }],
            }),
            { game: '1003' },
        ),
    );
    // Opening and joining answer alike, with no case ID.
    assert.deepEqual(first.result, { case_id: null });
    assert.deepEqual(second.result, first.result);
    const [row] = await f.cases();
    assert.deepEqual(
        {
            category: row.category,
            state: row.state,
            account_id: row.account_id,
            game_account_id: row.game_account_id,
            character_id: row.character_id,
            character_name: row.character_name,
            channel: row.channel,
            summary: row.summary,
            open_slot: row.open_slot,
            updated_at: row.updated_at,
        },
        {
            category: 'report',
            state: 'open',
            account_id: '102',
            game_account_id: '1002',
            character_id: '7',
            character_name: 'Spammer',
            channel: 'game',
            summary: 'gold spam',
            open_slot: 'report:102',
            updated_at: '2026-12-13 10:00:01.000',
        },
    );
    const timeline = await f.events(row.id);
    assert.deepEqual(
        timeline.map((event) => [event.kind, event.author, event.account_id]),
        [
            ['change', 'player', '101'],
            ['submission', 'player', '101'],
            ['submission', 'player', '103'],
        ],
    );
    assert.deepEqual(timeline[2].details, {
        kind: 'report',
        source: 'realm',
        realm_uid: REALM,
        character: { id: '9004', name: 'Sylvanas' },
        location: { map: 1, x: 1.5, y: -2.25, z: 30 },
        report: {
            reason: 'harassment',
            target: { character_id: '8', character_name: 'Alt', game_account_id: '1002' },
        },
    });
    assert.equal(timeline[1].body, 'gold spam');
    assert.equal(timeline[2].body, '');
    assert.deepEqual(timeline[2].attachment, [{ at: 5, text: 'rude words' }]);
    // Neither reporter has a case of their own to see.
    for (const game of ['1001', '1003']) {
        assert.deepEqual((await f.call('support.status', {}, { game })).case, null);
    }
    // After staff close it, the next report opens a new case.
    await staffClose(f, row.id, stamp(f.clock.now + 1000));
    f.clock.now += 2000;
    assert.deepEqual(await f.call('support.submit', report('1002')), { case_id: null });
    const reopened = await f.cases();
    assert.equal(reopened.length, 2);
    // Without text, the summary names the reason and the reported character.
    assert.equal(reopened[1].summary, 'spam: Spammer');
});

test('help submissions are limited to 10 in a rolling hour, joins included', mariadb, async (t) => {
    const f = await fixture(t);
    for (let i = 0; i < 10; i++) {
        await f.call('support.submit', submission({ text: 'help ' + i }));
        f.clock.now += 1000;
    }
    // Both game accounts of one Battle.net account count together.
    await refused(
        f.call('support.submit', submission(), { game: '1011' }),
        'SUPPORT_LIMIT',
    );
    // The first submission was at START: exactly an hour later it still counts.
    f.clock.now = START + HOUR;
    await refused(f.call('support.submit', submission()), 'SUPPORT_LIMIT');
    f.clock.now = START + HOUR + 1;
    await f.call('support.submit', submission());
    await refused(f.call('support.submit', submission()), 'SUPPORT_LIMIT');
    // Another account is not limited by it; bugs are counted apart from help.
    await f.call('support.submit', submission(), { game: '1003' });
    await f.call('support.submit', submission({ kind: 'bug' }));
    assert.equal(
        (await f.events()).filter((event) => event.kind === 'submission').length,
        13,
    );
});

test('bugs and suggestions are limited to 10 together in a rolling 24 hours', mariadb, async (t) => {
    const f = await fixture(t);
    for (let i = 0; i < 10; i++) {
        await f.call('support.submit', submission({ kind: i % 2 ? 'bug' : 'suggestion' }));
        f.clock.now += HOUR;
    }
    await refused(f.call('support.submit', submission({ kind: 'bug' })), 'SUPPORT_LIMIT');
    await refused(f.call('support.submit', submission({ kind: 'suggestion' })), 'SUPPORT_LIMIT');
    // Help is not counted with them.
    await f.call('support.submit', submission());
    f.clock.now = START + DAY;
    await refused(f.call('support.submit', submission({ kind: 'bug' })), 'SUPPORT_LIMIT');
    f.clock.now = START + DAY + 1;
    await f.call('support.submit', submission({ kind: 'bug' }));
    await refused(f.call('support.submit', submission({ kind: 'bug' })), 'SUPPORT_LIMIT');
});

test('reports are limited to 20 in a rolling 24 hours, counted with the Battle.net client\'s', mariadb, async (t) => {
    const f = await fixture(t);
    // 15 reports from the Battle.net client (social/graph.js report() writes social_reports).
    for (let i = 0; i < 15; i++) {
        await f.sql.query(
            `INSERT INTO social_reports (reporter_id, target_id, reason, details, created_at)
            VALUES (101, 104, 'spam', '', ?)`,
            [stamp(START + i * 1000)],
        );
    }
    f.clock.now = START + 60000;
    for (let i = 0; i < 5; i++) {
        await f.call('support.submit', report(i % 2 ? '1002' : '1003'));
    }
    await refused(f.call('support.submit', report('1004')), 'SUPPORT_LIMIT');
    // Reports about the reporter are not the reporter's.
    await f.call('support.submit', report('1001'), { game: '1003' });
    // The oldest Battle.net report (START) still counts exactly a day later, not 1 ms after.
    f.clock.now = START + DAY;
    await refused(f.call('support.submit', report('1004')), 'SUPPORT_LIMIT');
    f.clock.now = START + DAY + 1;
    await f.call('support.submit', report('1004'));
    await refused(f.call('support.submit', report('1004')), 'SUPPORT_LIMIT');
    // A bug is not a report.
    await f.call('support.submit', submission({ kind: 'bug' }));
});

test('the status shows the account\'s help case, its latest submission and staff reply, never a note', mariadb, async (t) => {
    const f = await fixture(t);
    assert.deepEqual(await f.call('support.status', {}), { case: null, oldest_open_at: null });
    // Other accounts' cases fill the queue: the oldest open help case is 103's.
    await f.call('support.submit', submission({ text: 'from 103' }), { game: '1003' });
    f.clock.now += 1000;
    await f.call('support.submit', report('1004', { text: 'a report is not help' }));
    await f.call('support.submit', submission({ kind: 'bug', text: 'a bug is not help' }));
    assert.deepEqual(await f.call('support.status', {}), {
        case: null,
        oldest_open_at: '2026-12-13T10:00:00.000Z',
    });

    f.clock.now += 1000;
    // The latest submission by event ID, not by its text: 'second' gets the first ID of a new
    // power of ten, which sorts before 'first' as text.
    const [[{ last }]] = await f.sql.query('SELECT MAX(id) AS last FROM support_case_events');
    const power = 10 ** (String(last).length + 1);
    await f.sql.query(`ALTER TABLE support_case_events AUTO_INCREMENT = ${power - 2}`);
    const { case_id: caseId } = await f.call('support.submit', submission({ text: 'first' }));
    f.clock.now += 1000;
    await f.call('support.submit', submission({ text: 'second' }), { game: '1011' });
    assert.equal(
        (await f.events(caseId)).map((event) => event.id).join(),
        [power - 2, power - 1, power].join(),
    );
    assert.deepEqual(await f.call('support.status', {}), {
        case: {
            case_id: caseId,
            state: 'open',
            text: 'second',
            opened_at: '2026-12-13T10:00:02.000Z',
            updated_at: '2026-12-13T10:00:03.000Z',
            assigned: false,
            escalation: 1,
            reply: null,
        },
        oldest_open_at: '2026-12-13T10:00:00.000Z',
    });

    const replyId = await staffReply(f, caseId, 'Try /unstuck', '2026-12-13 10:00:04.000');
    // A note after the reply is staff-only: neither the text nor the reply changes.
    await staffNote(f, caseId, 'player seems confused', '2026-12-13 10:00:05.000');
    await f.sql.query('UPDATE support_cases SET assigned_to = 1, escalation = 2 WHERE id = ?', [
        caseId,
    ]);
    // An answered case is not in the queue: the oldest open help case is still 103's.
    assert.deepEqual(await f.call('support.status', {}), {
        case: {
            case_id: caseId,
            state: 'answered',
            text: 'second',
            opened_at: '2026-12-13T10:00:02.000Z',
            updated_at: '2026-12-13T10:00:05.000Z',
            assigned: true,
            escalation: 2,
            reply: {
                event_id: replyId,
                text: 'Try /unstuck',
                created_at: '2026-12-13T10:00:04.000Z',
                delivered: false,
            },
        },
        oldest_open_at: '2026-12-13T10:00:00.000Z',
    });
    // 103 sees only its own case.
    const other = await f.call('support.status', {}, { game: '1003' });
    assert.equal(other.case.text, 'from 103');
    assert.notEqual(other.case.case_id, caseId);
    // A closed case is not shown.
    await f.call('support.withdraw', {});
    assert.deepEqual((await f.call('support.status', {})).case, null);
});

test('withdraw closes the help case that is not closed, and frees the slot', mariadb, async (t) => {
    const f = await fixture(t);
    await refused(f.call('support.withdraw', {}), 'NO_OPEN_CASE');
    // A report about the account is not its help case.
    await f.call('support.submit', report('1001'), { game: '1003' });
    await refused(f.call('support.withdraw', {}), 'NO_OPEN_CASE');
    const { case_id: caseId } = await f.call('support.submit', submission());
    await staffReply(f, caseId, 'reply', stamp(START + 500));
    f.clock.now += 1000;
    const withdraw = f.request('support.withdraw', {});
    assert.deepEqual((await f.service.execute(withdraw)).result, { case_id: caseId });
    const row = (await f.cases()).find((value) => value.id === caseId);
    assert.deepEqual(
        [row.state, row.outcome, row.closed_at, row.updated_at, row.open_slot],
        ['closed', 'withdrawn', '2026-12-13 10:00:01.000', '2026-12-13 10:00:01.000', null],
    );
    const last = (await f.events(caseId)).at(-1);
    assert.deepEqual(
        [last.kind, last.author, last.account_id, last.request_id, last.body, last.details],
        [
            'change',
            'player',
            '101',
            withdraw.request_id,
            null,
            { change: 'withdrawn', previous_state: 'answered', source: 'realm', realm_uid: REALM },
        ],
    );
    await refused(f.call('support.withdraw', {}), 'NO_OPEN_CASE');
    const next = await f.call('support.submit', submission());
    assert.notEqual(next.case_id, caseId);
});

test('resolve closes an answered help case, and needs a reply', mariadb, async (t) => {
    const f = await fixture(t);
    await refused(f.call('support.resolve', {}), 'NO_OPEN_CASE');
    const { case_id: caseId } = await f.call('support.submit', submission());
    await refused(f.call('support.resolve', {}), 'NO_REPLY');
    await staffReply(f, caseId, 'done', stamp(START + 500));
    f.clock.now += 1000;
    assert.deepEqual(await f.call('support.resolve', {}), { case_id: caseId });
    const [row] = await f.cases();
    assert.deepEqual(
        [row.state, row.outcome, row.closed_at, row.updated_at],
        ['closed', 'resolved', '2026-12-13 10:00:01.000', '2026-12-13 10:00:01.000'],
    );
    assert.deepEqual((await f.events(caseId)).at(-1).details, {
        change: 'resolved',
        source: 'realm',
        realm_uid: REALM,
    });
    await refused(f.call('support.resolve', {}), 'NO_OPEN_CASE');
});

test('a survey joins the most recently closed help case within 24 hours of its close, once', mariadb, async (t) => {
    const f = await fixture(t);
    const answers = {
        main: 3,
        items: [
            { id: 10, rank: 4, comment: 'quick' },
            { id: 11, rank: 2, comment: '' },
        ],
        comment: 'thanks',
    };
    assert.deepEqual(await f.call('support.survey', { answers }), { recorded: false });
    const { case_id: older } = await f.call('support.submit', submission());
    await f.call('support.withdraw', {});
    f.clock.now += 1000;
    const { case_id: caseId } = await f.call('support.submit', submission());
    await staffReply(f, caseId, 'reply', stamp(f.clock.now + 500));
    f.clock.now += 1000;
    await f.call('support.resolve', {});
    const closed = f.clock.now;
    // Another account's survey does not reach this case.
    assert.deepEqual(await f.call('support.survey', { answers }, { game: '1003' }), {
        recorded: false,
    });
    f.clock.now = closed + DAY;
    const survey = f.request('support.survey', { answers });
    assert.deepEqual((await f.service.execute(survey)).result, { recorded: true });
    const event = (await f.events(caseId)).at(-1);
    assert.deepEqual(
        [event.kind, event.author, event.account_id, event.request_id, event.body, event.attachment],
        ['survey', 'player', '101', survey.request_id, 'thanks', [{ id: 10, comment: 'quick' }]],
    );
    assert.deepEqual(event.details, {
        main: 3,
        items: [
            { id: 10, rank: 4 },
            { id: 11, rank: 2 },
        ],
        source: 'realm',
        realm_uid: REALM,
    });
    assert.equal((await f.cases()).find((row) => row.id === caseId).updated_at, stamp(closed + DAY));
    // One survey per close.
    assert.deepEqual(await f.call('support.survey', { answers }), { recorded: false });
    assert.equal((await f.events(older)).filter((e) => e.kind === 'survey').length, 0);

    // Past 24 hours after the close, nothing is recorded.
    const g = await fixture(t);
    await g.call('support.submit', submission());
    await g.call('support.withdraw', {});
    g.clock.now = START + DAY + 1;
    assert.deepEqual(
        await g.call('support.survey', { answers: { main: 1, items: [], comment: '' } }),
        { recorded: false },
    );
    assert.equal((await g.events()).filter((e) => e.kind === 'survey').length, 0);
});

test('a survey records nothing on a case whose content retention deleted', mariadb, async (t) => {
    const f = await fixture(t);
    const { case_id: caseId } = await f.call('support.submit', submission());
    await f.call('support.withdraw', {});
    // Retention as bgs#32 writes it: body and attachment NULL, content_deleted_at stamped.
    await f.sql.query(
        'UPDATE support_case_events SET body = NULL, attachment = NULL WHERE case_id = ?',
        [caseId],
    );
    await f.sql.query('UPDATE support_cases SET content_deleted_at = ? WHERE id = ?', [
        stamp(START + 500),
        caseId,
    ]);
    const before = [await f.cases(), await f.events()];
    f.clock.now += 1000;
    const answers = { main: 1, items: [{ id: 2, rank: 3, comment: 'late' }], comment: 'thanks' };
    assert.deepEqual(await f.call('support.survey', { answers }), { recorded: false });
    assert.deepEqual([await f.cases(), await f.events()], before);
});

test('delivered stamps a reply of the calling account\'s own case, once', mariadb, async (t) => {
    const f = await fixture(t);
    const { case_id: caseId } = await f.call('support.submit', submission());
    const replyId = await staffReply(f, caseId, 'reply', stamp(START + 500));
    const noteId = await staffNote(f, caseId, 'note', stamp(START + 600));
    const delivered = async () =>
        Object.fromEntries(
            (await f.events(caseId)).map((event) => [event.id, event.delivered_at]),
        );
    const before = await delivered();
    // Another account, a note, a submission and an unknown event: the same answer, no change.
    f.clock.now += 1000;
    assert.deepEqual(await f.call('support.delivered', { event_id: replyId }, { game: '1003' }), {});
    for (const id of [noteId, (await f.events(caseId))[1].id, '999999']) {
        assert.deepEqual(await f.call('support.delivered', { event_id: id }), {});
    }
    assert.deepEqual(await delivered(), before);
    assert.deepEqual(await f.call('support.delivered', { event_id: replyId }), {});
    assert.equal((await delivered())[replyId], '2026-12-13 10:00:01.000');
    assert.equal((await f.call('support.status', {})).case.reply.delivered, true);
    // Again: nothing changes.
    f.clock.now += 1000;
    assert.deepEqual(
        await f.call('support.delivered', { event_id: replyId }, { game: '1011' }),
        {},
    );
    assert.equal((await delivered())[replyId], '2026-12-13 10:00:01.000');
    // A delivery is not a change of the case: updated_at stays the note's.
    const [row] = await f.cases();
    assert.equal(row.updated_at, '2026-12-13 10:00:00.600');
});

test('a repeated request ID returns the first answer and writes nothing; a changed one is refused', mariadb, async (t) => {
    const f = await fixture(t);
    const first = f.request('support.submit', submission());
    const answer = await f.service.execute(first);
    const snapshot = [await f.cases(), await f.events()];
    f.clock.now += 1000;
    assert.deepEqual(await f.service.execute({ ...first, deadline: f.request('x', {}).deadline }), answer);
    assert.deepEqual([await f.cases(), await f.events()], snapshot);
    await assert.rejects(
        f.service.execute({ ...first, arguments: submission({ text: 'changed' }) }),
        { code: 'IDEMPOTENCY_CONFLICT' },
    );
    // Each operation, and status keeps its first answer, text included.
    const status = f.request('support.status', {});
    const shown = await f.service.execute(status);
    await staffReply(f, answer.result.case_id, 'later reply', stamp(f.clock.now));
    assert.deepEqual(await f.service.execute(status), shown);
    for (const [operation, args] of [
        ['support.resolve', {}],
        ['support.survey', { answers: { main: 1, items: [], comment: '' } }],
        ['support.delivered', { event_id: (await f.events()).at(-1).id }],
    ]) {
        const repeated = f.request(operation, args);
        const once = await f.service.execute(repeated);
        const written = [await f.cases(), await f.events()];
        f.clock.now += 1000;
        assert.deepEqual(await f.service.execute(repeated), once);
        assert.deepEqual([await f.cases(), await f.events()], written);
    }
    // A refusal is not journaled: a retry runs again.
    const limited = f.request('support.withdraw', {});
    await refused(f.service.execute(limited), 'NO_OPEN_CASE');
    await f.call('support.submit', submission());
    assert.equal((await f.service.execute(limited)).status, 'success');
});

test('no text reaches the journal or the SQL trace', mariadb, async (t) => {
    const f = await fixture(t);
    const marker = 'Secret-' + randomBytes(8).toString('hex');
    f.statements.length = 0;
    const { case_id: caseId } = await f.call(
        'support.submit',
        submission({
            text: marker + ' text',
            character: { id: '9001', name: marker.slice(0, 20) },
            chat_log: [{ at: 1, text: marker + ' chat' }],
        }),
    );
    await f.call('support.submit', report('1002', { text: marker + ' report' }));
    await staffReply(f, caseId, marker + ' reply', stamp(START + 500));
    const status = await f.call('support.status', {});
    assert.equal(status.case.text, marker + ' text');
    assert.equal(status.case.reply.text, marker + ' reply');
    await f.call('support.resolve', {});
    await f.call('support.survey', {
        answers: { main: 1, items: [{ id: 1, rank: 1, comment: marker + ' item' }], comment: marker },
    });
    assert.ok(f.statements.length > 20);
    assert.deepEqual(
        f.statements.filter((sql) => sql.includes(marker.slice(0, 20))),
        [],
    );
    const [journal] = await f.sql.query(
        'SELECT CAST(response AS CHAR) AS response FROM realm_rpc_outcomes',
    );
    assert.equal(journal.length, 5);
    for (const row of journal) {
        assert.doesNotMatch(row.response, new RegExp(marker.slice(0, 20)));
    }
    // The status journals the IDs of the events it shows.
    const stored = journal.map((row) => JSON.parse(row.response).result).find((value) => value.case);
    assert.equal(stored.case.text, undefined);
    assert.match(stored.case.text_event_id, /^[0-9]+$/);
    assert.equal(stored.case.reply.text, undefined);
});

test('account rows are locked before case rows; other operations keep their transaction', mariadb, async (t) => {
    const f = await fixture(t);
    const trace = async (work) => {
        f.statements.length = 0;
        await work();
        return f.statements.slice();
    };
    const order = (statements) => {
        const account = statements.findIndex((sql) => /FROM accounts WHERE id = \? FOR UPDATE/.test(sql));
        const lock = statements.findIndex((sql) => /support_cases[\s\S]*FOR UPDATE/.test(sql));
        return { account, lock };
    };
    const opened = await trace(() => f.call('support.submit', submission()));
    assert.match(opened[0], /SET TRANSACTION ISOLATION LEVEL READ COMMITTED/);
    let { account, lock } = order(opened);
    assert.ok(account >= 0 && lock > account, 'account before case on submit');
    await staffReply(f, (await f.cases())[0].id, 'r', stamp(START));
    for (const work of [
        () => f.call('support.submit', submission()),
        () => f.call('support.submit', report('1002')),
        () => f.call('support.withdraw', {}),
    ]) {
        ({ account, lock } = order(await trace(work)));
        assert.ok(account >= 0 && lock > account, 'account before case');
    }
    // The text of these statements is bound, not inlined.
    assert.ok(opened.every((sql) => !sql.includes('I am stuck')));
    // account.policy: no isolation level and nothing of support.
    const policy = await trace(() => f.call('account.policy', { address: '127.0.0.1' }));
    assert.equal(policy.filter((sql) => /ISOLATION|support_|social_reports|\baccounts\b/.test(sql)).length, 0);
    const shapes = [
        /START TRANSACTION/,
        /INSERT INTO `realm_rpc_outcomes`/,
        /FROM `realm_rpc_outcomes`.* FOR UPDATE/,
        /INSERT INTO `game_account_sessions`/,
        /FROM `game_account_sessions`.* FOR UPDATE/,
        /FROM game_accounts WHERE id = '1001'/, // this test's authorize()
        /UPDATE `realm_rpc_outcomes`/,
        /COMMIT/,
    ];
    assert.equal(policy.length, shapes.length);
    shapes.forEach((shape, i) => assert.match(policy[i], shape));
});

// Runs `interleave` once, right after (or before) the first statement of `operation` that reads
// the account's help case by its open slot: where the reads of support.status used to split.
function interleaveStatus(f, interleave, { before = false } = {}) {
    const sequelize = f.models.sequelize;
    const query = sequelize.query;
    let armed = true;
    sequelize.query = async function (sql, options) {
        const hit =
            armed &&
            typeof sql === 'string' &&
            /FROM support_cases[\s\S]*open_slot = \$slot/.test(sql) &&
            !sql.includes('FOR UPDATE');
        if (hit) {
            armed = false;
        }
        if (hit && before) {
            await interleave();
        }
        const result = await query.call(this, sql, options);
        if (hit && !before) {
            await interleave();
        }
        return result;
    };
    return () => {
        sequelize.query = query;
    };
}

test('the status reads its case from one snapshot while another game account submits', mariadb, async (t) => {
    for (const before of [false, true]) {
        const f = await fixture(t);
        const { case_id: caseId } = await f.call('support.submit', submission({ text: 'first' }));
        const replyId = await staffReply(f, caseId, 'Try /unstuck', stamp(START + 500));
        f.clock.now += 1000;
        // The same Battle.net account submits from its other game account, which reopens the
        // case, while the status of the first game account is being read.
        const restore = interleaveStatus(
            f,
            () => f.call('support.submit', submission({ text: 'second' }), { game: '1011' }),
            { before },
        );
        const status = f.request('support.status', {});
        let response;
        try {
            response = await f.service.execute(status);
        } finally {
            restore();
        }
        const shown = response.result.case;
        assert.equal((await f.cases())[0].state, 'open');
        if (before) {
            assert.deepEqual([shown.state, shown.text, shown.reply], ['open', 'second', null]);
        } else {
            // The snapshot before the submission: answered, its reply and the earlier text.
            assert.deepEqual(
                [shown.state, shown.text, shown.reply?.event_id, shown.reply?.text],
                ['answered', 'first', replyId, 'Try /unstuck'],
            );
        }
        // The journal keeps the same answer.
        assert.deepEqual(await f.service.execute(status), response);
    }
});

test('two help submissions of one account racing for the slot: one case, two submissions', mariadb, async (t) => {
    const f = await fixture(t);
    const holder = await holdAccount(f, '101');
    const racing = [
        f.call('support.submit', submission({ text: 'one' })),
        f.call('support.submit', submission({ text: 'two' }), { game: '1011' }),
    ];
    await waiting(f, 2);
    await holder.query('COMMIT');
    const answers = await Promise.all(racing);
    assert.equal(answers[0].case_id, answers[1].case_id);
    const rows = await f.cases();
    assert.equal(rows.length, 1);
    assert.deepEqual(
        (await f.events(rows[0].id)).map((event) => event.kind).sort(),
        ['change', 'submission', 'submission'],
    );
});

test('two reports about one account from different reporters racing: one case, two submissions', mariadb, async (t) => {
    const f = await fixture(t);
    const holder = await holdAccount(f, '102');
    const racing = [
        f.call('support.submit', report('1002')),
        f.call('support.submit', report('1002'), { game: '1003' }),
    ];
    await waiting(f, 2);
    await holder.query('COMMIT');
    assert.deepEqual(await Promise.all(racing), [{ case_id: null }, { case_id: null }]);
    const rows = await f.cases();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].account_id, '102');
    assert.deepEqual(
        (await f.events(rows[0].id))
            .filter((event) => event.kind === 'submission')
            .map((event) => event.account_id)
            .sort(),
        ['101', '103'],
    );
});

test('a submission racing a staff reopen joins the reopened case', mariadb, async (t) => {
    const f = await fixture(t);
    const { case_id: caseId } = await f.call('support.submit', submission());
    await f.call('support.withdraw', {});
    // admin's case.reopen: the account row, then the case row, then the update taking the slot.
    const admin = await f.connect();
    await admin.query('BEGIN');
    const [[found]] = await admin.query('SELECT account_id FROM support_cases WHERE id = ?', [caseId]);
    await admin.query('SELECT id FROM accounts WHERE id = ? FOR UPDATE', [found.account_id]);
    await admin.query('SELECT id FROM support_cases WHERE id = ? FOR UPDATE', [caseId]);
    f.clock.now += 1000;
    let settled = false;
    const racing = f
        .call('support.submit', submission({ text: 'again' }))
        .finally(() => (settled = true));
    await waiting(f, 1);
    await admin.query(
        `UPDATE support_cases SET state = 'open', outcome = NULL, closed_at = NULL,
            updated_at = ? WHERE id = ?`,
        [stamp(f.clock.now), caseId],
    );
    assert.equal(settled, false);
    await admin.query('COMMIT');
    assert.deepEqual(await racing, { case_id: caseId });
    assert.equal((await f.cases()).length, 1);
    assert.equal((await f.events(caseId)).at(-1).body, 'again');

    // The other order: the submission opened a case first, so the reopen finds the slot taken.
    await f.call('support.withdraw', {});
    const { case_id: newer } = await f.call('support.submit', submission());
    assert.notEqual(newer, caseId);
    const late = await f.connect();
    await late.query('BEGIN');
    await late.query('SELECT id FROM accounts WHERE id = 101 FOR UPDATE');
    await late.query('SELECT id FROM support_cases WHERE id = ? FOR UPDATE', [caseId]);
    await assert.rejects(
        late.query("UPDATE support_cases SET state = 'open', outcome = NULL, closed_at = NULL WHERE id = ?", [caseId]),
        { errno: 1062 },
    );
    await late.query('ROLLBACK');
});

test('a deadlock is answered retryable and a retry under the same request ID succeeds', mariadb, async (t) => {
    const f = await fixture(t);
    const { case_id: caseId } = await f.call('support.submit', submission());
    // A writer that breaks the lock order (case row, then account row) and has written more,
    // so InnoDB rolls the submission back as the deadlock victim.
    const other = await f.connect();
    await other.query('BEGIN');
    await other.query('SELECT id FROM support_cases WHERE id = ? FOR UPDATE', [caseId]);
    for (let i = 0; i < 50; i++) {
        await other.query(
            `INSERT INTO support_case_events (case_id, kind, author, created_at)
            VALUES (?, 'note', 'staff', ?)`,
            [caseId, stamp(START)],
        );
    }
    const retried = f.request('support.submit', submission({ text: 'deadlocked' }));
    const racing = f.service.execute(retried);
    await waiting(f, 1);
    const locking = other.query('SELECT id FROM accounts WHERE id = 101 FOR UPDATE');
    await assert.rejects(racing, { code: 'SUPPORT_BUSY', retryable: true });
    await locking;
    await other.query('ROLLBACK');
    // Nothing of the failed attempt stayed, the journal row included.
    const [[journal]] = await f.sql.query(
        'SELECT COUNT(*) AS n FROM realm_rpc_outcomes WHERE request_id = ?',
        [retried.request_id],
    );
    assert.equal(Number(journal.n), 0);
    const answer = await f.service.execute(retried);
    assert.deepEqual(answer.result, { case_id: caseId });
    assert.deepEqual(
        (await f.events(caseId)).map((event) => event.body),
        [null, 'I am stuck in a wall\nnear the inn', 'deadlocked'],
    );
});
