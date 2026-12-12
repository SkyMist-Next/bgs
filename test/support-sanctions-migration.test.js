'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomBytes } = require('node:crypto');
const { Sequelize, DataTypes } = require('sequelize');
const migration = require('../migrations/20261213000002-support-sanctions');

// Pinned by SkyMist-Next/bgs#16; admin is written against exactly this definition.
const CONTRACT = `CREATE TABLE IF NOT EXISTS sanctions (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    kind VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    account_id BIGINT NULL,
    game_account_id BIGINT NULL,
    address VARCHAR(45) CHARACTER SET ascii COLLATE ascii_bin NULL,
    realm_uid VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
    character_id BIGINT UNSIGNED NULL,
    reason VARCHAR(1024) NOT NULL DEFAULT '',
    case_id BIGINT NULL,
    origin VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    issued_by VARCHAR(128) NOT NULL,
    issued_request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
    issued_at DATETIME(3) NOT NULL,
    expires_at DATETIME(3) NULL,
    lifted_at DATETIME(3) NULL,
    lifted_by VARCHAR(128) NULL,
    lifted_request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
    lift_reason VARCHAR(1024) NULL,
    replaced_by BIGINT NULL,
    KEY sanctions_account (account_id, issued_at), KEY sanctions_game_account (game_account_id, issued_at),
    KEY sanctions_address (address), KEY sanctions_case (case_id),
    CHECK (kind IN ('account-ban','game-account-ban','ip-ban','character-ban','mute','warning')),
    CHECK (origin IN ('staff','token','warden','import'))) ENGINE=InnoDB;`;
const normalize = (sql) => sql.replace(/\s+/g, ' ').replace(/;$/, '').trim();

test('support sanctions migration issues exactly the contract DDL, the same on every run', async () => {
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
    // The table only: importing active bans and mutes is SkyMist-Next/bgs#21.
    assert.deepEqual(first.map(normalize), [normalize(CONTRACT)]);
    await assert.rejects(migration.down(q, DataTypes), /additive.*preserved/);
});

// Opt-in only: create and remove a uniquely named database on the isolated loopback test server.
// BGS_SOCIAL_TEST_PORT=33317 node --test --test-concurrency=1 test/support-sanctions-migration.test.js
test(
    'MariaDB runs the support sanctions migration twice to the same schema with no rows',
    { skip: !process.env.BGS_SOCIAL_TEST_PORT, timeout: 30000 },
    async (t) => {
        const port = Number(process.env.BGS_SOCIAL_TEST_PORT);
        assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
        const database = 'support_sanctions_test_' + randomBytes(6).toString('hex');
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
        const schema = async () =>
            (await db.query('SHOW CREATE TABLE sanctions'))[0][0]['Create Table'];
        const rows = async () =>
            Number((await db.query('SELECT COUNT(*) AS count FROM sanctions'))[0][0].count);

        await migration.up(q, DataTypes);
        const firstSchema = await schema();
        assert.equal(await rows(), 0);
        await migration.up(q, DataTypes); // A second run changes nothing.
        assert.equal(await schema(), firstSchema);
        assert.equal(await rows(), 0);

        const [columns] = await db.query(`SELECT COLUMN_NAME AS c, COLUMN_TYPE AS type,
            IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, CHARACTER_SET_NAME AS charset,
            COLLATION_NAME AS collation FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sanctions' ORDER BY ORDINAL_POSITION`);
        const text = ['utf8mb4', 'utf8mb4_unicode_ci'],
            ascii = ['ascii', 'ascii_bin'],
            none = [null, null];
        assert.deepEqual(
            columns.map((column) => [
                column.c,
                column.type,
                column.nullable,
                column.dflt,
                column.charset,
                column.collation,
            ]),
            [
                ['id', 'bigint(20)', 'NO', null, ...none],
                ['kind', 'varchar(16)', 'NO', null, ...ascii],
                ['account_id', 'bigint(20)', 'YES', 'NULL', ...none],
                ['game_account_id', 'bigint(20)', 'YES', 'NULL', ...none],
                ['address', 'varchar(45)', 'YES', 'NULL', ...ascii],
                ['realm_uid', 'varchar(36)', 'NO', "''", ...ascii],
                ['character_id', 'bigint(20) unsigned', 'YES', 'NULL', ...none],
                ['reason', 'varchar(1024)', 'NO', "''", ...text],
                ['case_id', 'bigint(20)', 'YES', 'NULL', ...none],
                ['origin', 'varchar(8)', 'NO', null, ...ascii],
                ['issued_by', 'varchar(128)', 'NO', null, ...text],
                ['issued_request_id', 'varchar(64)', 'YES', 'NULL', ...ascii],
                ['issued_at', 'datetime(3)', 'NO', null, ...none],
                ['expires_at', 'datetime(3)', 'YES', 'NULL', ...none],
                ['lifted_at', 'datetime(3)', 'YES', 'NULL', ...none],
                ['lifted_by', 'varchar(128)', 'YES', 'NULL', ...text],
                ['lifted_request_id', 'varchar(64)', 'YES', 'NULL', ...ascii],
                ['lift_reason', 'varchar(1024)', 'YES', 'NULL', ...text],
                ['replaced_by', 'bigint(20)', 'YES', 'NULL', ...none],
            ],
        );
        assert.match(firstSchema, /PRIMARY KEY \(`id`\)/);
        assert.match(firstSchema, /KEY `sanctions_account` \(`account_id`,`issued_at`\)/);
        assert.match(firstSchema, /KEY `sanctions_game_account` \(`game_account_id`,`issued_at`\)/);
        assert.match(firstSchema, /KEY `sanctions_address` \(`address`\)/);
        assert.match(firstSchema, /KEY `sanctions_case` \(`case_id`\)/);
        assert.match(firstSchema, /ENGINE=InnoDB/);

        // The CHECK constraints reject an unknown kind or origin.
        const sanction = (kind, origin) =>
            db.query(
                `INSERT INTO sanctions (kind, account_id, origin, issued_by, issued_at)
                VALUES (?, 1, ?, 'staff:1', '2026-12-13 00:00:00.000')`,
                { replacements: [kind, origin] },
            );
        await sanction('warning', 'staff');
        await assert.rejects(sanction('ban', 'staff'), /CONSTRAINT/);
        await assert.rejects(sanction('Mute', 'staff'), /CONSTRAINT/); // ascii_bin.
        await assert.rejects(sanction('mute', 'admin'), /CONSTRAINT/);
        assert.equal(await rows(), 1);
    },
);
