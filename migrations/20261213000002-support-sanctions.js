'use strict';

// Additive and resumable: MariaDB DDL commits implicitly, and each import is one
// INSERT ... SELECT that skips subjects already imported, so a rerun adds nothing.
// Enforcement still reads the account columns, ip_bans and mute_until.
//
// Stored datetimes are naive UTC (Sequelize and admin both write in +00:00).
// UTC_TIMESTAMP(), UNIX_TIMESTAMP() and TIMESTAMPADD from the epoch ignore the
// session time zone, so the import is correct under any connection time zone.
const MUTE_UNTIL = `CASE WHEN JSON_VALID(o.options) THEN
    CASE WHEN JSON_TYPE(JSON_EXTRACT(o.options, '$.mute_until')) = 'INTEGER'
        AND CHAR_LENGTH(JSON_VALUE(o.options, '$.mute_until')) <= 12
    THEN CAST(JSON_VALUE(o.options, '$.mute_until') AS SIGNED) END END`;
const MUTE_REASON = `CASE WHEN JSON_VALID(o.options) THEN
    CASE WHEN JSON_TYPE(JSON_EXTRACT(o.options, '$.mute_reason')) = 'STRING'
    THEN LEFT(JSON_VALUE(o.options, '$.mute_reason'), 1024) END END`;

module.exports = {
    async up(q) {
        await q.sequelize.query(`CREATE TABLE IF NOT EXISTS sanctions (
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
            CHECK (origin IN ('staff','token','warden','import'))) ENGINE=InnoDB`);
        // Active as utils/admin-state.js enforces it: banned and no expiry or a future one.
        await q.sequelize.query(`INSERT INTO sanctions
            (kind, account_id, reason, origin, issued_by, issued_at, expires_at)
            SELECT 'account-ban', a.id, COALESCE(a.ban_reason, ''), 'import', 'import',
                UTC_TIMESTAMP(3), a.ban_expires_at
            FROM accounts a
            WHERE a.banned <> 0 AND (a.ban_expires_at IS NULL OR a.ban_expires_at > UTC_TIMESTAMP(3))
                AND NOT EXISTS (SELECT 1 FROM sanctions s WHERE s.origin = 'import'
                    AND s.kind = 'account-ban' AND s.account_id = a.id)
            ORDER BY a.id`);
        await q.sequelize.query(`INSERT INTO sanctions
            (kind, account_id, game_account_id, reason, origin, issued_by, issued_at, expires_at)
            SELECT 'game-account-ban', g.account_id, g.id, COALESCE(g.ban_reason, ''), 'import', 'import',
                UTC_TIMESTAMP(3), g.ban_expires_at
            FROM game_accounts g
            WHERE g.banned <> 0 AND (g.ban_expires_at IS NULL OR g.ban_expires_at > UTC_TIMESTAMP(3))
                AND NOT EXISTS (SELECT 1 FROM sanctions s WHERE s.origin = 'import'
                    AND s.kind = 'game-account-ban' AND s.game_account_id = g.id)
            ORDER BY g.id`);
        await q.sequelize.query(`INSERT INTO sanctions
            (kind, address, reason, origin, issued_by, issued_at, expires_at)
            SELECT 'ip-ban', i.address, COALESCE(i.reason, ''), 'import', 'import',
                i.created_at, i.expires_at
            FROM ip_bans i
            WHERE (i.expires_at IS NULL OR i.expires_at > UTC_TIMESTAMP(3))
                AND NOT EXISTS (SELECT 1 FROM sanctions s WHERE s.origin = 'import'
                    AND s.kind = 'ip-ban' AND s.address = i.address)
            ORDER BY i.id`);
        // mute_until is Unix seconds. Rows whose options are not valid JSON, or whose
        // mute_until is not an integer within DATETIME range, are skipped; every JSON
        // function sits behind a CASE so strict mode never sees a warning.
        await q.sequelize.query(`INSERT INTO sanctions
            (kind, account_id, game_account_id, reason, origin, issued_by, issued_at, expires_at)
            SELECT 'mute', g.account_id, g.id, COALESCE(m.reason, ''), 'import', 'import',
                UTC_TIMESTAMP(3), TIMESTAMPADD(SECOND, m.mute_until, '1970-01-01 00:00:00')
            FROM (SELECT o.game_account_id, ${MUTE_UNTIL} AS mute_until, ${MUTE_REASON} AS reason
                FROM game_account_options o) m
            JOIN game_accounts g ON g.id = m.game_account_id
            WHERE m.mute_until > UNIX_TIMESTAMP() AND m.mute_until <= 253402300799
                AND NOT EXISTS (SELECT 1 FROM sanctions s WHERE s.origin = 'import'
                    AND s.kind = 'mute' AND s.game_account_id = g.id)
            ORDER BY g.id`);
    },
    async down() {
        throw new Error(
            'Support sanctions migration is additive; the sanction ledger must be preserved, so roll back code without dropping it',
        );
    },
};
