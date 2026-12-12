'use strict';

// Additive and resumable: MariaDB DDL commits implicitly. Creates no rows; admin seeds the roles.
module.exports = {
    async up(q) {
        await q.sequelize.query(`CREATE TABLE IF NOT EXISTS staff_roles (
            id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
            name VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
            gm_level TINYINT NOT NULL,
            operations JSON NOT NULL,
            limits JSON NOT NULL,
            created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
            CHECK (gm_level BETWEEN 0 AND 3)) ENGINE=InnoDB`);
        await q.sequelize.query(`CREATE TABLE IF NOT EXISTS staff_members (
            id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
            email VARCHAR(255) NOT NULL UNIQUE,
            display_name VARCHAR(64) NOT NULL,
            oidc_subject VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL UNIQUE,
            account_id BIGINT NULL UNIQUE,
            role_id BIGINT NOT NULL,
            active BOOLEAN NOT NULL DEFAULT TRUE,
            created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
            CONSTRAINT staff_member_role FOREIGN KEY (role_id) REFERENCES staff_roles(id),
            CONSTRAINT staff_member_account FOREIGN KEY (account_id) REFERENCES accounts(id)) ENGINE=InnoDB`);
        await q.sequelize.query(`CREATE TABLE IF NOT EXISTS staff_sessions (
            token_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
            staff_member_id BIGINT NOT NULL,
            csrf_secret CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
            created_at DATETIME(3) NOT NULL, last_seen_at DATETIME(3) NOT NULL, expires_at DATETIME(3) NOT NULL,
            KEY staff_sessions_member (staff_member_id), KEY staff_sessions_expiry (expires_at),
            CONSTRAINT staff_session_member FOREIGN KEY (staff_member_id) REFERENCES staff_members(id) ON DELETE CASCADE) ENGINE=InnoDB`);
    },
    async down() {
        throw new Error(
            'Support staff migration is additive; staff data must be preserved, so roll back code without dropping staff tables',
        );
    },
};
