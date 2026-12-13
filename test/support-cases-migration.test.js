'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomBytes } = require('node:crypto');
const { Sequelize, DataTypes } = require('sequelize');
const mysql = require('mysql2/promise');
const migration = require('../migrations/20261214000002-support-cases');

// Pinned by SkyMist-Next/bgs#29; admin and the intake are written against exactly this definition.
const CONTRACT = `CREATE TABLE IF NOT EXISTS support_cases (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    category VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    state VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    outcome VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NULL,
    account_id BIGINT NOT NULL,
    game_account_id BIGINT NULL,
    realm_uid VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
    character_id BIGINT UNSIGNED NULL,
    character_name VARCHAR(48) NULL,
    channel VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    contact VARCHAR(255) NULL,
    summary VARCHAR(160) NOT NULL DEFAULT '',
    escalation TINYINT NOT NULL DEFAULT 1,
    assigned_to BIGINT NULL,
    opened_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    closed_at DATETIME(3) NULL,
    content_deleted_at DATETIME(3) NULL,
    open_slot VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin
        AS (IF(state <> 'closed' AND category IN ('help','report'), CONCAT(category, ':', account_id), NULL)) PERSISTENT,
    UNIQUE KEY support_cases_open_slot (open_slot),
    KEY support_cases_queue (state, category, updated_at, id),
    KEY support_cases_account (account_id, opened_at),
    KEY support_cases_assigned (assigned_to, state),
    KEY support_cases_closed (closed_at),
    CHECK (category IN ('help','report','bug','suggestion','appeal','other')),
    CHECK (state IN ('open','answered','closed')),
    CHECK (outcome IS NULL OR outcome IN ('resolved','no-action','duplicate','withdrawn')),
    CHECK ((state = 'closed') = (closed_at IS NOT NULL)),
    CHECK ((state = 'closed') = (outcome IS NOT NULL)),
    CHECK (channel IN ('game','staff')),
    CHECK (escalation BETWEEN 1 AND 3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS support_case_events (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    case_id BIGINT NOT NULL,
    kind VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    author VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    account_id BIGINT NULL,
    staff_member_id BIGINT NULL,
    request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
    body TEXT NULL,
    attachment MEDIUMTEXT NULL,
    details JSON NULL,
    delivered_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    KEY support_case_events_case (case_id, id),
    KEY support_case_events_account (account_id, created_at),
    CONSTRAINT support_case_events_case FOREIGN KEY (case_id) REFERENCES support_cases(id),
    CHECK (kind IN ('submission','reply','note','change','survey')),
    CHECK (author IN ('player','staff','system'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
const normalize = (sql) => sql.replace(/\s+/g, ' ').replace(/;$/, '').trim();

function recordingFake() {
    const queries = [];
    const q = {
        sequelize: {
            query: async (sql) => {
                queries.push(sql);
                return [[], 0];
            },
        },
    };
    return { q, queries };
}

test('support cases migration issues exactly the contract DDL, the same on every run', async () => {
    const { q, queries } = recordingFake();
    await migration.up(q, DataTypes);
    const first = queries.splice(0);
    await migration.up(q, DataTypes); // Resumable after committed DDL.
    assert.deepEqual(queries, first);
    assert.deepEqual(first.map(normalize), CONTRACT.split(/;\s*\n\s*\n/).map(normalize));
    await assert.rejects(migration.down(q, DataTypes), /additive.*preserved/);
});

// Opt-in only: create and remove a uniquely named database on the isolated loopback test server.
// BGS_SOCIAL_TEST_PORT=33929 node --test --test-concurrency=1 test/support-cases-migration.test.js
const mariadb = { skip: !process.env.BGS_SOCIAL_TEST_PORT, timeout: 30000 };

const ER_DUP_ENTRY = 1062;
const ER_NO_REFERENCED_ROW_2 = 1452;
const ER_LOCK_WAIT_TIMEOUT = 1205;
const ER_LOCK_DEADLOCK = 1213;
const ER_GENERATED_COLUMN = 1906; // ER_WARNING_NON_DEFAULT_VALUE_FOR_GENERATED_COLUMN
const ER_CONSTRAINT_FAILED = 4025;
const AT = '2026-12-13 10:00:00.000';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A fresh database migrated by `up`, a Sequelize instance on it, and `connect()` for plain
// mysql2 connections to it (the error numbers and the two sides of a race).
async function migrated(t) {
    const port = Number(process.env.BGS_SOCIAL_TEST_PORT);
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
    const database = 'support_cases_test_' + randomBytes(6).toString('hex');
    const options = {
        host: '127.0.0.1',
        port,
        dialect: 'mysql',
        logging: false,
        dialectOptions: { supportBigNumbers: true, bigNumberStrings: true, charset: 'utf8mb4' },
    };
    const root = new Sequelize('', 'root', '', options),
        db = new Sequelize(database, 'root', '', options);
    const connections = [];
    t.after(async () => {
        try {
            await Promise.allSettled(connections.map((connection) => connection.end()));
            await db.close();
            await root.query(`DROP DATABASE IF EXISTS ${database}`);
        } finally {
            await root.close();
        }
    });
    await root.query(
        `CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
    );
    await migration.up(db.getQueryInterface(), DataTypes);
    const connect = async () => {
        const connection = await mysql.createConnection({
            host: '127.0.0.1',
            port,
            user: 'root',
            database,
            supportBigNumbers: true,
            bigNumberStrings: true,
        });
        connections.push(connection);
        return connection;
    };
    return { db, connect };
}

