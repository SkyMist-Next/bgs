'use strict';

// Additive and resumable: MariaDB DDL commits implicitly. Creates no rows. Both BGS and admin write
// these tables; the rules every writer follows are in SkyMist-Next/bgs#29 and README.md.
// open_slot is a stored generated column under a unique key, so the database itself refuses a second
// case that is not closed for one account, for help and for report, whichever service writes it.
module.exports = {
    async up(q) {
        await q.sequelize.query(`CREATE TABLE IF NOT EXISTS support_cases (
            id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
            category VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
            state VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
            outcome VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NULL,
            account_id BIGINT NOT NULL,
            game_account_id BIGINT NULL,
            realm_uid VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
            character_id BIGINT UNSIGNED NULL,
            character_name VARCHAR(48) NULL,
            channel VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
            contact VARCHAR(255) NULL,
            summary VARCHAR(160) NOT NULL DEFAULT '',
            escalation TINYINT NOT NULL DEFAULT 1,
            assigned_to BIGINT NULL,
            opened_at DATETIME(3) NOT NULL,
            updated_at DATETIME(3) NOT NULL,
            closed_at DATETIME(3) NULL,
            content_deleted_at DATETIME(3) NULL,
            open_slot VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin
                AS (IF(state <> 'closed' AND category IN ('help','report'), CONCAT(category, ':', account_id), NULL)) PERSISTENT,
            UNIQUE KEY support_cases_open_slot (open_slot),
            KEY support_cases_queue (state, category, updated_at, id),
            KEY support_cases_account (account_id, opened_at),
            KEY support_cases_assigned (assigned_to, state),
            KEY support_cases_closed (closed_at),
            CHECK (category IN ('help','report','bug','suggestion','appeal','other')),
            CHECK (state IN ('open','answered','closed')),
            CHECK (outcome IS NULL OR outcome IN ('resolved','no-action','duplicate','withdrawn')),
            CHECK ((state = 'closed') = (closed_at IS NOT NULL)),
            CHECK ((state = 'closed') = (outcome IS NOT NULL)),
            CHECK (channel IN ('game','staff')),
            CHECK (escalation BETWEEN 1 AND 3)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`);
        await q.sequelize.query(`CREATE TABLE IF NOT EXISTS support_case_events (
            id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
            case_id BIGINT NOT NULL,
            kind VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
            author VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
            account_id BIGINT NULL,
            staff_member_id BIGINT NULL,
            request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
            body TEXT NULL,
            attachment MEDIUMTEXT NULL,
            details JSON NULL,
            delivered_at DATETIME(3) NULL,
            created_at DATETIME(3) NOT NULL,
            KEY support_case_events_case (case_id, id),
            KEY support_case_events_account (account_id, created_at),
            CONSTRAINT support_case_events_case FOREIGN KEY (case_id) REFERENCES support_cases(id),
            CHECK (kind IN ('submission','reply','note','change','survey')),
            CHECK (author IN ('player','staff','system'))
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`);
    },
    async down() {
        throw new Error(
            'Support cases migration is additive; cases and their timelines must be preserved, so roll back code without dropping them',
        );
    },
};
