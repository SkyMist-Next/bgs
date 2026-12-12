'use strict';

// Additive and resumable: MariaDB DDL commits implicitly. Creates no rows: the import of active bans
// and mutes is a later migration (SkyMist-Next/bgs#21), run once admin writes the ledger.
// Enforcement still reads the account columns, ip_bans and mute_until.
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
    },
    async down() {
        throw new Error(
            'Support sanctions migration is additive; the sanction ledger must be preserved, so roll back code without dropping it',
        );
    },
};