// A valid case row: an open help case through the game for account 1, unless overridden.
const caseRow = (fields = {}) => ({
    category: 'help',
    state: 'open',
    account_id: 1,
    channel: 'game',
    opened_at: AT,
    updated_at: AT,
    ...fields,
});
const closed = { state: 'closed', outcome: 'resolved', closed_at: AT };
const insertCase = async (connection, fields) => {
    const [result] = await connection.query('INSERT INTO support_cases SET ?', [caseRow(fields)]);
    return result.insertId;
};
const setCase = (connection, id, fields) =>
    connection.query('UPDATE support_cases SET ? WHERE id = ?', [fields, id]);
const refused = (promise, errno, message) =>
    assert.rejects(promise, (error) => {
        assert.equal(error.errno, errno, error.message);
        if (message) {
            assert.match(error.message, message);
        }
        return true;
    });
const duplicateSlot = (slot) =>
    new RegExp(`Duplicate entry '${slot}' for key 'support_cases_open_slot'`);
const check = (name, table = 'support_cases') =>
    new RegExp(`CONSTRAINT \`${name}\` failed for \`[^\`]+\`\\.\`${table}\``);

test(
    'MariaDB runs the support cases migration twice to the same schema with no rows',
    mariadb,
    async (t) => {
        const { db } = await migrated(t);
        const q = db.getQueryInterface();
        const schema = async (table) =>
            (await db.query(`SHOW CREATE TABLE ${table}`))[0][0]['Create Table'];
        const count = async (table) =>
            Number((await db.query(`SELECT COUNT(*) AS count FROM ${table}`))[0][0].count);
        const tables = ['support_cases', 'support_case_events'];
        const first = await Promise.all(tables.map(schema));
        await migration.up(q, DataTypes); // A second run changes nothing.
        assert.deepEqual(await Promise.all(tables.map(schema)), first);
        for (const table of tables) {
            assert.equal(await count(table), 0);
        }

        const [columns] = await db.query(`SELECT TABLE_NAME AS t, COLUMN_NAME AS c,
            COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt,
            CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation, EXTRA AS extra
            FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
            ORDER BY TABLE_NAME = 'support_case_events', ORDINAL_POSITION`);
        // The database default is utf8mb4_unicode_ci; the tables' own default wins.
        const text = ['utf8mb4', 'utf8mb4_bin'],
            ascii = ['ascii', 'ascii_bin'],
            none = [null, null];
        assert.deepEqual(
            columns.map((column) => [
                column.t,
                column.c,
                column.type,
                column.nullable,
                column.dflt,
                column.charset,
                column.collation,
                column.extra,
            ]),
            [
                ['support_cases', 'id', 'bigint(20)', 'NO', null, ...none, 'auto_increment'],
                ['support_cases', 'category', 'varchar(16)', 'NO', null, ...ascii, ''],
                ['support_cases', 'state', 'varchar(8)', 'NO', null, ...ascii, ''],
                ['support_cases', 'outcome', 'varchar(16)', 'YES', 'NULL', ...ascii, ''],
                ['support_cases', 'account_id', 'bigint(20)', 'NO', null, ...none, ''],
                ['support_cases', 'game_account_id', 'bigint(20)', 'YES', 'NULL', ...none, ''],
                ['support_cases', 'realm_uid', 'varchar(36)', 'NO', "''", ...ascii, ''],
                [
                    'support_cases',
                    'character_id',
                    'bigint(20) unsigned',
                    'YES',
                    'NULL',
                    ...none,
                    '',
                ],
                ['support_cases', 'character_name', 'varchar(48)', 'YES', 'NULL', ...text, ''],
                ['support_cases', 'channel', 'varchar(8)', 'NO', null, ...ascii, ''],
                ['support_cases', 'contact', 'varchar(255)', 'YES', 'NULL', ...text, ''],
                ['support_cases', 'summary', 'varchar(160)', 'NO', "''", ...text, ''],
                ['support_cases', 'escalation', 'tinyint(4)', 'NO', '1', ...none, ''],
                ['support_cases', 'assigned_to', 'bigint(20)', 'YES', 'NULL', ...none, ''],
                ['support_cases', 'opened_at', 'datetime(3)', 'NO', null, ...none, ''],
                ['support_cases', 'updated_at', 'datetime(3)', 'NO', null, ...none, ''],
                ['support_cases', 'closed_at', 'datetime(3)', 'YES', 'NULL', ...none, ''],
                ['support_cases', 'content_deleted_at', 'datetime(3)', 'YES', 'NULL', ...none, ''],
                [
                    'support_cases',
                    'open_slot',
                    'varchar(40)',
                    'YES',
                    'NULL',
                    ...ascii,
                    'STORED GENERATED',
                ],
                ['support_case_events', 'id', 'bigint(20)', 'NO', null, ...none, 'auto_increment'],
                ['support_case_events', 'case_id', 'bigint(20)', 'NO', null, ...none, ''],
                ['support_case_events', 'kind', 'varchar(16)', 'NO', null, ...ascii, ''],
                ['support_case_events', 'author', 'varchar(8)', 'NO', null, ...ascii, ''],
                ['support_case_events', 'account_id', 'bigint(20)', 'YES', 'NULL', ...none, ''],
                [
                    'support_case_events',
                    'staff_member_id',
                    'bigint(20)',
                    'YES',
                    'NULL',
                    ...none,
                    '',
                ],
                ['support_case_events', 'request_id', 'varchar(64)', 'YES', 'NULL', ...ascii, ''],
                ['support_case_events', 'body', 'text', 'YES', 'NULL', ...text, ''],
                ['support_case_events', 'attachment', 'mediumtext', 'YES', 'NULL', ...text, ''],
                // MariaDB's JSON is LONGTEXT with a json_valid check.
                ['support_case_events', 'details', 'longtext', 'YES', 'NULL', ...text, ''],
                ['support_case_events', 'delivered_at', 'datetime(3)', 'YES', 'NULL', ...none, ''],
                ['support_case_events', 'created_at', 'datetime(3)', 'NO', null, ...none, ''],
            ],
        );
        const [indexes] = await db.query(`SELECT TABLE_NAME AS t, INDEX_NAME AS name,
            GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS columns, NON_UNIQUE AS nonUnique
            FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()
            GROUP BY TABLE_NAME, INDEX_NAME, NON_UNIQUE
            ORDER BY TABLE_NAME = 'support_case_events', INDEX_NAME`);
        assert.deepEqual(
            indexes.map((index) => [index.t, index.name, index.columns, Number(index.nonUnique)]),
            [
                ['support_cases', 'PRIMARY', 'id', 0],
                ['support_cases', 'support_cases_account', 'account_id,opened_at', 1],
                ['support_cases', 'support_cases_assigned', 'assigned_to,state', 1],
                ['support_cases', 'support_cases_closed', 'closed_at', 1],
                ['support_cases', 'support_cases_open_slot', 'open_slot', 0],
                ['support_cases', 'support_cases_queue', 'state,category,updated_at,id', 1],
                ['support_case_events', 'PRIMARY', 'id', 0],
                ['support_case_events', 'support_case_events_account', 'account_id,created_at', 1],
                ['support_case_events', 'support_case_events_case', 'case_id,id', 1],
            ],
        );
        const [checks] = await db.query(`SELECT TABLE_NAME AS t, CONSTRAINT_NAME AS name
            FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()
            ORDER BY TABLE_NAME = 'support_case_events', CONSTRAINT_NAME`);
        assert.deepEqual(
            checks.map((row) => `${row.t}.${row.name}`),
            [
                ...[1, 2, 3, 4, 5, 6, 7].map((n) => `support_cases.CONSTRAINT_${n}`),
                'support_case_events.CONSTRAINT_1',
                'support_case_events.CONSTRAINT_2',
                'support_case_events.details',
            ],
        );
        assert.match(
            first[1],
            /CONSTRAINT `support_case_events_case` FOREIGN KEY \(`case_id`\) REFERENCES `support_cases` \(`id`\)/,
        );
        for (const table of first) {
            assert.match(table, /ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin/);
        }
    },
);

