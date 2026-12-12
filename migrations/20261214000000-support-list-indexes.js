'use strict';

// Additive and resumable: MariaDB DDL commits implicitly, so each index is added only when missing,
// one ALTER per index. Both serve newest-first lists across all subjects (SkyMist-Next/bgs#25).
// LOCK=NONE: the journal takes a write on every admin operation, so InnoDB must refuse the ALTER
// rather than build the index behind a table lock. Galera's TOI still runs the ALTER in isolation:
// the cluster's writes wait for the build, which grows with the size of admin_requests.
const INDEXES = [
    ['admin_requests', 'admin_requests_created_request', 'created_at, request_id'],
    ['sanctions', 'sanctions_issued', 'issued_at, id'],
];

module.exports = {
    async up(q) {
        for (const [table, name, fields] of INDEXES) {
            const indexes = await q.showIndex(table);
            if (!indexes.some((index) => index.name === name)) {
                await q.sequelize.query(
                    `ALTER TABLE ${table} ADD INDEX ${name} (${fields}), ALGORITHM=INPLACE, LOCK=NONE`,
                );
            }
        }
    },
    async down() {
        throw new Error(
            'Support list indexes migration is additive; the list indexes must be preserved, so roll back code without dropping them',
        );
    },
};
