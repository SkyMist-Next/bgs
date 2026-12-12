'use strict';
// Helpers for the opt-in MariaDB tests of the sanction import (SkyMist-Next/bgs#21): a disposable
// database with the tables the import reads and writes, and admin's sanction transaction.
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
// mysql2 connection to the same database, for admin's side of a race.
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

// --- admin's side -------------------------------------------------------------------------------
// A transcription of Database.sanction and skymist_admin/sanctions.py (admin main 02c29f3; the
// same files on spec-4-support 5c64b37) for ban, unban, mute and unmute: the session settings of
// Database.transaction, the subject lock, the plain reads after it, the enforced write, the ledger
// insert, the guarded and counted close, and the retry of Database.execute (four attempts on a
// deadlock or a stale close; anything else, such as a lock wait timeout, fails the request). The
// journal row admin locks first is left out: the import never touches admin_requests.
class StaleRead extends Error {}
const ADMIN_ACTIVE =
    '(replaced_by IS NULL AND lifted_at IS NULL AND (expires_at IS NULL OR expires_at>?))';
const SUBJECT = {
    'account-ban': 'account_id',
    'game-account-ban': 'game_account_id',
    'ip-ban': 'address',
    mute: 'game_account_id',
};
const KIND = { account: 'account-ban', 'game-account': 'game-account-ban', ip: 'ip-ban' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function lockSubject(c, target) {
    if (target.kind === 'ip') {
        const [rows] = await c.query(
            'SELECT id,address,expires_at,reason FROM ip_bans WHERE address=? FOR UPDATE',
            [target.address],
        );
        return rows[0] ?? null;
    }
    if (target.kind === 'game-account') {
        await c.query('SELECT id FROM accounts WHERE id=? FOR UPDATE', [target.parent_id]);
        const [rows] = await c.query(
            'SELECT id,account_id,banned,ban_expires_at FROM game_accounts WHERE id=? FOR UPDATE',
            [target.id],
        );
        assert.ok(rows[0], 'NOT_FOUND');
        return rows[0];
    }
    const [rows] = await c.query(
        'SELECT id,banned,ban_expires_at FROM accounts WHERE id=? FOR UPDATE',
        [target.id],
    );
    assert.ok(rows[0], 'NOT_FOUND');
    return rows[0];
}

async function sanctionOnce(c, request, hooks) {
    const { operation, target, args = {} } = request;
    const kind = ['mute', 'unmute'].includes(operation) ? 'mute' : KIND[target.kind];
    const nowMillis = Date.now();
    const now = utc(nowMillis);
    const issuing = ['ban', 'mute'].includes(operation);
    await c.query('BEGIN');
    await lockSubject(c, target);
    await hooks.afterLock?.();
    let stored = null;
    if (kind === 'mute') {
        const [rows] = await c.query(
            'SELECT options FROM game_account_options WHERE game_account_id=?',
            [target.id],
        );
        const value = rows[0]?.options;
        // mysql2 decodes MariaDB's JSON type; Python reads the text.
        stored = value === undefined ? null : typeof value === 'string' ? JSON.parse(value) : value;
    }
    let expires = null;
    if (operation === 'ban' && args.expiresInSeconds) {
        // The account columns keep whole seconds, ip_bans milliseconds.
        const at = nowMillis + args.expiresInSeconds * 1000;
        expires = utc(kind === 'ip-ban' ? at : Math.floor(at / 1000) * 1000);
    }
    const reason = args.reason ?? '';
    if (kind === 'mute') {
        const until = operation === 'mute' ? Math.floor(nowMillis / 1000) + args.expiresInSeconds : 0;
        if (operation === 'mute') {
            expires = utc(until * 1000);
        }
        const value = JSON.stringify({
            ...(stored ?? {}),
            mute_until: until,
            mute_reason: operation === 'mute' ? reason : '',
        });
        if (stored) {
            await c.query('UPDATE game_account_options SET options=? WHERE game_account_id=?', [
                value,
                target.id,
            ]);
        } else {
            await c.query(
                'INSERT INTO game_account_options(game_account_id,options) VALUES(?,?)',
                [target.id, value],
            );
        }
    } else if (kind === 'ip-ban') {
        if (operation === 'ban') {
            await c.query(
                `INSERT INTO ip_bans (address,expires_at,reason,created_at,updated_at) VALUES (?,?,?,?,?)
                ON DUPLICATE KEY UPDATE expires_at=VALUES(expires_at),reason=VALUES(reason),updated_at=VALUES(updated_at)`,
                [target.address, expires, reason, now, now],
            );
            // Database.ip_ban: the output read, a plain read.
            await c.query('SELECT * FROM ip_bans WHERE address=?', [target.address]);
        } else {
            await c.query('DELETE FROM ip_bans WHERE address=?', [target.address]);
        }
    } else {
        const table = kind === 'account-ban' ? 'accounts' : 'game_accounts';
        await c.query(
            `UPDATE ${table} SET banned=?,ban_expires_at=?,ban_reason=?,updated_at=? WHERE id=?`,
            [operation === 'ban', expires, args.reason ?? null, now, target.id],
        );
    }
    await hooks.beforeLedger?.();
    // sanctions.record
    const where =
        kind === 'ip-ban'
            ? { account_id: null, game_account_id: null, address: target.address }
            : kind === 'account-ban'
                ? { account_id: target.id, game_account_id: null, address: null }
                : { account_id: target.parent_id, game_account_id: target.id, address: null };
    const column = SUBJECT[kind];
    const [active] = await c.query(
        `SELECT id FROM sanctions WHERE kind=? AND ${column}=? AND ${ADMIN_ACTIVE}`,
        [kind, where[column], now],
    );
    const ids = active.map((row) => row.id);
    const close = async (assignments, values) => {
        if (!ids.length) {
            return;
        }
        const [result] = await c.query(
            `UPDATE sanctions SET ${assignments} WHERE id IN (${ids.map(() => '?').join(',')})
            AND replaced_by IS NULL AND lifted_at IS NULL`,
            [...values, ...ids],
        );
        if (result.affectedRows !== ids.length) {
            throw new StaleRead();
        }
    };
    let entry = null;
    if (issuing) {
        const [result] = await c.query(
            `INSERT INTO sanctions (kind,account_id,game_account_id,address,reason,case_id,origin,issued_by,
            issued_request_id,issued_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
            [
                kind,
                where.account_id,
                where.game_account_id,
                where.address,
                reason,
                null,
                'staff',
                'staff:1',
                request.requestId,
                now,
                expires,
            ],
        );
        entry = String(result.insertId);
        await close('replaced_by=?', [entry]);
    } else {
        await close('lifted_at=?,lifted_by=?,lifted_request_id=?,lift_reason=?', [
            now,
            'staff:1',
            request.requestId,
            null,
        ]);
    }
    await hooks.beforeCommit?.();
    await c.query('COMMIT');
    return { entry, closed: ids.map(String) };
}

// Returns { status: 'ok' | 'failed', attempts, entry, closed, errno }.
async function adminSanction(c, request, hooks = {}) {
    await c.query("SET time_zone = '+00:00'");
    await c.query('SET SESSION innodb_lock_wait_timeout = 2');
    const errors = [];
    for (let attempt = 0; attempt < 4; attempt++) {
        try {
            const done = await sanctionOnce(c, request, attempt === 0 ? hooks : {});
            return { status: 'ok', attempts: attempt + 1, errors, ...done };
        } catch (error) {
            await c.query('ROLLBACK');
            const retry = error instanceof StaleRead || error.errno === 1213;
            errors.push(error instanceof StaleRead ? 'stale' : error.errno);
            if (!retry || attempt === 3) {
                return { status: 'failed', attempts: attempt + 1, errors, errno: error.errno };
            }
            await sleep(20 * (attempt + 1));
        }
    }
    throw new Error('unreachable');
}

// Waits until the transaction of the given connection id is in LOCK WAIT; returns what it waits for,
// or null when it does not wait within `timeout` ms.
async function lockWait(poller, threadId, timeout = 3000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const id = typeof threadId === 'function' ? threadId() : threadId;
        if (id !== undefined) {
            const [rows] = await poller.query(
                `SELECT t.trx_state AS state, l.lock_mode AS mode, l.lock_type AS type,
                    l.lock_table AS tbl, l.lock_index AS idx
                FROM information_schema.INNODB_TRX t
                LEFT JOIN information_schema.INNODB_LOCKS l ON l.lock_id = t.trx_requested_lock_id
                WHERE t.trx_mysql_thread_id = ? AND t.trx_state = 'LOCK WAIT'`,
                [id],
            );
            if (rows.length) {
                const row = rows[0];
                return `${row.mode} ${row.type} ${row.tbl}${row.idx ? ' ' + row.idx : ''}`;
            }
        }
        // InnoDB refreshes the INNODB_TRX and INNODB_LOCKS cache only when it has not been read
        // for 100 ms; a faster poll would read the same stale cache forever.
        await sleep(150);
    }
    return null;
}

module.exports = {
    PREREQUISITES,
    createDatabase,
    utc,
    insertAccount,
    insertGameAccount,
    insertOptions,
    insertIPBan,
    ledger,
    adminSanction,
    lockWait,
    sleep,
};
