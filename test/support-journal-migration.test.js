'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomBytes } = require('node:crypto');
const { Sequelize, DataTypes } = require('sequelize');
const migration = require('../migrations/20261213000001-support-journal');
const createAccounts = require('../migrations/20180807123421-create-account');
const createGameAccounts = require('../migrations/20180807124823-create-game-account');
const administration = require('../migrations/20261102000000-administration');
const requestListIndex = require('../migrations/20261108000000-admin-request-list-index');

// Pinned by SkyMist-Next/bgs#15; admin is written against exactly these columns.
const CONTRACT = [
    `ALTER TABLE admin_requests ADD COLUMN staff_member_id BIGINT NULL,
    ADD COLUMN case_id BIGINT NULL, ADD COLUMN reason VARCHAR(1024) NULL, ADD COLUMN arguments JSON NULL`,
    `ALTER TABLE admin_requests ADD INDEX admin_requests_staff_member (staff_member_id, created_at),
    ADD INDEX admin_requests_case (case_id, created_at)`,
    `ALTER TABLE admin_audit ADD COLUMN staff_member_id BIGINT NULL,
    ADD COLUMN case_id BIGINT NULL, ADD COLUMN reason VARCHAR(1024) NULL`,
    `ALTER TABLE admin_audit ADD INDEX admin_audit_staff_member (staff_member_id, created_at),
    ADD INDEX admin_audit_case (case_id, created_at)`,
];
const normalize = (sql) => sql.replace(/\s+/g, ' ').trim();

// Records DDL and reports what it added as present, like a database whose DDL committed.
function recordingFake(present = {}) {
    const state = {
        admin_requests: { columns: new Set(), indexes: new Set(['PRIMARY']) },
        admin_audit: { columns: new Set(), indexes: new Set(['PRIMARY']) },
    };
    for (const [table, { columns = [], indexes = [] }] of Object.entries(present)) {
        columns.forEach((name) => state[table].columns.add(name));
        indexes.forEach((name) => state[table].indexes.add(name));
    }
    const queries = [];
    return {
        queries,
        q: {
            describeTable: async (table) =>
                Object.fromEntries([...state[table].columns].map((name) => [name, {}])),
            showIndex: async (table) => [...state[table].indexes].map((name) => ({ name })),
            sequelize: {
                query: async (sql) => {
                    queries.push(sql);
                    const table = state[/^ALTER TABLE (\w+) /.exec(sql)[1]];
                    for (const [, name] of sql.matchAll(/ADD COLUMN (\w+)/g)) {
                        table.columns.add(name);
                    }
                    for (const [, name] of sql.matchAll(/ADD INDEX (\w+)/g)) {
                        table.indexes.add(name);
                    }
                    return [[], 0];
                },
            },
        },
    };
}

test('support journal migration issues exactly the contract DDL once, then nothing', async () => {
    const { q, queries } = recordingFake();
    await migration.up(q, DataTypes);
    assert.deepEqual(queries.splice(0).map(normalize), CONTRACT.map(normalize));
    await migration.up(q, DataTypes); // Everything is present: a rerun issues no DDL.
    assert.deepEqual(queries, []);
    await assert.rejects(migration.down(q, DataTypes), /additive.*preserved/);
});

test('support journal migration resumes after an interruption without repeating DDL', async () => {
    const { q, queries } = recordingFake({
        admin_requests: {
            columns: ['staff_member_id', 'case_id', 'reason', 'arguments'],
            indexes: ['admin_requests_staff_member'],
        },
        admin_audit: { columns: ['staff_member_id'] },
    });
    await migration.up(q, DataTypes);
    assert.deepEqual(queries.map(normalize), [
        'ALTER TABLE admin_requests ADD INDEX admin_requests_case (case_id, created_at)',
        'ALTER TABLE admin_audit ADD COLUMN case_id BIGINT NULL, ADD COLUMN reason VARCHAR(1024) NULL',
        normalize(CONTRACT[3]),
    ]);
});

