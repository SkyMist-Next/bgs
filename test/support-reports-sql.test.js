'use strict';
// Battle.net client reports open or join a support case (SkyMist-Next/bgs#31), against MariaDB:
// ReportService.SubmitReport through the social graph's report() on the worker's own database
// construction, next to the realm RPC's support.submit (bgs#30) for the shared limit and races.
//
// Opt-in only: one uniquely named database on the isolated loopback test server, migrated as
// scripts/deploy.js migrates (every file in migrations/, in order), dropped afterwards.
// BGS_SOCIAL_TEST_PORT=33931 node --test --test-concurrency=1 test/support-reports-sql.test.js
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { Sequelize, DataTypes, QueryTypes } = require('sequelize');
const mysql = require('mysql2/promise');
const createDatabase = require('../utils/database');
const RealmService = require('../realm/service');
const ReportService = require('../services/report');
const { SocialGraph } = require('../social/graph');
const wire = require('../social/wire');
const { fakeSession } = require('./support/social-session');

const mariadb = { skip: !process.env.BGS_SOCIAL_TEST_PORT, timeout: 60000 };
const REALM = '22222222-2222-4222-8222-222222222222';
const POD = '33333333-3333-4333-8333-333333333333';
const INSTANCE = '44444444-4444-4444-8444-444444444444';
const SESSION = '55555555-5555-4555-8555-555555555555';
const START = Date.parse('2026-12-13T10:00:00.000Z');
// Battle.net accounts and their game accounts: 101 owns 1001 and 1011.
const PLAYERS = { 1001: '101', 1011: '101', 1002: '102', 1003: '103', 1004: '104' };
const ACCOUNTS = [...new Set(Object.values(PLAYERS))];
const GAMES = Object.fromEntries(
    Object.entries(PLAYERS).filter(([game]) => game !== '1011').map(([game, a]) => [a, game]),
);
const Header = wire.type('rpc_types', 'bgs.protocol.Header');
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
    const name = 'support_reports_test_' + randomBytes(6).toString('hex');
    const root = new Sequelize('', 'root', '', {
        host: '127.0.0.1',
        port,
        dialect: 'mysql',
        logging: false,
    });
    await root.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    const statements = [];
    // The workers' own database construction (time zone, JSON and BIGINT handling), with the SQL
    // trace a BGS_SQL_LOG_FILE would get.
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
    const program = (await models.GameAccount.findByPk('1002')).entityId.high.getLowBitsUnsigned();
    return { name, root, models, statements, connect, connections, sql, program };
}