test(
    'MariaDB finishes the migration after it stopped between the two tables',
    mariadb,
    async (t) => {
        const { db } = await migrated(t);
        await db.query('DROP TABLE support_case_events');
        await migration.up(db.getQueryInterface(), DataTypes);
        const [rows] = await db.query(`SELECT TABLE_NAME AS t FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME`);
        assert.deepEqual(
            rows.map((row) => row.t),
            ['support_cases', 'support_case_events'],
        );
    },
);

test(
    'the open slot allows one case that is not closed per account, for help and for report',
    mariadb,
    async (t) => {
        const { connect } = await migrated(t);
        const c = await connect();
        const slots = async () =>
            (await c.query('SELECT id, open_slot FROM support_cases ORDER BY id'))[0];

        // One open help and one open report case for the same account coexist.
        const help = await insertCase(c, { category: 'help' });
        const report = await insertCase(c, { category: 'report', state: 'answered' });
        await refused(insertCase(c, { category: 'help' }), ER_DUP_ENTRY, duplicateSlot('help:1'));
        await refused(
            insertCase(c, { category: 'help', state: 'answered', channel: 'staff' }),
            ER_DUP_ENTRY,
            duplicateSlot('help:1'),
        );
        await refused(
            insertCase(c, { category: 'report' }),
            ER_DUP_ENTRY,
            duplicateSlot('report:1'),
        );
        // Another account has its own slots.
        const other = await insertCase(c, { category: 'help', account_id: 2 });
        // 64-bit account IDs keep their own slot.
        const big = await insertCase(c, { category: 'report', account_id: '9223372036854775807' });

        // `answered` holds the slot like `open`; closing frees it.
        await setCase(c, report, { state: 'open' });
        await setCase(c, help, closed);
        const second = await insertCase(c, { category: 'help' });
        // Reopening the closed case while another is not closed is refused.
        await refused(
            setCase(c, help, { state: 'open', outcome: null, closed_at: null }),
            ER_DUP_ENTRY,
            duplicateSlot('help:1'),
        );
        // A category change that would take a held slot is refused too.
        const bug = await insertCase(c, { category: 'bug' });
        await refused(setCase(c, bug, { category: 'help' }), ER_DUP_ENTRY, duplicateSlot('help:1'));
        // Once the other is closed, the first can be reopened.
        await setCase(c, second, { ...closed, outcome: 'withdrawn' });
        await setCase(c, help, { state: 'open', outcome: null, closed_at: null });

        assert.deepEqual(await slots(), [
            { id: String(help), open_slot: 'help:1' },
            { id: String(report), open_slot: 'report:1' },
            { id: String(other), open_slot: 'help:2' },
            { id: String(big), open_slot: 'report:9223372036854775807' },
            { id: String(second), open_slot: null },
            { id: String(bug), open_slot: null },
        ]);
        // The slot is computed only: in strict mode a value for it is refused.
        await refused(insertCase(c, { category: 'bug', open_slot: 'bug:1' }), ER_GENERATED_COLUMN);
        // Without strict mode the value is ignored, and the slot and the CHECKs still hold.
        await c.query("SET SESSION sql_mode = ''");
        await insertCase(c, { category: 'bug', open_slot: 'help:9' });
        await refused(
            insertCase(c, { category: 'report' }),
            ER_DUP_ENTRY,
            duplicateSlot('report:1'),
        );
        await refused(
            insertCase(c, { category: 'ticket' }),
            ER_CONSTRAINT_FAILED,
            check('CONSTRAINT_1'),
        );
        const [[ignored]] = await c.query(
            "SELECT COUNT(*) AS count FROM support_cases WHERE open_slot = 'help:9'",
        );
        assert.equal(Number(ignored.count), 0);
    },
);