// Opt-in only: create and remove a uniquely named database on the isolated loopback test server.
// BGS_SOCIAL_TEST_PORT=33317 node --test --test-concurrency=1 test/support-journal-migration.test.js
test(
    'MariaDB runs the support journal migration twice to the same schema and keeps existing rows',
    { skip: !process.env.BGS_SOCIAL_TEST_PORT, timeout: 30000 },
    async (t) => {
        const port = Number(process.env.BGS_SOCIAL_TEST_PORT);
        assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
        const database = 'support_journal_test_' + randomBytes(6).toString('hex');
        const options = {
            host: '127.0.0.1',
            port,
            dialect: 'mysql',
            logging: false,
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
        const q = db.getQueryInterface();
        await createAccounts.up(q, DataTypes);
        await createGameAccounts.up(q, DataTypes);
        await administration.up(q, DataTypes);
        await requestListIndex.up(q, DataTypes);

        // Rows written before the migration, as the live journal has them.
        const now = "'2026-12-13 00:00:00.000'";
        await db.query(`INSERT INTO admin_requests (request_id, fingerprint, actor, operation, target,
            outcome, created_at, updated_at) VALUES ('before', '${'f'.repeat(64)}', 'token',
            'account.ban', '{}', NULL, ${now}, ${now})`);
        await db.query(`INSERT INTO admin_audit (request_id, actor, operation, target, status, code,
            created_at, completed_at) VALUES ('before', 'token', 'account.ban', '{}', 'ok', 'done',
            ${now}, ${now})`);

        const tables = ['admin_requests', 'admin_audit'];
        const schema = async () => {
            const result = {};
            for (const table of tables) {
                const [[row]] = await db.query(`SHOW CREATE TABLE ${table}`);
                result[table] = row['Create Table'];
            }
            return result;
        };
        await migration.up(q, DataTypes);
        const first = await schema();
        await migration.up(q, DataTypes); // Resumable after committed DDL.
        assert.deepEqual(await schema(), first);

        const [columns] = await db.query(`SELECT TABLE_NAME AS t, COLUMN_NAME AS c,
            COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt
            FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME IN ('admin_requests', 'admin_audit')
            AND COLUMN_NAME IN ('staff_member_id', 'case_id', 'reason', 'arguments')
            ORDER BY TABLE_NAME, COLUMN_NAME`);
        assert.deepEqual(
            Object.fromEntries(
                columns.map((column) => [
                    column.t + '.' + column.c,
                    [column.type, column.nullable, column.dflt],
                ]),
            ),
            {
                'admin_audit.case_id': ['bigint(20)', 'YES', 'NULL'],
                'admin_audit.reason': ['varchar(1024)', 'YES', 'NULL'],
                'admin_audit.staff_member_id': ['bigint(20)', 'YES', 'NULL'],
                'admin_requests.arguments': ['longtext', 'YES', 'NULL'],
                'admin_requests.case_id': ['bigint(20)', 'YES', 'NULL'],
                'admin_requests.reason': ['varchar(1024)', 'YES', 'NULL'],
                'admin_requests.staff_member_id': ['bigint(20)', 'YES', 'NULL'],
            },
        );
        // MariaDB's JSON is LONGTEXT with a json_valid check.
        assert.match(first.admin_requests, /CHECK \(json_valid\(`arguments`\)\)/);

        const [indexes] = await db.query(`SELECT TABLE_NAME AS t, INDEX_NAME AS name,
            GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS fields, MIN(NON_UNIQUE) AS non_unique
            FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME IN ('admin_requests', 'admin_audit')
            GROUP BY TABLE_NAME, INDEX_NAME ORDER BY TABLE_NAME, INDEX_NAME`);
        assert.deepEqual(
            indexes.map((index) => [index.t, index.name, index.fields, Number(index.non_unique)]),
            [
                ['admin_audit', 'admin_audit_case', 'case_id,created_at', 1],
                ['admin_audit', 'admin_audit_staff_member', 'staff_member_id,created_at', 1],
                ['admin_audit', 'PRIMARY', 'id', 0],
                ['admin_requests', 'admin_requests_actor_created_request', 'actor,created_at,request_id', 1],
                ['admin_requests', 'admin_requests_case', 'case_id,created_at', 1],
                ['admin_requests', 'admin_requests_staff_member', 'staff_member_id,created_at', 1],
                ['admin_requests', 'PRIMARY', 'request_id', 0],
            ],
        );
        for (const table of tables) {
            assert.doesNotMatch(first[table], /FOREIGN KEY/);
        }

        // Existing rows read NULL in every new column.
        const [[request]] = await db.query(`SELECT staff_member_id, case_id, reason, arguments
            FROM admin_requests WHERE request_id = 'before'`);
        assert.deepEqual({ ...request }, {
            staff_member_id: null,
            case_id: null,
            reason: null,
            arguments: null,
        });
        const [[audit]] = await db.query(`SELECT staff_member_id, case_id, reason
            FROM admin_audit WHERE request_id = 'before'`);
        assert.deepEqual({ ...audit }, { staff_member_id: null, case_id: null, reason: null });

        // Rows written the old way still insert; new rows carry the context, 64-bit ids intact.
        await db.query(`INSERT INTO admin_audit (request_id, actor, operation, target, status, code,
            created_at, completed_at) VALUES ('old-shape', 'token', 'account.ban', '{}', 'ok', 'done',
            ${now}, ${now})`);
        await db.query(
            `INSERT INTO admin_requests (request_id, fingerprint, actor, operation, target, created_at,
            updated_at, staff_member_id, case_id, reason, arguments)
            VALUES ('after', ?, 'staff', 'account.ban', '{}', ${now}, ${now}, ?, ?, ?, ?)`,
            {
                replacements: [
                    'e'.repeat(64),
                    '9007199254740993',
                    '9007199254740995',
                    'r'.repeat(1024),
                    '{"days":3}',
                ],
            },
        );
        const [[after]] = await db.query(`SELECT CAST(staff_member_id AS CHAR) AS staff,
            CAST(case_id AS CHAR) AS kase, CHAR_LENGTH(reason) AS length, JSON_VALUE(arguments, '$.days') AS days
            FROM admin_requests WHERE request_id = 'after'`);
        assert.deepEqual(
            [after.staff, after.kase, Number(after.length), after.days],
            ['9007199254740993', '9007199254740995', 1024, '3'],
        );
        await assert.rejects(
            db.query('UPDATE admin_requests SET arguments = ? WHERE request_id = ?', {
                replacements: ['not json', 'after'],
            }),
        );
        await assert.rejects(
            db.query('UPDATE admin_requests SET reason = ? WHERE request_id = ?', {
                replacements: ['r'.repeat(1025), 'after'],
            }),
        );
    },
);