// A fresh state for one test: no cases, reports, receipts, journal or sessions; the clock at START.
async function fixture(t) {
    const f = await database();
    const mark = f.connections.length;
    t.after(() => Promise.allSettled(f.connections.splice(mark).map((c) => c.end())));
    for (const table of [
        'support_case_events',
        'support_cases',
        'social_reports',
        'social_mutations',
        'social_outbox',
        'social_revisions',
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

    // The realm RPC, as support-intake-sql.test.js runs it.
    const realm = new RealmService({
        models: f.models,
        store: null,
        realmDirectory: null,
        clock: () => clock.now,
    });
    realm.authorize = async (request, transaction) => {
        const [row] = await f.models.sequelize.query(
            'SELECT CAST(account_id AS CHAR) AS account_id FROM game_accounts WHERE id = ?',
            { replacements: [request.game_account_id], transaction, type: QueryTypes.SELECT },
        );
        return { account_id: row.account_id, game_account_id: request.game_account_id };
    };
    const realmReport = async (reporterGame, target, overrides = {}) => {
        const response = await realm.execute({
            version: 1,
            request_id: randomUUID(),
            operation: 'support.submit',
            deadline: new Date(clock.now + 60000).toISOString(),
            realm: { namespace: 'test', realm_uid: REALM, pod_uid: POD, instance_id: INSTANCE },
            game_account_id: reporterGame,
            session_id: SESSION,
            generation: '1',
            arguments: {
                kind: 'report',
                character: { id: '9003', name: 'Jaina' },
                text: '',
                location: null,
                report: {
                    reason: 'spam',
                    target: { character_id: '7', character_name: 'Spammer', game_account_id: target },
                },
                chat_log: [],
                ...overrides,
            },
        });
        assert.equal(response.status, 'success');
        return response.result;
    };

    // The Battle.net client: ReportService on the social graph as SocialRuntime builds it.
    const logged = [];
    const graph = new SocialGraph({
        sequelize: f.models.sequelize,
        Account: f.models.Account,
        models: f.models,
        now: () => new Date(clock.now),
    });
    const runtime = {
        graph,
        session: async (context) =>
            fakeSession(
                {
                    accountId: context.identity.account,
                    gameAccountId: GAMES[context.identity.account],
                    sessionKey: 'session-' + context.identity.account,
                },
                { context },
            ),
        reconcile: async () => {},
    };
    const reports = new ReportService({
        models: f.models,
        runtime,
        logger: { error: (value) => logged.push(value), debug() {} },
    });
    let tokens = 0;
    // One SubmitReport by `account` about game account `target`. The operation ID derives from
    // the session and the RPC token: the same token is a repeated operation.
    const clientReport = async (account, target, { type = 'harassmentReport', note, fields = {}, token } = {}) => {
        const method = reports.methods.find((value) => value.name === 'SubmitReport');
        const request = reports.rootNamespace.lookupType(method.requestType);
        const reportType = {
            [type]: { target: { id: Number(target), program: f.program, region: 1 }, ...fields },
        };
        if (note !== undefined) {
            reportType.note = note;
        }
        const payload = request.encode(request.fromObject({ reportType })).finish();
        const frame = await reports.handleCall(
            {
                identity: { account },
                header: {
                    serviceId: 0,
                    methodId: method.getOption('(bgs.protocol.method_options).id'),
                    token: token ?? ++tokens,
                },
            },
            payload,
        );
        const length = frame.readUInt16BE(0);
        const header = Header.decode(frame.subarray(2, length + 2));
        return { status: header.status, size: header.size, body: frame.subarray(length + 2) };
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
    const socialReports = async () =>
        (
            await f.sql.query(
                `SELECT CAST(reporter_id AS CHAR) AS reporter_id, CAST(target_id AS CHAR) AS target_id,
                    reason, details, created_at FROM social_reports ORDER BY social_reports.id`,
            )
        )[0];
    const receipts = async () =>
        (await f.sql.query('SELECT result FROM social_mutations ORDER BY created_at'))[0].map(
            (row) => (typeof row.result === 'string' ? JSON.parse(row.result) : row.result),
        );
    return {
        ...f,
        clock,
        realm,
        realmReport,
        graph,
        reports,
        logged,
        clientReport,
        cases,
        events,
        socialReports,
        receipts,
    };
}

// admin's side, as skymist_admin/cases.py writes it (origin/spec-4-support).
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
const ok = (answer) => assert.deepEqual([answer.status, answer.size], [0, 0]);

test('a first client report opens the reported account\'s report case; another reporter joins it', mariadb, async (t) => {
    const f = await fixture(t);
    f.statements.length = 0;
    const first = await f.clientReport('101', '1002', {
        note: 'sells gold\nand spams',
        fields: { text: 'cheap gold at www' },
    });
    ok(first);
    const [row] = await f.cases();
    assert.deepEqual(
        { ...row, id: undefined },
        {
            id: undefined,
            category: 'report',
            state: 'open',
            outcome: null,
            account_id: '102',
            game_account_id: '1002',
            realm_uid: '',
            character_id: null,
            character_name: null,
            channel: 'game',
            contact: null,
            summary: 'sells gold',
            escalation: 1,
            assigned_to: null,
            opened_at: '2026-12-13 10:00:00.000',
            updated_at: '2026-12-13 10:00:00.000',
            closed_at: null,
            open_slot: 'report:102',
        },
    );
    const [opened, sent] = await f.events(row.id);
    assert.match(opened.request_id, /^[0-9a-f]{64}$/);
    assert.deepEqual(
        { ...opened, id: undefined },
        {
            id: undefined,
            case_id: row.id,
            kind: 'change',
            author: 'player',
            account_id: '101',
            staff_member_id: null,
            request_id: opened.request_id,
            body: null,
            attachment: null,
            details: { change: 'opened', kind: 'report', source: 'bnet' },
            delivered_at: null,
            created_at: '2026-12-13 10:00:00.000',
        },
    );
    assert.deepEqual(
        { ...sent, id: undefined },
        {
            id: undefined,
            case_id: row.id,
            kind: 'submission',
            author: 'player',
            account_id: '101',
            staff_member_id: null,
            request_id: opened.request_id,
            body: 'sells gold\nand spams',
            attachment: [{ at: null, text: 'cheap gold at www' }],
            details: {
                kind: 'report',
                source: 'bnet',
                report: {
                    reason: 'harassment',
                    target: { game_account_id: '1002', battle_tag: 'A102#1' },
                },
            },
            delivered_at: null,
            created_at: '2026-12-13 10:00:00.000',
        },
    );
    // social_reports keeps being written, as before.
    const [stored] = await f.socialReports();
    assert.deepEqual(
        { ...stored, details: JSON.parse(stored.details) },
        {
            reporter_id: '101',
            target_id: '102',
            reason: 'harassment',
            details: { note: 'sells gold\nand spams', gameAccountId: '1002', text: 'cheap gold at www' },
            created_at: '2026-12-13 10:00:00.000',
        },
    );
    // Account rows (ascending) before the case row, at READ COMMITTED; the text is bound.
    const trace = f.statements.slice();
    assert.ok(trace.some((sql) => /ISOLATION LEVEL READ COMMITTED/.test(sql)));
    const accountLocks = trace
        .map((sql, i) => [sql.match(/FROM `accounts` AS `Account` WHERE `Account`.`id` = '([0-9]+)'.*FOR UPDATE/)?.[1], i])
        .filter(([id]) => id);
    assert.deepEqual(accountLocks.map(([id]) => id), ['101', '102']);
    const caseLock = trace.findIndex((sql) => /FROM support_cases[\s\S]*FOR UPDATE/.test(sql));
    assert.ok(caseLock > accountLocks[1][1], 'account rows before the case row');
    assert.ok(trace.every((sql) => !sql.includes('sells gold') && !sql.includes('cheap gold')));

    // Another account reports the same player, without a note: the same case.
    f.clock.now += 1000;
    const second = await f.clientReport('103', '1002', {
        type: 'spamReport',
        fields: { source: 4 },
    });
    ok(second);
    // Opening and joining are answered alike: an empty response, no case.
    assert.deepEqual(second, first);
    const after = await f.cases();
    assert.equal(after.length, 1);
    assert.equal(after[0].updated_at, '2026-12-13 10:00:01.000');
    assert.equal(after[0].summary, 'sells gold');
    const timeline = await f.events(row.id);
    assert.deepEqual(
        timeline.map((event) => [event.kind, event.account_id, event.body]),
        [
            ['change', '101', null],
            ['submission', '101', 'sells gold\nand spams'],
            ['submission', '103', ''],
        ],
    );
    assert.equal(timeline[2].attachment, null);
    assert.deepEqual(timeline[2].details.report, {
        reason: 'spam',
        target: { game_account_id: '1002', battle_tag: 'A102#1' },
        spam_source: 'chat',
    });
    assert.notEqual(timeline[2].request_id, timeline[1].request_id);
    // What the graph journals for the reporter names no case either.
    for (const receipt of await f.receipts()) {
        assert.deepEqual(Object.keys(receipt).sort(), ['changed', 'reportId', 'revisions']);
    }
    // Neither reporter has a case of their own to see on a realm.
    for (const game of ['1001', '1003']) {
        const status = await f.realm.execute({
            version: 1,
            request_id: randomUUID(),
            operation: 'support.status',
            deadline: new Date(f.clock.now + 60000).toISOString(),
            realm: { namespace: 'test', realm_uid: REALM, pod_uid: POD, instance_id: INSTANCE },
            game_account_id: game,
            session_id: SESSION,
            generation: '1',
            arguments: {},
        });
        assert.equal(status.result.case, null);
    }

    // A realm report about the same player joins it too, with the realm's shapes.
    await f.realmReport('1004', '1002');
    assert.deepEqual(
        (await f.events(row.id)).map((event) => [event.kind, event.details.source]),
        [
            ['change', 'bnet'],
            ['submission', 'bnet'],
            ['submission', 'bnet'],
            ['submission', 'realm'],
        ],
    );

    // After staff close it, the next report opens a new case. Without a note, the summary names
    // the reason and the reported BattleTag.
    await staffClose(f, row.id, stamp(f.clock.now + 1000));
    f.clock.now += 2000;
    ok(await f.clientReport('104', '1002', { type: 'bottingReport' }));
    const [, newer] = await f.cases();
    assert.deepEqual(
        [newer.account_id, newer.game_account_id, newer.summary, newer.open_slot],
        ['102', '1002', 'botting: A102#1', 'report:102'],
    );
    assert.deepEqual(
        (await f.events(newer.id)).map((event) => [event.kind, event.account_id]),
        [
            ['change', '104'],
            ['submission', '104'],
        ],
    );
});

test('a repeated operation ID writes one social_reports row and one event', mariadb, async (t) => {
    const f = await fixture(t);
    const first = await f.clientReport('101', '1002', { note: 'once', token: 7 });
    ok(first);
    f.clock.now += 1000;
    assert.deepEqual(await f.clientReport('101', '1002', { note: 'once', token: 7 }), first);
    assert.equal((await f.socialReports()).length, 1);
    const timeline = await f.events();
    assert.deepEqual(
        timeline.map((event) => [event.kind, event.body]),
        [
            ['change', null],
            ['submission', 'once'],
        ],
    );
    assert.equal((await f.cases())[0].updated_at, '2026-12-13 10:00:00.000');
    // A changed report under the same operation ID is refused and writes nothing (0x7).
    assert.equal((await f.clientReport('101', '1002', { note: 'changed', token: 7 })).status, 0x7);
    assert.equal((await f.socialReports()).length, 1);
    assert.equal((await f.events()).length, 2);
});

test('one report limit for both paths: 20 from a realm, then the client is refused', mariadb, async (t) => {
    const f = await fixture(t);
    for (let i = 0; i < 20; i++) {
        await f.realmReport(i % 2 ? '1001' : '1011', i % 3 ? '1002' : '1003');
        f.clock.now += 1000;
    }
    // REPORT_LIMIT, the status the client got for its own 20 before.
    assert.equal((await f.clientReport('101', '1004')).status, 0xafd0);
    assert.equal((await f.socialReports()).length, 0);
    assert.equal((await f.events()).filter((event) => event.kind === 'submission').length, 20);
    // Another reporter is not limited by it.
    ok(await f.clientReport('103', '1004'));
});

test('one report limit for both paths: 20 from the client, then a realm is refused; a client report counts once', mariadb, async (t) => {
    const f = await fixture(t);
    // 19 client reports: counted once each (social_reports), not again by their bnet events.
    for (let i = 0; i < 19; i++) {
        ok(await f.clientReport('101', i % 2 ? '1002' : '1003'));
        f.clock.now += 1000;
    }
    ok(await f.clientReport('101', '1004'));
    await assert.rejects(f.realmReport('1001', '1002'), { code: 'SUPPORT_LIMIT', retryable: false });
    assert.equal((await f.clientReport('101', '1002')).status, 0xafd0);
    assert.equal((await f.socialReports()).length, 20);
    const submissions = (await f.events()).filter((event) => event.kind === 'submission');
    assert.equal(submissions.length, 20);
    assert.ok(submissions.every((event) => event.details.source === 'bnet'));
    // Mixed: 10 and 9, then the 20th from either path is allowed and the 21st from either is not.
    const g = await fixture(t);
    for (let i = 0; i < 10; i++) {
        ok(await g.clientReport('101', '1002'));
    }
    for (let i = 0; i < 9; i++) {
        await g.realmReport('1001', '1003');
    }
    await g.realmReport('1011', '1004');
    assert.equal((await g.clientReport('101', '1002')).status, 0xafd0);
    await assert.rejects(g.realmReport('1001', '1002'), { code: 'SUPPORT_LIMIT' });
});

test('a note with a control character is refused as a bad report, before anything is written', mariadb, async (t) => {
    const f = await fixture(t);
    for (const note of ['ring\u0007', 'erase\u007f', 'nul\u0000']) {
        assert.equal((await f.clientReport('101', '1002', { note })).status, 0xafcb);
    }
    // Tab and line breaks are text.
    ok(await f.clientReport('101', '1002', { note: 'a\tb\r\nc' }));
    assert.equal((await f.socialReports()).length, 1);
    assert.deepEqual((await f.events()).map((event) => event.body), [null, 'a\tb\r\nc']);
});

test('a failure to write the case rolls the social_reports row back', mariadb, async (t) => {
    const f = await fixture(t);
    const trigger = async (table) => {
        await f.sql.query(
            `CREATE TRIGGER report_case_fails BEFORE INSERT ON ${table} FOR EACH ROW
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'case store down'`,
        );
        t.after(() => f.sql.query('DROP TRIGGER IF EXISTS report_case_fails'));
    };
    // Opening: the case row cannot be inserted.
    await trigger('support_cases');
    const failed = await f.clientReport('101', '1002', { note: 'private words', token: 3 });
    // Answered as any failed report: ERROR_INTERNAL, and logged without the text.
    assert.equal(failed.status, 0x1);
    assert.deepEqual(await f.socialReports(), []);
    assert.deepEqual(await f.receipts(), []);
    assert.deepEqual((await f.sql.query('SELECT * FROM social_outbox'))[0], []);
    assert.equal(f.logged.length, 1);
    assert.equal(f.logged[0].message, 'Report not stored');
    assert.equal(JSON.stringify(f.logged[0]).includes('private'), false);
    await f.sql.query('DROP TRIGGER report_case_fails');
    // Nothing was journaled: the same operation ID runs again and succeeds.
    ok(await f.clientReport('101', '1002', { note: 'private words', token: 3 }));
    assert.equal((await f.socialReports()).length, 1);

    // Joining: the submission event cannot be inserted; the case keeps its state and time.
    await staffClose(f, (await f.cases())[0].id, stamp(START));
    const { id: caseId } = (await f.cases())[0];
    await f.sql.query(
        "UPDATE support_cases SET state = 'answered', outcome = NULL, closed_at = NULL WHERE id = ?",
        [caseId],
    );
    await trigger('support_case_events');
    f.clock.now += 5000;
    assert.equal((await f.clientReport('103', '1002', { note: 'more' })).status, 0x1);
    assert.equal((await f.socialReports()).length, 1);
    const [row] = await f.cases();
    assert.deepEqual([row.state, row.updated_at], ['answered', '2026-12-13 10:00:00.000']);
    assert.equal((await f.events(caseId)).length, 2);
});

test('a client report racing a realm report about the same account: one case, two submissions', mariadb, async (t) => {
    const f = await fixture(t);
    const holder = await f.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM accounts WHERE id = 102 FOR UPDATE');
    const racing = [f.clientReport('101', '1002', { note: 'client' }), f.realmReport('1003', '1002')];
    await waiting(f, 2);
    await holder.query('COMMIT');
    const [client, realm] = await Promise.all(racing);
    ok(client);
    assert.deepEqual(realm, { case_id: null });
    const rows = await f.cases();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].account_id, '102');
    const timeline = await f.events(rows[0].id);
    assert.equal(timeline.filter((event) => event.kind === 'change').length, 1);
    assert.deepEqual(
        timeline
            .filter((event) => event.kind === 'submission')
            .map((event) => [event.account_id, event.details.source])
            .sort(),
        [
            ['101', 'bnet'],
            ['103', 'realm'],
        ],
    );
});

test('a deadlock fails the client report as any SQL error: ERROR_INTERNAL, nothing written', mariadb, async (t) => {
    const f = await fixture(t);
    ok(await f.clientReport('103', '1002'));
    const [{ id: caseId }] = await f.cases();
    // A writer that breaks the lock order (case row, then account row) and has written more,
    // so InnoDB rolls the report back as the deadlock victim.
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
    f.logged.length = 0;
    const racing = f.clientReport('101', '1002', { note: 'deadlocked words', token: 11 });
    await waiting(f, 1);
    const locking = other.query('SELECT id FROM accounts WHERE id = 102 FOR UPDATE');
    assert.equal((await racing).status, 0x1);
    await locking;
    await other.query('ROLLBACK');
    assert.equal(f.logged.length, 1);
    assert.deepEqual(
        { message: f.logged[0].message, ...f.logged[0] },
        {
            message: 'Report not stored',
            errorName: 'SequelizeDatabaseError',
            code: 'ER_LOCK_DEADLOCK',
            errno: 1213,
        },
    );
    // Nothing of the failed attempt stayed: no social_reports row, event or receipt.
    assert.equal((await f.socialReports()).length, 1);
    assert.equal((await f.receipts()).length, 1);
    assert.equal((await f.events(caseId)).filter((event) => event.kind === 'submission').length, 1);
    // A retry under the same operation ID runs again and joins the case.
    ok(await f.clientReport('101', '1002', { note: 'deadlocked words', token: 11 }));
    assert.deepEqual(
        (await f.events(caseId)).filter((event) => event.kind === 'submission').map((event) => event.body),
        ['', 'deadlocked words'],
    );
});