test('bug, suggestion, appeal and other cases are not limited per account', mariadb, async (t) => {
    const { connect } = await migrated(t);
    const c = await connect();
    for (const category of ['bug', 'suggestion', 'appeal', 'other']) {
        for (const state of ['open', 'open', 'answered', 'answered']) {
            await insertCase(c, { category, state });
        }
    }
    const [[row]] = await c.query(
        'SELECT COUNT(*) AS count, COUNT(open_slot) AS slots FROM support_cases WHERE account_id = 1',
    );
    assert.deepEqual([Number(row.count), Number(row.slots)], [16, 0]);
});

test('every CHECK refuses what it should, each one broken alone', mariadb, async (t) => {
    const { connect } = await migrated(t);
    const c = await connect();
    // Each row breaks exactly one constraint; the name says which one refused it.
    const broken = [
        ['CONSTRAINT_1', { category: 'ticket' }],
        ['CONSTRAINT_1', { category: 'Help' }], // ascii_bin
        ['CONSTRAINT_2', { category: 'bug', state: 'pending' }],
        ['CONSTRAINT_3', { ...closed, outcome: 'fixed' }],
        ['CONSTRAINT_4', { ...closed, closed_at: null }],
        ['CONSTRAINT_4', { closed_at: AT }],
        ['CONSTRAINT_5', { ...closed, outcome: null }],
        ['CONSTRAINT_5', { state: 'answered', outcome: 'resolved' }],
        ['CONSTRAINT_6', { channel: 'email' }],
        ['CONSTRAINT_7', { escalation: 0 }],
        ['CONSTRAINT_7', { escalation: 4 }],
    ];
    for (const [name, fields] of broken) {
        await refused(insertCase(c, fields), ER_CONSTRAINT_FAILED, check(name));
    }
    // The same constraints hold on UPDATE: closing without an outcome, or without a time.
    const id = await insertCase(c, {});
    await refused(
        setCase(c, id, { state: 'closed', closed_at: AT }),
        ER_CONSTRAINT_FAILED,
        check('CONSTRAINT_5'),
    );
    await refused(
        setCase(c, id, { state: 'closed', outcome: 'resolved' }),
        ER_CONSTRAINT_FAILED,
        check('CONSTRAINT_4'),
    );
    // Every allowed value passes.
    for (const outcome of ['resolved', 'no-action', 'duplicate', 'withdrawn']) {
        await insertCase(c, { ...closed, outcome, channel: 'staff', escalation: 3 });
    }
    const [[{ count }]] = await c.query('SELECT COUNT(*) AS count FROM support_cases');
    assert.equal(Number(count), 5);

    const event = (fields) =>
        c.query('INSERT INTO support_case_events SET ?', [
            {
                case_id: id,
                kind: 'submission',
                author: 'player',
                account_id: 1,
                created_at: AT,
                ...fields,
            },
        ]);
    for (const kind of ['submission', 'reply', 'note', 'change', 'survey']) {
        for (const author of ['player', 'staff', 'system']) {
            await event({ kind, author, details: '{"change":"opened"}' });
        }
    }
    await refused(
        event({ kind: 'message' }),
        ER_CONSTRAINT_FAILED,
        check('CONSTRAINT_1', 'support_case_events'),
    );
    await refused(
        event({ author: 'admin' }),
        ER_CONSTRAINT_FAILED,
        check('CONSTRAINT_2', 'support_case_events'),
    );
    await refused(
        event({ details: '{"change":' }),
        ER_CONSTRAINT_FAILED,
        check('support_case_events.details', 'support_case_events'),
    );
    // An event needs its case, and a case with events cannot be deleted.
    await refused(event({ case_id: 999 }), ER_NO_REFERENCED_ROW_2);
    await assert.rejects(
        c.query('DELETE FROM support_cases WHERE id = ?', [id]),
        /foreign key constraint fails/,
    );
    const [[events]] = await c.query('SELECT COUNT(*) AS count FROM support_case_events');
    assert.equal(Number(events.count), 15);
});

