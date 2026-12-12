'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomBytes } = require('node:crypto');
const { Sequelize, DataTypes } = require('sequelize');
const migration = require('../migrations/20261214000000-support-list-indexes');
const createAccounts = require('../migrations/20180807123421-create-account');
const createGameAccounts = require('../migrations/20180807124823-create-game-account');
const administration = require('../migrations/20261102000000-administration');
const requestListIndex = require('../migrations/20261108000000-admin-request-list-index');
const supportJournal = require('../migrations/20261213000001-support-journal');
const supportSanctions = require('../migrations/20261213000002-support-sanctions');

// Pinned by SkyMist-Next/bgs#25.
const CONTRACT = [
    `ALTER TABLE admin_requests ADD INDEX admin_requests_created_request (created_at, request_id),
    ALGORITHM=INPLACE, LOCK=NONE`,
    'ALTER TABLE sanctions ADD INDEX sanctions_issued (issued_at, id), ALGORITHM=INPLACE, LOCK=NONE',
];
const normalize = (sql) => sql.replace(/\s+/g, ' ').trim();

// Records DDL and reports what it added as present, like a database whose DDL committed.
function recordingFake(present = {}) {
    const state = {
        admin_requests: new Set(['PRIMARY', 'admin_requests_actor_created_request']),
        sanctions: new Set(['PRIMARY', 'sanctions_account']),
    };
    for (const [table, names] of Object.entries(present)) {
        names.forEach((name) => state[table].add(name));
    }
    const queries = [];
    return {
        queries,
        q: {
            showIndex: async (table) => [...state[table]].map((name) => ({ name })),
            sequelize: {
                query: async (sql) => {
                    queries.push(sql);
                    const [, table, name] = /^ALTER TABLE (\w+) ADD INDEX (\w+) /.exec(sql);
                    state[table].add(name);
                    return [[], 0];
                },
            },
        },
    };
}

test('support list indexes migration issues exactly the contract DDL once, then nothing', async () => {
    const { q, queries } = recordingFake();
    await migration.up(q, DataTypes);
    assert.deepEqual(queries.splice(0).map(normalize), CONTRACT.map(normalize));
    await migration.up(q, DataTypes); // Both present: a rerun issues no DDL.
    assert.deepEqual(queries, []);
    await assert.rejects(migration.down(q, DataTypes), /additive.*preserved/);
});

test('support list indexes migration resumes after an interruption between the two indexes', async () => {
    const { q, queries } = recordingFake({ admin_requests: ['admin_requests_created_request'] });
    await migration.up(q, DataTypes);
    assert.deepEqual(queries.map(normalize), [normalize(CONTRACT[1])]);
});

// Opt-in only: create and remove uniquely named databases on the isolated loopback test server.
// BGS_SOCIAL_TEST_PORT=33317 node --test --test-concurrency=1 test/support-list-indexes-migration.test.js
const mariadb = { skip: !process.env.BGS_SOCIAL_TEST_PORT, timeout: 30000 };

