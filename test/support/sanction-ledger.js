'use strict';
// Helpers for the opt-in MariaDB tests of the sanction import (SkyMist-Next/bgs#21): a disposable
// database with the tables the import reads and writes.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Sequelize, DataTypes } = require('sequelize');
const mysql = require('mysql2/promise');

const PREREQUISITES = [
    '20180807123421-create-account',
    '20180807124823-create-game-account',
    '20180807151827-add-account-id',
    '20261102000000-administration',
    '20261103000005-game-account-options',
    '20261213000002-support-sanctions',
    '20261214000000-support-list-indexes',
];

function testPort() {
    const port = Number(process.env.BGS_SOCIAL_TEST_PORT);
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
    return port;
}

// A uniquely named database on the isolated loopback test server, dropped after the test.
// `db` is a Sequelize instance whose session time zone is `timezone`; `connect()` opens a plain
// mysql2 connection to the same database.
async function createDatabase(t, { prefix = 'sanction_import_test_', timezone = '+00:00' } = {}) {
    const port = testPort();
    const database = prefix + randomBytes(6).toString('hex');
    const options = {
        host: '127.0.0.1',
        port,
        dialect: 'mysql',
        logging: false,
        dialectOptions: { supportBigNumbers: true, bigNumberStrings: true, charset: 'utf8mb4' },
    };
    const root = new Sequelize('', 'root', '', options);
    const db = new Sequelize(database, 'root', '', { ...options, timezone });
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
    await root.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    const q = db.getQueryInterface();
    for (const name of PREREQUISITES) {
        await require('../../migrations/' + name).up(q, DataTypes);
    }
    const connect = async () => {
        const connection = await mysql.createConnection({
            host: '127.0.0.1',
            port,
            user: 'root',
            database,
            dateStrings: true,
            supportBigNumbers: true,
            bigNumberStrings: true,
            charset: 'utf8mb4',
        });
        connections.push(connection);
        return connection;
    };
    return { db, q, database, connect };
}

// Naive UTC text with milliseconds, as Sequelize and admin store datetimes.
const utc = (millis) => new Date(millis).toISOString().replace('T', ' ').replace('Z', '');

const insertAccount = (db, id, banned, expires, reason) =>
    db.query(
        `INSERT INTO accounts (id, email, hash, battle_tag, banned, suspended,
            ban_expires_at, ban_reason, created_at, updated_at)
        VALUES (?, ?, 'x', ?, ?, 0, ?, ?, '2026-01-01', '2026-01-01')`,
        { replacements: [id, `a${id}@example.test`, `A${id}#1`, banned, expires, reason] },
    );
const insertGameAccount = (db, id, parent, banned, expires, reason) =>
    db.query(
        `INSERT INTO game_accounts (id, account_id, region, program, display_name,
            banned, suspended, ban_expires_at, ban_reason, created_at, updated_at)
        VALUES (?, ?, 1, 'WoW', 'WoW1', ?, 0, ?, ?, '2026-01-01', '2026-01-01')`,
        { replacements: [id, parent, banned, expires, reason] },
    );
const insertOptions = (db, id, value) =>
    db.query('INSERT INTO game_account_options (game_account_id, options) VALUES (?, ?)', {
        replacements: [id, typeof value === 'string' ? value : JSON.stringify(value)],
    });
const insertIPBan = (db, address, expires, reason, created) =>
    db.query(
        `INSERT INTO ip_bans (address, expires_at, reason, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)`,
        { replacements: [address, expires, reason, created, created] },
    );

const LEDGER = `SELECT CAST(id AS CHAR) AS id, kind, CAST(account_id AS CHAR) AS account_id,
    CAST(game_account_id AS CHAR) AS game_account_id, address, realm_uid,
    CAST(character_id AS CHAR) AS character_id, reason, CAST(case_id AS CHAR) AS case_id, origin,
    issued_by, issued_request_id, CAST(issued_at AS CHAR) AS issued_at,
    CAST(expires_at AS CHAR) AS expires_at, CAST(lifted_at AS CHAR) AS lifted_at, lifted_by,
    lifted_request_id, lift_reason, CAST(replaced_by AS CHAR) AS replaced_by
    FROM sanctions ORDER BY sanctions.id`;
const ledger = async (db) => (await db.query(LEDGER))[0];

module.exports = {
    PREREQUISITES,
    createDatabase,
    utc,
    insertAccount,
    insertGameAccount,
    insertOptions,
    insertIPBan,
    ledger,
};