// Polls until `threadId` waits for a row lock; returns the lock it waits for, or null.
async function lockWait(poller, threadId, timeout = 3000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const [rows] = await poller.query(
            `SELECT l.lock_mode AS mode, l.lock_index AS idx FROM information_schema.INNODB_TRX t
            LEFT JOIN information_schema.INNODB_LOCKS l ON l.lock_id = t.trx_requested_lock_id
            WHERE t.trx_mysql_thread_id = ? AND t.trx_state = 'LOCK WAIT'`,
            [threadId],
        );
        if (rows.length) {
            return `${rows[0].mode} ${rows[0].idx}`;
        }
        // InnoDB refreshes these tables at most every 100 ms.
        await sleep(150);
    }
    return null;
}

// Two transactions open the same slot. The loser waits on the winner's uncommitted index entry.
async function race(t, { winnerEnds, hold = 400, loserTimeout }) {
    const { connect } = await migrated(t);
    const winner = await connect(),
        loser = await connect(),
        poller = await connect();
    const [[{ thread }]] = await loser.query('SELECT CONNECTION_ID() AS thread');
    if (loserTimeout) {
        await loser.query('SET SESSION innodb_lock_wait_timeout = ?', [loserTimeout]);
    }
    await winner.beginTransaction();
    await loser.beginTransaction();
    // The loser looks first, as a writer checking for an open case would, which fixes its snapshot.
    const [before] = await loser.query("SELECT id FROM support_cases WHERE open_slot = 'help:7'");
    assert.deepEqual(before, []);
    const winnerId = await insertCase(winner, { account_id: 7 });
    const started = Date.now();
    const losing = insertCase(loser, { account_id: 7 }).then(
        (id) => ({ id, waited: Date.now() - started }),
        (error) => ({ error, waited: Date.now() - started }),
    );
    const waitedFor = await lockWait(poller, thread);
    await sleep(hold);
    if (winnerEnds === 'commit') {
        await winner.commit();
    } else if (winnerEnds === 'rollback') {
        await winner.rollback();
    }
    const outcome = await losing;
    return { winner, winnerId, loser, waitedFor, outcome };
}

