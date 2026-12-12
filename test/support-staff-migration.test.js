'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomBytes } = require('node:crypto');
const { Sequelize, DataTypes } = require('sequelize');
const migration = require('../migrations/20261213000000-support-staff');
const createAccounts = require('../migrations/20180807123421-create-account');

// Pinned by SkyMist-Next/bgs#14; admin is written against exactly these definitions.
const CONTRACT = [
    `CREATE TABLE IF NOT EXISTS staff_roles (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
    gm_level TINYINT NOT NULL,
    operations JSON NOT NULL,
    limits JSON NOT NULL,
    created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
    CHECK (gm_level BETWEEN 0 AND 3)) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS staff_members (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(255) NOT NULL UNIQUE,
    display_name VARCHAR(64) NOT NULL,
    oidc_subject VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL UNIQUE,
    account_id BIGINT NULL UNIQUE,
    role_id BIGINT NOT NULL,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
    CONSTRAINT staff_member_role FOREIGN KEY (role_id) REFERENCES staff_roles(id),
    CONSTRAINT staff_member_account FOREIGN KEY (account_id) REFERENCES accounts(id)) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS staff_sessions (
    token_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    staff_member_id BIGINT NOT NULL,
    csrf_secret CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    created_at DATETIME(3) NOT NULL, last_seen_at DATETIME(3) NOT NULL, expires_at DATETIME(3) NOT NULL,
    KEY staff_sessions_member (staff_member_id), KEY staff_sessions_expiry (expires_at),
    CONSTRAINT staff_session_member FOREIGN KEY (staff_member_id) REFERENCES staff_members(id) ON DELETE CASCADE) ENGINE=InnoDB`,
];
const normalize = (sql) => sql.replace(/\s+/g, ' ').trim();

test('support staff migration issues exactly the contract DDL, the same on every run', async () => {
    const queries = [];
    const q = {
        sequelize: {
            query: async (sql) => {
                queries.push(sql);
                return [[], 0];
            },
        },
    };
    await migration.up(q, DataTypes);
    const first = queries.splice(0);
    await migration.up(q, DataTypes); // Resumable after committed DDL.
    assert.deepEqual(queries, first);
    assert.deepEqual(first.map(normalize), CONTRACT.map(normalize));
    await assert.rejects(migration.down(q, DataTypes), /additive.*preserved/);
});

