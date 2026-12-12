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

test('support sanctions migration creates the contract table, then one guarded import per source', async () => {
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
    await migration.up(q, DataTypes); // Resumable: the same statements on every run.
    assert.deepEqual(queries, first);
    assert.equal(first.length, 5);
    assert.equal(normalize(first[0]), normalize(CONTRACT));
    const imports = first.slice(1).map(normalize);
    for (const [index, kind] of ['account-ban', 'game-account-ban', 'ip-ban', 'mute'].entries()) {
        assert.match(imports[index], /^INSERT INTO sanctions \(/);
        assert.ok(imports[index].includes(`SELECT '${kind}'`));
        assert.ok(
            imports[index].includes(
                `NOT EXISTS (SELECT 1 FROM sanctions s WHERE s.origin = 'import' AND s.kind = '${kind}'`,
            ),
        );
        assert.ok(!/\bNOW\(|FROM_UNIXTIME|CURRENT_TIMESTAMP/.test(imports[index]));
    }
    await assert.rejects(migration.down(q, DataTypes), /additive.*preserved/);
});

// Opt-in only: create and remove a uniquely named database on the isolated loopback test server.
// BGS_SOCIAL_TEST_PORT=33317 node --test --test-concurrency=1 test/support-sanctions-migration.test.js
test(
    'MariaDB imports exactly the active bans and future mutes once, under a non-UTC session',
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
            // Sequelize sets the session time zone; the import must not depend on it.
            db = new Sequelize(database, 'root', '', { ...options, timezone: '+05:00' });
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
        for (const name of [
            '20180807123421-create-account',
            '20180807124823-create-game-account',
            '20180807151827-add-account-id',
            '20261102000000-administration',
            '20261103000005-game-account-options',
        ]) {
            await require('../migrations/' + name).up(q, DataTypes);
        }
        const [[{ zone, epoch }]] = await db.query(
            'SELECT @@session.time_zone AS zone, UNIX_TIMESTAMP() AS epoch',
        );
        assert.equal(zone, '+05:00');
        const now = Number(epoch);
        // Naive UTC text, as Sequelize and admin store it; never a Date replacement.
        const utc = (seconds, millis = 0) =>
            new Date(seconds * 1000 + millis).toISOString().replace('T', ' ').replace('Z', '');
        const at = (seconds) => utc(now + seconds).slice(0, 19);

        const account = (id, banned, expires, reason) =>
            db.query(
                `INSERT INTO accounts (id, email, hash, battle_tag, banned, suspended,
                    ban_expires_at, ban_reason, created_at, updated_at)
                VALUES (?, ?, 'x', ?, ?, 0, ?, ?, '2026-01-01', '2026-01-01')`,
                {
                    replacements: [
                        id,
                        `a${id}@example.test`,
                        `A${id}#1`,
                        banned,
                        expires,
                        reason,
                    ],
                },
            );
        await account(1, 1, null, 'cheating'); // Active, permanent.
        await account(2, 1, at(7200), null); // Active, timed; expired if read as +05:00.
        await account(3, 1, at(-7200), 'old'); // Expired.
        await account(4, 0, at(86400), 'stale'); // Not banned; leftover columns.
        await account(5, 0, null, null);
        const gameAccount = (id, parent, banned, expires, reason) =>
            db.query(
                `INSERT INTO game_accounts (id, account_id, region, program, display_name,
                    banned, suspended, ban_expires_at, ban_reason, created_at, updated_at)
                VALUES (?, ?, 1, 'WoW', 'WoW1', ?, 0, ?, ?, '2026-01-01', '2026-01-01')`,
                { replacements: [id, parent, banned, expires, reason] },
            );
        await gameAccount(10, 5, 1, null, 'botting'); // Active, permanent.
        await gameAccount(11, 5, 1, at(-3600), 'expired'); // Expired.
        await gameAccount(12, 4, 0, null, null);
        await gameAccount(13, 1, 0, null, null);
        await gameAccount(14, 2, 0, null, null);
        await gameAccount(15, 3, 0, null, null);
        await gameAccount(16, 3, 0, null, null);
        await gameAccount(17, 5, 1, at(10800), 'gold selling'); // Active, timed.
        const optionsRow = (id, value) =>
            db.query('INSERT INTO game_account_options (game_account_id, options) VALUES (?, ?)', {
                replacements: [id, value],
            });
        await optionsRow(12, JSON.stringify({ mute_reason: 'spam', mute_until: now + 600 }));
        await optionsRow(13, JSON.stringify({ mute_reason: 'past', mute_until: now - 600 }));
        await optionsRow(14, JSON.stringify({ premium: { active: true } })); // No mute_until.
        await optionsRow(16, JSON.stringify({ mute_until: String(now + 600) })); // Not an integer.
        await optionsRow(
            17,
            JSON.stringify({ mute_reason: 'say "hi" é', mute_until: 4294967295, premium: {} }),
        );
        await optionsRow(99, JSON.stringify({ mute_until: now + 600 })); // No game account.
        await db.transaction(async (transaction) => {
            // MariaDB's JSON alias checks validity; bypass it to plant a malformed row.
            await db.query('SET SESSION check_constraint_checks = 0', { transaction });
            await db.query(
                "INSERT INTO game_account_options (game_account_id, options) VALUES (15, '{\"mute_until\":')",
                { transaction },
            );
            await db.query('SET SESSION check_constraint_checks = 1', { transaction });
        });
        const ipBan = (address, expires, reason, created) =>
            db.query(
                `INSERT INTO ip_bans (address, expires_at, reason, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?)`,
                { replacements: [address, expires, reason, created, created] },
            );
        await ipBan('192.0.2.1', null, 'abuse', '2026-11-01 10:00:00.123'); // Active, permanent.
        await ipBan('2001:db8::1', utc(now + 3600, 250), '', '2026-12-01 00:00:00.000'); // Active.
        await ipBan('192.0.2.2', utc(now - 3600), 'expired', '2026-10-01 00:00:00.000');

        const clock = async () =>
            (await db.query('SELECT CAST(UTC_TIMESTAMP(3) AS CHAR) AS t'))[0][0].t;
        const ledger = async () =>
            (
                await db.query(`SELECT id, kind, account_id, game_account_id, address, realm_uid,
                    character_id, reason, case_id, origin, issued_by, issued_request_id,
                    CAST(issued_at AS CHAR) AS issued_at, CAST(expires_at AS CHAR) AS expires_at,
                    CAST(lifted_at AS CHAR) AS lifted_at, lifted_by, lifted_request_id,
                    lift_reason, replaced_by FROM sanctions ORDER BY id`)
            )[0];
        const schema = async () =>
            (await db.query('SHOW CREATE TABLE sanctions'))[0][0]['Create Table'];

        const before = await clock();
        await migration.up(q, DataTypes);
        const after = await clock();
        const first = await ledger();
        const imported = first.map((row) => row.issued_at);
        for (const [index, issuedAt] of imported.entries()) {
            if (first[index].kind !== 'ip-ban') {
                assert.ok(before <= issuedAt && issuedAt <= after, `${issuedAt} is the migration time`);
            }
        }
        // INSERT ... SELECT reserves AUTO_INCREMENT values in blocks, so IDs only ascend.
        const ids = first.map((row) => BigInt(row.id));
        assert.ok(ids.every((id, index) => index === 0 || id > ids[index - 1]));
        const entry = (index, kind, fields) => ({
            id: first[index]?.id,
            kind,
            account_id: null,
            game_account_id: null,
            address: null,
            realm_uid: '',
            character_id: null,
            reason: '',
            case_id: null,
            origin: 'import',
            issued_by: 'import',
            issued_request_id: null,
            issued_at: imported[index],
            expires_at: null,
            lifted_at: null,
            lifted_by: null,
            lifted_request_id: null,
            lift_reason: null,
            replaced_by: null,
            ...fields,
        });
        assert.deepEqual(first, [
            entry(0, 'account-ban', { account_id: '1', reason: 'cheating' }),
            entry(1, 'account-ban', { account_id: '2', expires_at: at(7200) + '.000' }),
            entry(2, 'game-account-ban', { account_id: '5', game_account_id: '10', reason: 'botting' }),
            entry(3, 'game-account-ban', {
                account_id: '5',
                game_account_id: '17',
                reason: 'gold selling',
                expires_at: at(10800) + '.000',
            }),
            entry(4, 'ip-ban', {
                address: '192.0.2.1',
                reason: 'abuse',
                issued_at: '2026-11-01 10:00:00.123',
            }),
            entry(5, 'ip-ban', {
                address: '2001:db8::1',
                issued_at: '2026-12-01 00:00:00.000',
                expires_at: utc(now + 3600, 250),
            }),
            entry(6, 'mute', {
                account_id: '4',
                game_account_id: '12',
                reason: 'spam',
                expires_at: utc(now + 600),
            }),
            entry(7, 'mute', {
                account_id: '5',
                game_account_id: '17',
                reason: 'say "hi" é',
                expires_at: '2106-02-07 06:28:15.000',
            }),
        ]);
        const firstSchema = await schema();

        await migration.up(q, DataTypes); // A second run adds nothing.
        assert.deepEqual(await ledger(), first);
        assert.equal(await schema(), firstSchema);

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
        const [[{ count }]] = await db.query('SELECT COUNT(*) AS count FROM sanctions');
        assert.equal(Number(count), first.length + 1);
    },
);
