'use strict';

// Additive and resumable: MariaDB DDL commits implicitly. Creates no rows. No foreign
// keys, so the per-login insert and the hourly prune stay cheap.
module.exports = {
    async up(q) {
        await q.sequelize.query(`CREATE TABLE IF NOT EXISTS account_logins (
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
            CHECK (event IN ('client','web','join'))) ENGINE=InnoDB`);
    },
    async down() {
        throw new Error(
            'Login history migration is additive; login history must be preserved, so roll back code without dropping account_logins',
        );
    },
};