// Opt-in only: create and remove a uniquely named database on the isolated loopback test server.
// BGS_SOCIAL_TEST_PORT=33317 node --test --test-concurrency=1 test/support-staff-migration.test.js
test(
    'MariaDB runs the support staff migration twice to the same schema with no rows',
    { skip: !process.env.BGS_SOCIAL_TEST_PORT, timeout: 30000 },
    async (t) => {
        const port = Number(process.env.BGS_SOCIAL_TEST_PORT);
        assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
        const database = 'support_staff_test_' + randomBytes(6).toString('hex');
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
        const tables = ['staff_roles', 'staff_members', 'staff_sessions'];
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
        for (const table of tables) {
            const [[{ count }]] = await db.query(
                `SELECT COUNT(*) AS count FROM ${table}`,
            );
            assert.equal(Number(count), 0);
        }

        const [columns] = await db.query(`SELECT TABLE_NAME AS t, COLUMN_NAME AS c,
            COLUMN_TYPE AS type, IS_NULLABLE AS nullable, CHARACTER_SET_NAME AS charset,
            COLLATION_NAME AS collation FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'staff\\_%'
            ORDER BY TABLE_NAME, ORDINAL_POSITION`);
        const describe = Object.fromEntries(
            columns.map((column) => [
                column.t + '.' + column.c,
                [column.type, column.nullable, column.charset, column.collation],
            ]),
        );
        const [[accountEmail]] = await db.query(`SELECT CHARACTER_SET_NAME AS charset,
            COLLATION_NAME AS collation FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'accounts' AND COLUMN_NAME = 'email'`);
        assert.deepEqual(describe, {
            'staff_members.id': ['bigint(20)', 'NO', null, null],
            'staff_members.email': [
                'varchar(255)',
                'NO',
                accountEmail.charset,
                accountEmail.collation,
            ],
            'staff_members.display_name': [
                'varchar(64)',
                'NO',
                accountEmail.charset,
                accountEmail.collation,
            ],
            'staff_members.oidc_subject': [
                'varchar(255)',
                'YES',
                'utf8mb4',
                'utf8mb4_bin',
            ],
            'staff_members.account_id': ['bigint(20)', 'YES', null, null],
            'staff_members.role_id': ['bigint(20)', 'NO', null, null],
            'staff_members.active': ['tinyint(1)', 'NO', null, null],
            'staff_members.created_at': ['datetime(3)', 'NO', null, null],
            'staff_members.updated_at': ['datetime(3)', 'NO', null, null],
            'staff_roles.id': ['bigint(20)', 'NO', null, null],
            'staff_roles.name': ['varchar(32)', 'NO', 'ascii', 'ascii_bin'],
            'staff_roles.gm_level': ['tinyint(4)', 'NO', null, null],
            'staff_roles.operations': ['longtext', 'NO', 'utf8mb4', 'utf8mb4_bin'],
            'staff_roles.limits': ['longtext', 'NO', 'utf8mb4', 'utf8mb4_bin'],
            'staff_roles.created_at': ['datetime(3)', 'NO', null, null],
            'staff_roles.updated_at': ['datetime(3)', 'NO', null, null],
            'staff_sessions.token_digest': ['char(64)', 'NO', 'ascii', 'ascii_bin'],
            'staff_sessions.staff_member_id': ['bigint(20)', 'NO', null, null],
            'staff_sessions.csrf_secret': ['char(64)', 'NO', 'ascii', 'ascii_bin'],
            'staff_sessions.created_at': ['datetime(3)', 'NO', null, null],
            'staff_sessions.last_seen_at': ['datetime(3)', 'NO', null, null],
            'staff_sessions.expires_at': ['datetime(3)', 'NO', null, null],
        });
        assert.match(first.staff_members, /`active` tinyint\(1\) NOT NULL DEFAULT 1/);
        assert.match(first.staff_sessions, /PRIMARY KEY \(`token_digest`\)/);
        assert.match(first.staff_sessions, /KEY `staff_sessions_member` \(`staff_member_id`\)/);
        assert.match(first.staff_sessions, /KEY `staff_sessions_expiry` \(`expires_at`\)/);
        assert.match(
            first.staff_sessions,
            /CONSTRAINT `staff_session_member` FOREIGN KEY \(`staff_member_id`\) REFERENCES `staff_members` \(`id`\) ON DELETE CASCADE/,
        );
        assert.match(
            first.staff_members,
            /CONSTRAINT `staff_member_role` FOREIGN KEY \(`role_id`\) REFERENCES `staff_roles` \(`id`\),?\n/,
        );
        assert.match(
            first.staff_members,
            /CONSTRAINT `staff_member_account` FOREIGN KEY \(`account_id`\) REFERENCES `accounts` \(`id`\),?\n/,
        );
        for (const table of tables) {
            assert.match(first[table], /ENGINE=InnoDB/);
        }

        // Constraints behave as the contract says.
        const now = "'2026-12-13 00:00:00.000'";
        const role = (name, level) =>
            db.query(`INSERT INTO staff_roles (name, gm_level, operations, limits, created_at, updated_at)
                VALUES ('${name}', ${level}, '[]', '{}', ${now}, ${now})`);
        await role('gm', 3);
        await assert.rejects(role('over', 4));
        await assert.rejects(role('under', -1));
        await assert.rejects(role('gm', 0), { name: 'SequelizeUniqueConstraintError' });
        await role('GM', 1); // ascii_bin: names are case-sensitive.
        const [[{ id: roleId }]] = await db.query(
            "SELECT CAST(id AS CHAR) AS id FROM staff_roles WHERE name = 'gm'",
        );
        const member = (email, subject, accountId, roleRef = roleId) =>
            db.query(
                `INSERT INTO staff_members (email, display_name, oidc_subject, account_id, role_id, created_at, updated_at)
                VALUES (?, 'Staff', ?, ?, ?, ${now}, ${now})`,
                { replacements: [email, subject, accountId, roleRef] },
            );
        await member('first@example.test', null, null);
        await member('second@example.test', null, null); // Many unbound subjects.
        await assert.rejects(member('third@example.test', null, '9007199254740993'), {
            name: 'SequelizeForeignKeyConstraintError',
        });
        await assert.rejects(member('fourth@example.test', null, null, '9007199254740993'), {
            name: 'SequelizeForeignKeyConstraintError',
        });
        await member('fifth@example.test', 'Subject', null);
        await member('sixth@example.test', 'subject', null); // utf8mb4_bin subjects.
        await assert.rejects(member('seventh@example.test', 'Subject', null), {
            name: 'SequelizeUniqueConstraintError',
        });
        await assert.rejects(member('FIRST@example.test', null, null), {
            name: 'SequelizeUniqueConstraintError',
        });
        const [[{ id: memberId, active }]] = await db.query(
            "SELECT CAST(id AS CHAR) AS id, active FROM staff_members WHERE email = 'first@example.test'",
        );
        assert.equal(active, 1);
        await db.query(
            `INSERT INTO staff_sessions (token_digest, staff_member_id, csrf_secret, created_at, last_seen_at, expires_at)
            VALUES (?, ?, ?, ${now}, ${now}, ${now})`,
            { replacements: ['a'.repeat(64), memberId, 'b'.repeat(64)] },
        );
        await db.query('DELETE FROM staff_members WHERE id = ?', {
            replacements: [memberId],
        });
        const [sessions] = await db.query('SELECT token_digest FROM staff_sessions');
        assert.deepEqual(sessions, []);
    },
);