test(
    'two transactions racing for one slot: the loser waits for the winner, then gets ER_DUP_ENTRY',
    mariadb,
    async (t) => {
        const { winnerId, loser, waitedFor, outcome } = await race(t, { winnerEnds: 'commit' });
        t.diagnostic(
            `loser waited ${outcome.waited} ms on ${waitedFor}, then errno ${outcome.error?.errno}`,
        );
        // It waits on the winner's index entry, not on the table.
        assert.equal(waitedFor, 'S support_cases_open_slot');
        assert.ok(outcome.waited >= 400, `waited ${outcome.waited} ms`);
        assert.equal(outcome.error?.errno, ER_DUP_ENTRY);
        assert.match(outcome.error.message, duplicateSlot('help:7'));
        // Only the statement failed: the loser's transaction is still open. Its snapshot predates
        // the winner's commit, so a plain read still misses the case; a locking read finds it.
        const [plain] = await loser.query(
            "SELECT id FROM support_cases WHERE open_slot = 'help:7'",
        );
        assert.deepEqual(plain, []);
        const [[locked]] = await loser.query(
            "SELECT id FROM support_cases WHERE open_slot = 'help:7' FOR UPDATE",
        );
        assert.equal(locked.id, String(winnerId));
        // The loser joins the winner's case: one case, two events.
        await loser.query('INSERT INTO support_case_events SET ?', [
            {
                case_id: locked.id,
                kind: 'submission',
                author: 'player',
                account_id: 7,
                created_at: AT,
            },
        ]);
        await loser.commit();
        const [[row]] = await loser.query(
            'SELECT COUNT(*) AS cases, (SELECT COUNT(*) FROM support_case_events) AS events FROM support_cases',
        );
        assert.deepEqual([Number(row.cases), Number(row.events)], [1, 1]);
    },
);

