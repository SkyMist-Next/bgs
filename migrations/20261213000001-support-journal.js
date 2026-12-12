'use strict';

// Additive and resumable: MariaDB DDL commits implicitly, so each column and index is added only when missing.
// No foreign keys: the journal must not lock other tables, and the case table does not exist yet.
const COLUMNS = {
    admin_requests: [
        ['staff_member_id', 'BIGINT NULL'],
        ['case_id', 'BIGINT NULL'],
        ['reason', 'VARCHAR(1024) NULL'],
        ['arguments', 'JSON NULL'],
    ],
    admin_audit: [
        ['staff_member_id', 'BIGINT NULL'],
        ['case_id', 'BIGINT NULL'],
        ['reason', 'VARCHAR(1024) NULL'],
    ],
};
const INDEXES = {
    admin_requests: [
        ['admin_requests_staff_member', 'staff_member_id, created_at'],
        ['admin_requests_case', 'case_id, created_at'],
    ],
    admin_audit: [
        ['admin_audit_staff_member', 'staff_member_id, created_at'],
        ['admin_audit_case', 'case_id, created_at'],
    ],
};

module.exports = {
    async up(q) {
        for (const table of Object.keys(COLUMNS)) {
            // One ALTER per table: appending nullable columns is a metadata change on InnoDB.
            const present = await q.describeTable(table);
            const columns = COLUMNS[table].filter(([name]) => !present[name]);
            if (columns.length) {
                await q.sequelize.query(
                    `ALTER TABLE ${table} ` +
                        columns.map(([name, type]) => `ADD COLUMN ${name} ${type}`).join(', '),
                );
            }
            const existing = await q.showIndex(table);
            const indexes = INDEXES[table].filter(
                ([name]) => !existing.some((index) => index.name === name),
            );
            if (indexes.length) {
                await q.sequelize.query(
                    `ALTER TABLE ${table} ` +
                        indexes.map(([name, fields]) => `ADD INDEX ${name} (${fields})`).join(', '),
                );
            }
        }
    },
    async down() {
        throw new Error(
            'Support journal migration is additive; journal context must be preserved, so roll back code without dropping columns',
        );
    },
};