// A database at the schema before this migration, with rows in both tables.
async function previousSchema(t) {
    const port = Number(process.env.BGS_SOCIAL_TEST_PORT);
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
    const database = 'support_list_indexes_test_' + randomBytes(6).toString('hex');
    const options = {
        host: '127.0.0.1',
        port,
        dialect: 'mysql',
        logging: false,
        pool: { max: 1 },
        dialectOptions: { supportBigNumbers: true, bigNumberStrings: true, charset: 'utf8mb4' },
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
    await admin.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    const q = db.getQueryInterface();
    for (const previous of [
        createAccounts,
        createGameAccounts,
        administration,
        requestListIndex,
        supportJournal,
        supportSanctions,
    ]) {
        await previous.up(q, DataTypes);
    }
    // Enough rows that a full scan and sort costs more than reading the index backwards.
    await db.query(`INSERT INTO admin_requests (request_id, fingerprint, actor, operation, target,
        outcome, created_at, updated_at)
        SELECT MD5(seq), SHA2(seq, 256), CONCAT('staff:', seq % 20),
        ELT(1 + seq % 4, 'account.inspect', 'account.ban', 'request.list', 'sanction.list'), '{}',
        '{"status":"success","code":"OK"}', '2026-12-01' + INTERVAL FLOOR(seq / 2) * 97 SECOND,
        '2026-12-01' + INTERVAL FLOOR(seq / 2) * 97 SECOND FROM seq_1_to_3000`);
    await db.query(`INSERT INTO sanctions (kind, account_id, origin, issued_by, issued_at, expires_at)
        SELECT 'mute', seq % 300, 'staff', 'staff:1', '2026-12-01' + INTERVAL FLOOR(seq / 2) * 97 SECOND,
        IF(seq % 3 = 0, NULL, '2026-12-01' + INTERVAL seq * 200 SECOND) FROM seq_1_to_3000`);
    await db.query('ANALYZE TABLE admin_requests, sanctions');
    return { db, q };
}

const STAMP = "'2026-12-01 01:00:00.000'";
// The list shapes: admin's journal across all actors and sanction.list without a filter.
const LISTS = {
    journal: `SELECT * FROM admin_requests WHERE operation IN ('account.inspect', 'account.ban',
        'request.list', 'sanction.list') ORDER BY created_at DESC, request_id DESC LIMIT 51`,
    journalPage: `SELECT * FROM admin_requests WHERE operation IN ('account.inspect', 'account.ban',
        'request.list', 'sanction.list') AND (created_at<${STAMP} OR (created_at=${STAMP} AND
        request_id<'8')) ORDER BY created_at DESC, request_id DESC LIMIT 51`,
    sanctions: 'SELECT * FROM sanctions ORDER BY issued_at DESC, id DESC LIMIT 51',
    sanctionsPage: `SELECT * FROM sanctions WHERE (issued_at<${STAMP} OR (issued_at=${STAMP} AND
        id<2000)) ORDER BY issued_at DESC, id DESC LIMIT 51`,
};
const plans = async (db) => {
    const result = {};
    for (const [name, sql] of Object.entries(LISTS)) {
        const [[plan]] = await db.query('EXPLAIN ' + sql);
        result[name] = [plan.key, /filesort/.test(plan.Extra)];
    }
    return result;
};
const indexes = async (db) => {
    const [rows] = await db.query(`SELECT TABLE_NAME AS t, INDEX_NAME AS name,
        GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS fields, MIN(NON_UNIQUE) AS non_unique
        FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME IN ('admin_requests', 'sanctions')
        GROUP BY TABLE_NAME, INDEX_NAME ORDER BY TABLE_NAME, INDEX_NAME`);
    return rows.map((index) => [index.t, index.name, index.fields, Number(index.non_unique)]);
};
const schema = async (db) => {
    const result = {};
    for (const table of ['admin_requests', 'sanctions']) {
        const [[row]] = await db.query(`SHOW CREATE TABLE ${table}`);
        result[table] = row['Create Table'];
    }
    return result;
};
const counts = async (db) =>
    (await db.query(`SELECT (SELECT COUNT(*) FROM admin_requests) AS requests,
        (SELECT COUNT(*) FROM sanctions) AS sanctions`))[0][0];

test(
    'MariaDB runs the support list indexes migration twice to the same schema and lists without a sort',
    mariadb,
    async (t) => {
        const { db, q } = await previousSchema(t);
        const rows = await counts(db);
        // Before: both lists scan the whole table and sort it.
        assert.deepEqual(await plans(db), {
            journal: [null, true],
            journalPage: [null, true],
            sanctions: [null, true],
            sanctionsPage: [null, true],
        });

        await migration.up(q, DataTypes);
        const first = await schema(db);
        await migration.up(q, DataTypes); // A second run changes nothing.
        assert.deepEqual(await schema(db), first);
        assert.deepEqual(await counts(db), rows);

        assert.deepEqual(await indexes(db), [
            ['admin_requests', 'admin_requests_actor_created_request', 'actor,created_at,request_id', 1],
            ['admin_requests', 'admin_requests_case', 'case_id,created_at', 1],
            ['admin_requests', 'admin_requests_created_request', 'created_at,request_id', 1],
            ['admin_requests', 'admin_requests_staff_member', 'staff_member_id,created_at', 1],
            ['admin_requests', 'PRIMARY', 'request_id', 0],
            ['sanctions', 'PRIMARY', 'id', 0],
            ['sanctions', 'sanctions_account', 'account_id,issued_at', 1],
            ['sanctions', 'sanctions_address', 'address', 1],
            ['sanctions', 'sanctions_case', 'case_id', 1],
            ['sanctions', 'sanctions_game_account', 'game_account_id,issued_at', 1],
            ['sanctions', 'sanctions_issued', 'issued_at,id', 1],
        ]);
        // After: both lists read their index backwards and stop at the limit.
        assert.deepEqual(await plans(db), {
            journal: ['admin_requests_created_request', false],
            journalPage: ['admin_requests_created_request', false],
            sanctions: ['sanctions_issued', false],
            sanctionsPage: ['sanctions_issued', false],
        });
    },
);

test(
    'MariaDB completes the support list indexes migration after an interruption between the indexes',
    mariadb,
    async (t) => {
        const { db, q } = await previousSchema(t);
        await db.query(CONTRACT[0]); // The first ALTER committed, then the run stopped.
        await migration.up(q, DataTypes);
        const first = await schema(db);
        assert.match(first.admin_requests, /KEY `admin_requests_created_request` \(`created_at`,`request_id`\)/);
        assert.match(first.sanctions, /KEY `sanctions_issued` \(`issued_at`,`id`\)/);
        await migration.up(q, DataTypes);
        assert.deepEqual(await schema(db), first);
    },
);