test('when the winner rolls back, the waiting loser opens the slot', mariadb, async (t) => {
    const { loser, waitedFor, outcome } = await race(t, { winnerEnds: 'rollback' });
    t.diagnostic(`loser waited ${outcome.waited} ms on ${waitedFor}, then inserted`);
    assert.equal(waitedFor, 'S support_cases_open_slot');
    assert.equal(outcome.error, undefined);
    await loser.commit();
    const [rows] = await loser.query('SELECT id, open_slot FROM support_cases');
    assert.deepEqual(rows, [{ id: String(outcome.id), open_slot: 'help:7' }]);
});

test('the loser waits no longer than innodb_lock_wait_timeout', mariadb, async (t) => {
    const { winner, outcome } = await race(t, { winnerEnds: null, hold: 0, loserTimeout: 1 });
    t.diagnostic(`loser gave up after ${outcome.waited} ms with errno ${outcome.error?.errno}`);
    assert.equal(outcome.error?.errno, ER_LOCK_WAIT_TIMEOUT);
    assert.ok(outcome.waited >= 1000, `waited ${outcome.waited} ms`);
    await winner.commit();
});

test(
    'with two waiters and a winner that rolls back, one waiter gets ER_LOCK_DEADLOCK',
    mariadb,
    async (t) => {
        const { connect } = await migrated(t);
        const winner = await connect(),
            poller = await connect();
        const waiters = [await connect(), await connect()];
        await winner.beginTransaction();
        await insertCase(winner, { account_id: 7 });
        const outcomes = [];
        for (const waiter of waiters) {
            const [[{ thread }]] = await waiter.query('SELECT CONNECTION_ID() AS thread');
            await waiter.beginTransaction();
            outcomes.push(
                insertCase(waiter, { account_id: 7 }).then(
                    () => 'inserted',
                    (error) => error.errno,
                ),
            );
            assert.equal(await lockWait(poller, thread), 'S support_cases_open_slot');
        }
        await winner.rollback();
        const results = await Promise.all(outcomes);
        t.diagnostic(`waiters: ${results.join(', ')}`);
        // Both waiters held a shared lock on the entry; both then need it exclusively.
        assert.deepEqual([...results].sort(), [ER_LOCK_DEADLOCK, 'inserted'].sort());
        await Promise.all(waiters.map((waiter) => waiter.commit()));
        const [rows] = await winner.query('SELECT open_slot FROM support_cases');
        assert.deepEqual(rows, [{ open_slot: 'help:7' }]);
    },
);
