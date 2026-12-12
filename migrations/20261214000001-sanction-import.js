'use strict';
const { Transaction } = require('sequelize');

// Copies the bans and mutes in force into the sanction ledger, once admin writes the ledger for
// every sanction it issues or lifts (SkyMist-Next/bgs#21, after admin#8). Enforcement still reads
// the account columns, ip_bans and mute_until.
//
// Resumable: one INSERT ... SELECT per source, each skipping a subject that already has an active
// entry of its kind, whatever its origin. A rerun, or a retry of one statement, adds nothing.
//
// Stored datetimes are naive UTC. UTC_TIMESTAMP(), the no-argument UNIX_TIMESTAMP() and TIMESTAMPADD
// from the epoch ignore the session time zone, so the import is the same under any of them.
//
// Concurrency with admin (proof in the PR for #21): under REPEATABLE READ an INSERT ... SELECT reads
// its source rows and the ledger with shared locks, so it reads the latest committed rows. admin
// locks the subject (accounts, game_accounts or ip_bans row) FOR UPDATE before it reads anything.
// An import that waits for admin sees admin's committed state and entry; an admin write that waits
// for the import reads the imported entry and replaces or lifts it. Where the import already holds a
// ledger gap lock that admin's insert needs while it waits for admin's subject row, InnoDB reports a
// deadlock and rolls one side back: admin retries, and so does this migration.
const ACTIVE = `s.replaced_by IS NULL AND s.lifted_at IS NULL
                AND (s.expires_at IS NULL OR s.expires_at > UTC_TIMESTAMP(3))`;
// mute_until is Unix seconds. Every JSON function sits behind a CASE on JSON_VALID, and the length
// check comes before the cast, so a malformed row is skipped without a warning that strict mode
// would turn into an error.
const MUTE_UNTIL = `CASE WHEN JSON_VALID(o.options) THEN
        CASE WHEN JSON_TYPE(JSON_EXTRACT(o.options, '$.mute_until')) = 'INTEGER'
            AND CHAR_LENGTH(JSON_VALUE(o.options, '$.mute_until')) <= 12
        THEN CAST(JSON_VALUE(o.options, '$.mute_until') AS SIGNED) END END`;
const MUTE_REASON = `CASE WHEN JSON_VALID(o.options) THEN
        CASE WHEN JSON_TYPE(JSON_EXTRACT(o.options, '$.mute_reason')) = 'STRING'
        THEN LEFT(JSON_VALUE(o.options, '$.mute_reason'), 1024) END END`;

// Banned and not expired, as utils/admin-state.js enforces it.
const IMPORTS = [
    `INSERT INTO sanctions (kind, account_id, reason, origin, issued_by, issued_at, expires_at)
        SELECT 'account-ban', a.id, COALESCE(a.ban_reason, ''), 'import', 'import',
            UTC_TIMESTAMP(3), a.ban_expires_at
        FROM accounts a
        WHERE a.banned <> 0 AND (a.ban_expires_at IS NULL OR a.ban_expires_at > UTC_TIMESTAMP(3))
            AND NOT EXISTS (SELECT 1 FROM sanctions s WHERE s.kind = 'account-ban'
                AND s.account_id = a.id AND ${ACTIVE})
        ORDER BY a.id`,
    `INSERT INTO sanctions
        (kind, account_id, game_account_id, reason, origin, issued_by, issued_at, expires_at)
        SELECT 'game-account-ban', g.account_id, g.id, COALESCE(g.ban_reason, ''), 'import', 'import',
            UTC_TIMESTAMP(3), g.ban_expires_at
        FROM game_accounts g
        WHERE g.banned <> 0 AND (g.ban_expires_at IS NULL OR g.ban_expires_at > UTC_TIMESTAMP(3))
            AND NOT EXISTS (SELECT 1 FROM sanctions s WHERE s.kind = 'game-account-ban'
                AND s.game_account_id = g.id AND ${ACTIVE})
        ORDER BY g.id`,
    `INSERT INTO sanctions (kind, address, reason, origin, issued_by, issued_at, expires_at)
        SELECT 'ip-ban', i.address, COALESCE(i.reason, ''), 'import', 'import',
            i.created_at, i.expires_at
        FROM ip_bans i
        WHERE (i.expires_at IS NULL OR i.expires_at > UTC_TIMESTAMP(3))
            AND NOT EXISTS (SELECT 1 FROM sanctions s WHERE s.kind = 'ip-ban'
                AND s.address = i.address AND ${ACTIVE})
        ORDER BY i.id`,
    // A mute is in force only up to 4294967295, an unsigned 32-bit epoch second (admin's
    // sanctions.current_mute and contracts.MUTE_UNTIL_MAX); the realm refuses a larger value, so a
    // row above it is skipped like other malformed data. The bound also keeps TIMESTAMPADD inside
    // DATETIME.
    `INSERT INTO sanctions
        (kind, account_id, game_account_id, reason, origin, issued_by, issued_at, expires_at)
        SELECT 'mute', g.account_id, g.id, COALESCE(m.reason, ''), 'import', 'import',
            UTC_TIMESTAMP(3), TIMESTAMPADD(SECOND, m.mute_until, '1970-01-01 00:00:00')
        FROM (SELECT o.game_account_id, ${MUTE_UNTIL} AS mute_until, ${MUTE_REASON} AS reason
            FROM game_account_options o) m
        JOIN game_accounts g ON g.id = m.game_account_id
        WHERE m.mute_until > UNIX_TIMESTAMP() AND m.mute_until <= 4294967295
            AND NOT EXISTS (SELECT 1 FROM sanctions s WHERE s.kind = 'mute'
                AND s.game_account_id = g.id AND ${ACTIVE})
        ORDER BY g.id`,
];

// A deadlock (1213, also how Galera reports a failed certification) or a lock wait timeout (1205)
// leaves nothing of the statement behind, and the statement skips what is already imported.
const RETRY = new Set([1205, 1213]);
const ATTEMPTS = 5;
const errno = (error) => error?.original?.errno ?? error?.parent?.errno ?? error?.errno;

async function run(q, sql) {
    for (let attempt = 1; ; attempt++) {
        try {
            // The locking reads the proof rests on are what REPEATABLE READ gives an INSERT ... SELECT;
            // under READ COMMITTED it reads a snapshot and takes no locks. Pinned, whatever the server
            // default.
            await q.sequelize.transaction(
                { isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ },
                (transaction) => q.sequelize.query(sql, { transaction }),
            );
            return;
        } catch (error) {
            if (!RETRY.has(errno(error)) || attempt === ATTEMPTS) {
                throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
        }
    }
}

module.exports = {
    async up(q) {
        for (const sql of IMPORTS) {
            await run(q, sql);
        }
    },
    async down() {
        throw new Error(
            'Sanction import is additive; the sanction ledger must be preserved, so roll back code without deleting entries',
        );
    },
};
