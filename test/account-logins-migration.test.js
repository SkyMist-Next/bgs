'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomBytes } = require('node:crypto');
const { Sequelize, DataTypes } = require('sequelize');
const migration = require('../migrations/20261213000003-account-logins');

// Pinned by SkyMist-Next/bgs#17; admin reads exactly this definition.
const CONTRACT = `CREATE TABLE IF NOT EXISTS account_logins (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    event VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    account_id BIGINT NOT NULL,
    game_account_id BIGINT NULL,
    realm_uid VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
    address VARCHAR(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    build INT UNSIGNED NULL,
    created_at DATETIME(3) NOT NULL,
    KEY account_logins_account (account_id, created_at),
    KEY account_logins_address (address, created_at),
    KEY account_logins_created (created_at),
    CHECK (event IN ('client','web','join'))) ENGINE=InnoDB;`;
const normalize = (sql) => sql.replace(/\s+/g, ' ').replace(/;$/, '').trim();

test('account logins migration issues exactly the contract DDL, the same on every run', async () => {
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
    assert.deepEqual(first.map(normalize), [normalize(CONTRACT)]);
    await assert.rejects(migration.down(q, DataTypes), /additive.*preserved/);
});

// Opt-in only: create and remove a uniquely named database on the isolated loopback test server.
// BGS_SOCIAL_TEST_PORT=33323 node --test --test-concurrency=1 test/account-logins-migration.test.js
test(
    'MariaDB runs the account logins migration twice to the same schema with no rows',
    { skip: !process.env.BGS_SOCIAL_TEST_PORT, timeout: 30000 },
    async (t) => {
        const port = Number(process.env.BGS_SOCIAL_TEST_PORT);
        assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
        const database = 'account_logins_test_' + randomBytes(6).toString('hex');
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
        const schema = async () => {
            const [[row]] = await db.query('SHOW CREATE TABLE account_logins');
            return row['Create Table'];
        };
        await migration.up(q, DataTypes);
        const first = await schema();
        await migration.up(q, DataTypes); // Resumable after committed DDL.
        assert.equal(await schema(), first);
        const [[{ count }]] = await db.query(
            'SELECT COUNT(*) AS count FROM account_logins',
        );
        assert.equal(Number(count), 0);

        const [columns] = await db.query(`SELECT COLUMN_NAME AS c, COLUMN_TYPE AS type,
            IS_NULLABLE AS nullable, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation,
            EXTRA AS extra FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'account_logins'
            ORDER BY ORDINAL_POSITION`);
        assert.deepEqual(
            columns.map((column) => [
                column.c,
                column.type,
                column.nullable,
                column.charset,
                column.collation,
                column.extra,
            ]),
            [
                ['id', 'bigint(20)', 'NO', null, null, 'auto_increment'],
                ['event', 'varchar(8)', 'NO', 'ascii', 'ascii_bin', ''],
                ['account_id', 'bigint(20)', 'NO', null, null, ''],
                ['game_account_id', 'bigint(20)', 'YES', null, null, ''],
                ['realm_uid', 'varchar(36)', 'YES', 'ascii', 'ascii_bin', ''],
                ['address', 'varchar(45)', 'NO', 'ascii', 'ascii_bin', ''],
                ['build', 'int(10) unsigned', 'YES', null, null, ''],
                ['created_at', 'datetime(3)', 'NO', null, null, ''],
            ],
        );
        const [indexes] = await db.query(`SELECT INDEX_NAME AS name,
            GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS columns, NON_UNIQUE AS nonUnique
            FROM information_schema.STATISTICS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'account_logins'
            GROUP BY INDEX_NAME, NON_UNIQUE ORDER BY INDEX_NAME`);
        assert.deepEqual(
            indexes.map((index) => [index.name, index.columns, Number(index.nonUnique)]),
            [
                ['account_logins_account', 'account_id,created_at', 1],
                ['account_logins_address', 'address,created_at', 1],
                ['account_logins_created', 'created_at', 1],
                ['PRIMARY', 'id', 0],
            ],
        );
        assert.doesNotMatch(first, /FOREIGN KEY/);
        assert.match(first, /ENGINE=InnoDB/);

        // The event check behaves as the contract says.
        const insert = (event) =>
            db.query(
                `INSERT INTO account_logins (event, account_id, address, created_at)
                VALUES (?, 9007199254740993, '192.0.2.1', '2026-12-13 00:00:00.123')`,
                { replacements: [event] },
            );
        for (const event of ['client', 'web', 'join']) {
            await insert(event);
        }
        for (const event of ['CLIENT', 'other', '']) {
            await assert.rejects(insert(event));
        }
        const [rows] = await db.query(
            'SELECT event, CAST(account_id AS CHAR) AS account, created_at FROM account_logins ORDER BY id',
        );
        assert.deepEqual(
            rows.map((row) => row.event),
            ['client', 'web', 'join'],
        );
        assert.equal(rows[0].account, '9007199254740993');
    },
);
