'use strict';

// The case jobs (SkyMist-Next/bgs#32) against MariaDB: what each job changes and keeps, the
// sanction rule, the races with a player's submission and with admin's reopen in both orders,
// two replicas at once, the batch bounds, the index each selection uses, and logs without text.
//
// Opt-in only: BGS_SOCIAL_TEST_PORT=33932 node --test --test-concurrency=1 test/case-jobs-mariadb.test.js
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Sequelize, DataTypes } = require('sequelize');
const { CaseJobs, statements } = require('../utils/case-jobs');
const casesMigration = require('../migrations/20261214000002-support-cases');
const { createDatabase, insertAccount, sleep } = require('./support/sanction-ledger');

const mariadb = { skip: !process.env.BGS_SOCIAL_TEST_PORT, timeout: 60000 };
const NOW = Date.UTC(2027, 0, 15, 12, 0, 0, 0);
const DAY = 86400000;
const utc = (millis) => new Date(millis).toISOString().replace('T', ' ').replace('Z', '');
const ago = (days, ms = 0) => utc(NOW - days * DAY - ms);
const NOW_SQL = utc(NOW);
const quiet = () => ({ info() {}, error() {} });
const SECRET = /SECRET|player@example|chat line/;

async function database(t) {
    const created = await createDatabase(t, { prefix: 'case_jobs_test_' });
    await casesMigration.up(created.q, DataTypes);
    for (const account of [1, 2, 3, 4, 5, 6, 7, 8]) {
        await insertAccount(created.db, account, 0, null, '');
    }
    // A second pool on the same database, for a second replica.
    const config = created.db.config;
    const second = new Sequelize(created.database, 'root', '', {
        host: config.host,
        port: config.port,
        dialect: 'mysql',
        logging: false,
        timezone: '+00:00',
        dialectOptions: { supportBigNumbers: true, bigNumberStrings: true, charset: 'utf8mb4' },
    });
    t.after(() => second.close());
    return { ...created, second };
}

let sequence = 0;
// A case with content: a submission (body and chat log) and a staff reply.
async function insertCase(db, { events = 2, ...fields } = {}) {
    sequence++;
    const row = {
        category: 'help',
        state: 'answered',
        outcome: null,
        account_id: 1,
        channel: 'game',
        contact: `SECRET contact ${sequence} player@example.test`,
        summary: `SECRET summary ${sequence}`,
        character_name: 'Thrall',
        opened_at: ago(500),
        updated_at: ago(30),
        closed_at: null,
        content_deleted_at: null,
        ...fields,
    };
    if (row.state === 'closed' && !row.outcome) {
        row.outcome = 'resolved';
    }
    const columns = Object.keys(row);
    const [id] = await db.query(
        `INSERT INTO support_cases (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        { replacements: Object.values(row), type: 'INSERT' },
    );
    for (let i = 0; i < events; i++) {
        await db.query(
            `INSERT INTO support_case_events (case_id, kind, author, account_id, staff_member_id,
                request_id, body, attachment, details, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            {
                replacements: i % 2 === 0
                    ? [id, 'submission', 'player', row.account_id, null, `r-${id}-${i}`,
                        `SECRET body ${id}-${i}`, '[{"line":"SECRET chat line"}]',
                        '{"kind":"help"}', row.opened_at]
                    : [id, 'reply', 'staff', null, 7, `r-${id}-${i}`, `SECRET reply ${id}-${i}`,
                        null, null, row.opened_at],
            },
        );
    }
    return String(id);
}

const caseState = async (db, id) =>
    (
        await db.query(
            `SELECT category, state, outcome, CAST(account_id AS CHAR) AS account_id, channel, contact,
                summary, character_name, escalation, assigned_to, open_slot,
                CAST(opened_at AS CHAR) AS opened_at, CAST(updated_at AS CHAR) AS updated_at,
                CAST(closed_at AS CHAR) AS closed_at, CAST(content_deleted_at AS CHAR) AS content_deleted_at
            FROM support_cases WHERE id = ?`,
            { replacements: [id], type: 'SELECT' },
        )
    )[0];
const eventsOf = async (db, id) =>
    (await db.query(
        `SELECT kind, author, CAST(account_id AS CHAR) AS account_id,
            CAST(staff_member_id AS CHAR) AS staff_member_id, request_id, body, attachment,
            details, CAST(created_at AS CHAR) AS created_at
        FROM support_case_events WHERE case_id = ? ORDER BY id`,
        { replacements: [id], type: 'SELECT' },
    )).map((event) => ({
        ...event,
        // MariaDB's JSON is LONGTEXT with a check: the driver returns text.
        details: typeof event.details === 'string' ? JSON.parse(event.details) : event.details,
    }));
const sanction = async (
    db,
    caseId,
    { expires = null, lifted = null, account = 1, issued = ago(600), kind = 'account-ban', replacedBy = null } = {},
) =>
    String(
        (
            await db.query(
                `INSERT INTO sanctions (kind, account_id, case_id, origin, issued_by, issued_at,
                    expires_at, lifted_at, replaced_by, reason)
                VALUES (?, ?, ?, 'staff', 'staff:1', ?, ?, ?, ?, 'x')`,
                {
                    replacements: [kind, account, caseId, issued, expires, lifted, replacedBy],
                    type: 'INSERT',
                },
            )
        )[0],
    );
const jobs = (sequelize, options = {}) =>
    new CaseJobs({ sequelize, logger: quiet(), now: () => NOW, pause: 0, ...options });

// Resolves once some transaction waits for a row lock. InnoDB refreshes the INNODB_TRX cache only
// when it has not been read for 100 ms, so the poll is slower than that.
async function lockWaiting(db, timeout = 4000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const [[{ waiting }]] = await db.query(
            "SELECT COUNT(*) AS waiting FROM information_schema.INNODB_TRX WHERE trx_state = 'LOCK WAIT'",
        );
        if (Number(waiting) > 0) {
            return;
        }
        await sleep(150);
    }
    assert.fail('no transaction waited for a lock');
}

// Holds the job inside its transaction after the statement matching `pattern` until released, or
// for 8 s at most, so a failing test cannot leave a pooled connection held and the pool unclosable.
function gate(sequelize, pattern) {
    const query = sequelize.query.bind(sequelize);
    let release;
    const released = new Promise((resolve) => {
        release = resolve;
        setTimeout(resolve, 8000).unref();
    });
    let reached;
    const arrived = new Promise((resolve) => {
        reached = resolve;
    });
    sequelize.query = async (sql, options) => {
        const result = await query(sql, options);
        if (pattern.test(sql)) {
            reached();
            await released;
        }
        return result;
    };
    return { arrived, release, restore: () => (sequelize.query = query) };
}

test('MariaDB: expiry closes only cases answered longer than the period and appends one event', mariadb, async (t) => {
    const { db } = await database(t);
    const due = await insertCase(db, { updated_at: ago(8) });
    const justDue = await insertCase(db, { account_id: 2, updated_at: ago(7, 1) });
    const atCutoff = await insertCase(db, { account_id: 3, updated_at: ago(7) });
    const recent = await insertCase(db, { account_id: 4, updated_at: ago(6) });
    const open = await insertCase(db, { account_id: 5, state: 'open', updated_at: ago(30) });
    const closed = await insertCase(db, {
        account_id: 6,
        state: 'closed',
        closed_at: ago(30),
        updated_at: ago(30),
    });
    // Replied ten days ago, then a staff note two days ago: staff activity starts the period again.
    const noted = await insertCase(db, { account_id: 7, updated_at: ago(2) });
    const report = await insertCase(db, { account_id: 8, category: 'report', updated_at: ago(9) });
    const before = {};
    for (const id of [atCutoff, recent, open, closed, noted]) {
        before[id] = { row: await caseState(db, id), events: await eventsOf(db, id) };
    }

    const job = jobs(db, { retentionDays: 0 });
    assert.deepEqual(await job.run(), { expired: 3, deleted: 0 });
    for (const [id, since] of [[due, ago(8)], [justDue, ago(7, 1)], [report, ago(9)]]) {
        const row = await caseState(db, id);
        assert.equal(row.state, 'closed');
        assert.equal(row.outcome, 'resolved');
        assert.equal(row.closed_at, NOW_SQL);
        assert.equal(row.updated_at, NOW_SQL);
        assert.equal(row.open_slot, null, 'the account\'s open slot is free');
        assert.equal(row.content_deleted_at, null);
        assert.match(row.summary, /SECRET/, 'expiry keeps the content');
        const events = await eventsOf(db, id);
        assert.equal(events.length, 3);
        assert.deepEqual(events[2], {
            kind: 'change',
            author: 'system',
            account_id: null,
            staff_member_id: null,
            request_id: null,
            body: null,
            attachment: null,
            details: { change: 'expired', outcome: 'resolved', days: 7, since: since.replace(' ', 'T') + 'Z' },
            created_at: NOW_SQL,
        });
    }
    for (const [id, { row, events }] of Object.entries(before)) {
        assert.deepEqual(await caseState(db, id), row, id);
        assert.deepEqual(await eventsOf(db, id), events, id);
    }
    // The player can open a new help case at once.
    await insertCase(db, { state: 'open', updated_at: NOW_SQL });
    assert.equal(await job.expire(), 0, 'nothing left to expire');
});

test('MariaDB: retention deletes content past the period and keeps what a sanction names', mariadb, async (t) => {
    const { db } = await database(t);
    const closed = (days, more = {}) =>
        insertCase(db, { state: 'closed', closed_at: ago(days), updated_at: ago(days), ...more });
    const cases = {
        // Deleted.
        none: await closed(400),
        endedLongAgo: await closed(400),
        bothEndedLongAgo: await closed(400),
        liftedLongAgo: await closed(400),
        liftedBeforeExpiry: await closed(400),
        justPast: await closed(365, { updated_at: ago(366) }),
        // Kept.
        recent: await closed(100),
        atCutoff: await closed(365),
        open: await insertCase(db, { state: 'open', updated_at: ago(500) }),
        inForce: await closed(400),
        permanent: await closed(400),
        endedRecently: await closed(400),
        latestEndCounts: await closed(400),
        liftedRecently: await closed(400),
        stamped: await closed(400, { content_deleted_at: ago(30), contact: null, summary: '', events: 0 }),
    };
    // justPast closed 365 days and 1 ms ago.
    await db.query('UPDATE support_cases SET closed_at = ? WHERE id = ?', {
        replacements: [ago(365, 1), cases.justPast],
    });
    await sanction(db, cases.endedLongAgo, { expires: ago(400) });
    await sanction(db, cases.bothEndedLongAgo, { expires: ago(500) });
    await sanction(db, cases.bothEndedLongAgo, { expires: ago(366) });
    await sanction(db, cases.liftedLongAgo, { lifted: ago(400) }); // A permanent ban, lifted.
    await sanction(db, cases.liftedBeforeExpiry, { expires: utc(NOW + 100 * DAY), lifted: ago(400) });
    await sanction(db, cases.inForce, { expires: utc(NOW + 10 * DAY) });
    await sanction(db, cases.permanent);
    await sanction(db, cases.endedRecently, { expires: ago(10) });
    await sanction(db, cases.latestEndCounts, { expires: ago(500) });
    await sanction(db, cases.latestEndCounts, { expires: ago(30) });
    await sanction(db, cases.liftedRecently, { lifted: ago(10) });
    // A sanction naming another case keeps nothing here.
    await sanction(db, cases.recent, { expires: utc(NOW + DAY) });

    const before = {};
    for (const [name, id] of Object.entries(cases)) {
        before[name] = { row: await caseState(db, id), events: await eventsOf(db, id) };
    }
    const deletedNames = ['none', 'endedLongAgo', 'bothEndedLongAgo', 'liftedLongAgo', 'liftedBeforeExpiry', 'justPast'];
    const job = jobs(db, { answeredDays: 0 });
    assert.deepEqual(await job.run(), { expired: 0, deleted: deletedNames.length });
    for (const [name, id] of Object.entries(cases)) {
        const row = await caseState(db, id);
        const events = await eventsOf(db, id);
        if (!deletedNames.includes(name)) {
            assert.deepEqual(row, before[name].row, name);
            assert.deepEqual(events, before[name].events, name);
            continue;
        }
        assert.deepEqual(
            row,
            { ...before[name].row, contact: null, summary: '', content_deleted_at: NOW_SQL },
            `${name}: only the content columns and the stamp change; updated_at stays`,
        );
        assert.deepEqual(
            events,
            before[name].events.map((event) => ({ ...event, body: null, attachment: null })),
            `${name}: body and attachment go, details and the rest stay`,
        );
    }
    assert.equal(await job.deleteContent(), 0, 'a stamped case is not selected again');
    const [selected] = await db.query(statements.SELECT_RETAINED, {
        replacements: [utc(NOW - 365 * DAY), utc(NOW - 365 * DAY), 100],
    });
    assert.deepEqual(selected, []);
});

test('MariaDB: a replaced sanction ends when its replacement was issued, a warning when it was issued', mariadb, async (t) => {
    const { db } = await database(t);
    const closed = () => insertCase(db, { state: 'closed', closed_at: ago(400), updated_at: ago(400) });
    const cases = {
        // Deleted.
        replacedLongAgo: await closed(),
        replacementSameCaseEnded: await closed(),
        replacementMissingOld: await closed(),
        warningOld: await closed(),
        liftedRecentlyReplacedLongAgo: await closed(),
        liftedLongAgoReplacedRecently: await closed(),
        // Kept.
        replacedRecently: await closed(),
        replacementSameCase: await closed(),
        replacementMissingRecent: await closed(),
        warningRecent: await closed(),
        liftedRecentlyReplacedRecently: await closed(),
    };
    // A permanent ban naming the case, replaced by a ban issued at `issued` that names `names`.
    const replaced = async (caseId, issued, { names = null, expires = null, lifted = null } = {}) => {
        const replacement = await sanction(db, names, { issued, expires });
        await sanction(db, caseId, { replacedBy: replacement, lifted });
    };
    await replaced(cases.replacedLongAgo, ago(400));
    await replaced(cases.replacedRecently, ago(10));
    // The replacement names the same case: its own end decides.
    await replaced(cases.replacementSameCase, ago(400), { names: cases.replacementSameCase });
    await replaced(cases.replacementSameCaseEnded, ago(450), {
        names: cases.replacementSameCaseEnded,
        expires: ago(400),
    });
    // replaced_by names a row that does not exist: the replaced sanction's own issued_at.
    await sanction(db, cases.replacementMissingOld, { issued: ago(400), replacedBy: '999999' });
    await sanction(db, cases.replacementMissingRecent, { issued: ago(10), replacedBy: '999998' });
    // A warning has no expiry and is never in force.
    await sanction(db, cases.warningOld, { kind: 'warning', issued: ago(400) });
    await sanction(db, cases.warningRecent, { kind: 'warning', issued: ago(10) });
    // Lifted and replaced: the earlier of the two ends counts.
    await replaced(cases.liftedRecentlyReplacedLongAgo, ago(400), { lifted: ago(10) });
    await replaced(cases.liftedLongAgoReplacedRecently, ago(10), { lifted: ago(400) });
    await replaced(cases.liftedRecentlyReplacedRecently, ago(20), { lifted: ago(10) });

    const deleted = [
        'replacedLongAgo',
        'replacementSameCaseEnded',
        'replacementMissingOld',
        'warningOld',
        'liftedRecentlyReplacedLongAgo',
        'liftedLongAgoReplacedRecently',
    ];
    const [selected] = await db.query(statements.SELECT_RETAINED, {
        replacements: [ago(365), ago(365), 100],
    });
    assert.deepEqual(
        selected.map((row) => String(row.id)).sort(),
        deleted.map((name) => cases[name]).sort(),
        'the selection applies the rule',
    );
    assert.equal(await jobs(db, { answeredDays: 0 }).deleteContent(), deleted.length);
    for (const [name, id] of Object.entries(cases)) {
        const row = await caseState(db, id);
        assert.equal(row.content_deleted_at, deleted.includes(name) ? NOW_SQL : null, name);
    }
});

test('MariaDB: a replacement committed after the selection keeps the content by the re-check', mariadb, async (t) => {
    const { db } = await database(t);
    // A ban naming the case, replaced long ago by a ban that names no case: the case is selected.
    const id = await insertCase(db, { state: 'closed', closed_at: ago(400), updated_at: ago(400) });
    const old = await sanction(db, null, { issued: ago(400) });
    const named = await sanction(db, id, { replacedBy: old });
    const held = gate(db, /SELECT c\.id FROM support_cases c/);
    const running = jobs(db, { answeredDays: 0 }).deleteContent();
    await held.arrived;
    held.restore();
    // Before the lock, the replacement is moved to one issued now: the sanction ended recently.
    const recent = await sanction(db, null, { issued: NOW_SQL });
    await db.query('UPDATE sanctions SET replaced_by = ? WHERE id = ?', { replacements: [recent, named] });
    held.release();
    assert.equal(await running, 0);
    assert.equal((await caseState(db, id)).content_deleted_at, null);
});

test('MariaDB: each setting turned off with 0 changes nothing', mariadb, async (t) => {
    const { db } = await database(t);
    const answered = await insertCase(db, { updated_at: ago(100) });
    const closed = await insertCase(db, {
        account_id: 2,
        state: 'closed',
        closed_at: ago(1000),
        updated_at: ago(1000),
    });
    const before = [await caseState(db, answered), await caseState(db, closed)];
    const off = jobs(db, { answeredDays: 0, retentionDays: 0 });
    assert.deepEqual(await off.run(), { expired: 0, deleted: 0 });
    assert.deepEqual([await caseState(db, answered), await caseState(db, closed)], before);
    assert.deepEqual(await jobs(db, { answeredDays: 0 }).run(), { expired: 0, deleted: 1 });
    assert.equal((await caseState(db, answered)).state, 'answered');
    assert.deepEqual(await jobs(db, { retentionDays: 0 }).run(), { expired: 1, deleted: 0 });
    assert.equal((await caseState(db, answered)).content_deleted_at, null);
});

test('MariaDB: a submission that reopened the case before expiry locked it wins', mariadb, async (t) => {
    const { db, connect } = await database(t);
    const id = await insertCase(db, { updated_at: ago(8) });
    // The realm: account row, then case row; the answered case becomes open.
    const realm = await connect();
    await realm.query('BEGIN');
    await realm.query('SELECT id FROM accounts WHERE id = 1 FOR UPDATE');
    await realm.query('SELECT state FROM support_cases WHERE id = ? FOR UPDATE', [id]);
    await realm.query("UPDATE support_cases SET state = 'open', updated_at = ? WHERE id = ?", [NOW_SQL, id]);
    await realm.query(
        `INSERT INTO support_case_events (case_id, kind, author, account_id, body, created_at)
        VALUES (?, 'submission', 'player', 1, 'SECRET more', ?)`,
        [id, NOW_SQL],
    );
    // The job's plain read still selects the committed answered case, then waits for the lock.
    const job = jobs(db);
    const running = job.expire();
    await lockWaiting(db);
    await realm.query('COMMIT');
    assert.equal(await running, 0);
    const row = await caseState(db, id);
    assert.equal(row.state, 'open');
    assert.equal(row.closed_at, null);
    const events = await eventsOf(db, id);
    assert.deepEqual(events.map((event) => event.kind), ['submission', 'reply', 'submission']);
});

test('MariaDB: a submission that comes while expiry holds the case opens a new case', mariadb, async (t) => {
    const { db, connect } = await database(t);
    const id = await insertCase(db, { updated_at: ago(8) });
    const held = gate(db, /INSERT INTO support_case_events/);
    const job = jobs(db);
    const running = job.expire();
    await held.arrived;
    // The realm waits on the account row the job holds.
    const realm = await connect();
    await realm.query('BEGIN');
    const accountLock = realm.query('SELECT id FROM accounts WHERE id = 1 FOR UPDATE');
    await lockWaiting(db);
    held.release();
    assert.equal(await running, 1);
    held.restore();
    await accountLock;
    const [[found]] = await realm.query('SELECT state FROM support_cases WHERE id = ? FOR UPDATE', [id]);
    assert.equal(found.state, 'closed', 'the realm sees the expired case closed');
    // So the submission opens a new case: the slot is free.
    await realm.query(
        `INSERT INTO support_cases (category, state, account_id, channel, opened_at, updated_at)
        VALUES ('help', 'open', 1, 'game', ?, ?)`,
        [NOW_SQL, NOW_SQL],
    );
    await realm.query('COMMIT');
    const events = await eventsOf(db, id);
    assert.equal(events.filter((event) => event.details?.change === 'expired').length, 1);
    const [[{ open }]] = await db.query(
        "SELECT COUNT(*) AS open FROM support_cases WHERE account_id = 1 AND state = 'open'",
    );
    assert.equal(Number(open), 1);
});

// admin's case.reopen (skymist_admin/cases.py): the account named by an unlocked read, the account
// row, then the case row; refused once content_deleted_at is set.
async function adminReopen(connection, id, { held } = {}) {
    await connection.query('BEGIN');
    const [[{ account_id: account }]] = await connection.query(
        'SELECT account_id FROM support_cases WHERE id = ?',
        [id],
    );
    await connection.query('SELECT id FROM accounts WHERE id = ? FOR UPDATE', [account]);
    const caseLock = connection.query(
        'SELECT state, content_deleted_at FROM support_cases WHERE id = ? FOR UPDATE',
        [id],
    );
    await held?.(caseLock);
    const [[row]] = await caseLock;
    if (row.state !== 'closed' || row.content_deleted_at !== null) {
        await connection.query('ROLLBACK');
        return 'CASE_CONTENT_DELETED';
    }
    await connection.query(
        "UPDATE support_cases SET state = 'open', outcome = NULL, closed_at = NULL, updated_at = ? WHERE id = ?",
        [NOW_SQL, id],
    );
    await connection.query(
        `INSERT INTO support_case_events (case_id, kind, author, staff_member_id, details, created_at)
        VALUES (?, 'change', 'staff', 7, '{"change":"reopened"}', ?)`,
        [id, NOW_SQL],
    );
    return 'reopened';
}

test('MariaDB: a reopen before retention locked the case wins and keeps the content', mariadb, async (t) => {
    const { db, connect } = await database(t);
    const id = await insertCase(db, { state: 'closed', closed_at: ago(400), updated_at: ago(400) });
    const admin = await connect();
    assert.equal(await adminReopen(admin, id), 'reopened'); // Not committed yet.
    const job = jobs(db, { answeredDays: 0 });
    const running = job.deleteContent();
    await lockWaiting(db);
    await admin.query('COMMIT');
    assert.equal(await running, 0);
    const row = await caseState(db, id);
    assert.equal(row.state, 'open');
    assert.equal(row.content_deleted_at, null);
    assert.match(row.summary, /SECRET/);
    assert.ok((await eventsOf(db, id)).some((event) => event.body !== null));
});

test('MariaDB: a reopen that comes while retention holds the case is refused', mariadb, async (t) => {
    const { db, connect } = await database(t);
    const id = await insertCase(db, { state: 'closed', closed_at: ago(400), updated_at: ago(400) });
    const held = gate(db, /SET contact = NULL/);
    const job = jobs(db, { answeredDays: 0 });
    const running = job.deleteContent();
    await held.arrived;
    const admin = await connect();
    // admin takes the account row (retention does not hold it), then waits on the case row.
    const outcome = adminReopen(admin, id, {
        held: async () => {
            await lockWaiting(db);
            held.release();
        },
    });
    assert.equal(await running, 1);
    held.restore();
    assert.equal(await outcome, 'CASE_CONTENT_DELETED');
    const row = await caseState(db, id);
    assert.equal(row.state, 'closed');
    assert.equal(row.content_deleted_at, NOW_SQL);
});

test('MariaDB: a sanction written after the selection keeps the content', mariadb, async (t) => {
    const { db } = await database(t);
    const id = await insertCase(db, { state: 'closed', closed_at: ago(400), updated_at: ago(400) });
    const held = gate(db, /SELECT c\.id FROM support_cases c/);
    const running = jobs(db, { answeredDays: 0 }).deleteContent();
    await held.arrived;
    held.restore();
    await sanction(db, id); // A permanent ban naming the case, after the plain read selected it.
    held.release();
    assert.equal(await running, 0);
    const row = await caseState(db, id);
    assert.equal(row.content_deleted_at, null);
    assert.match(row.summary, /SECRET/);
});

test('MariaDB: two replicas at once change each case once and append one expired event each', mariadb, async (t) => {
    const { db, second } = await database(t);
    const answered = [];
    const closed = [];
    for (let i = 0; i < 24; i++) {
        answered.push(await insertCase(db, { category: 'bug', updated_at: ago(8, i) }));
        closed.push(await insertCase(db, {
            category: 'suggestion',
            state: 'closed',
            closed_at: ago(400, i),
            updated_at: ago(400, i),
            events: 3,
        }));
    }
    const a = jobs(db, { batch: 4, retentionDays: 0 });
    const b = jobs(second, { batch: 4, retentionDays: 0 });
    const [x, y] = await Promise.all([a.expire(), b.expire()]);
    t.diagnostic(`expiry: replica a closed ${x}, replica b ${y}`);
    assert.equal(x + y, answered.length, 'each case counted by the replica that closed it');
    const [counts] = await db.query(
        `SELECT case_id, COUNT(*) AS n FROM support_case_events
        WHERE kind = 'change' AND JSON_VALUE(details, '$.change') = 'expired' GROUP BY case_id`,
    );
    assert.equal(counts.length, answered.length);
    assert.ok(counts.every((row) => Number(row.n) === 1), 'one expired event per case');
    assert.equal(a.counts.deadlocks + b.counts.deadlocks, 0);

    const c = jobs(db, { batch: 4, answeredDays: 0 });
    const d = jobs(second, { batch: 4, answeredDays: 0 });
    const [u, v] = await Promise.all([c.deleteContent(), d.deleteContent()]);
    t.diagnostic(`retention: replica c deleted ${u}, replica d ${v}`);
    assert.equal(u + v, closed.length);
    const [[left]] = await db.query(
        `SELECT COUNT(*) AS cases,
            (SELECT COUNT(*) FROM support_case_events e JOIN support_cases k ON k.id = e.case_id
                WHERE k.category = 'suggestion' AND (e.body IS NOT NULL OR e.attachment IS NOT NULL)) AS content
        FROM support_cases WHERE category = 'suggestion' AND content_deleted_at IS NULL`,
    );
    assert.deepEqual([Number(left.cases), Number(left.content)], [0, 0]);
});

test('MariaDB: selections are bounded by the batch, event clearing by the event batch', mariadb, async (t) => {
    const { db } = await database(t);
    for (let i = 0; i < 7; i++) {
        await insertCase(db, { category: 'bug', updated_at: ago(8, i) });
    }
    const big = await insertCase(db, {
        category: 'other',
        state: 'closed',
        closed_at: ago(400),
        updated_at: ago(400),
        events: 5,
    });
    const seen = [];
    const query = db.query.bind(db);
    t.after(() => (db.query = query));
    db.query = async (sql, options) => {
        const result = await query(sql, options);
        seen.push({ sql, options, result });
        return result;
    };
    const job = jobs(db, { batch: 3, eventBatch: 2 });
    assert.deepEqual(await job.run(), { expired: 7, deleted: 1 });
    const selects = seen.filter(({ sql }) => sql === statements.SELECT_ANSWERED);
    assert.deepEqual(selects.map(({ options }) => options.replacements.at(-1)), [3, 3, 3]);
    assert.deepEqual(selects.map(({ result }) => result.length), [3, 3, 1]);
    const clears = seen.filter(({ sql }) => sql === statements.CLEAR_EVENTS);
    assert.deepEqual(clears.map(({ options }) => options.replacements[0].length), [2, 2, 1]);
    assert.ok((await eventsOf(db, big)).every((event) => event.body === null && event.attachment === null));
});

test('MariaDB: each selection uses its index of the case tables', mariadb, async (t) => {
    const { db } = await database(t);
    // A queue with history: mostly closed cases, a third of them already stamped, a few answered.
    const rows = [];
    for (let i = 0; i < 3000; i++) {
        const state = i % 20 === 0 ? 'answered' : i % 20 === 1 ? 'open' : 'closed';
        const days = 1 + (i % 900);
        rows.push([
            ['help', 'report', 'bug', 'suggestion', 'appeal', 'other'][2 + (i % 4)],
            state,
            state === 'closed' ? 'resolved' : null,
            100 + i,
            'game',
            `summary ${i}`,
            ago(days + 1),
            ago(days),
            state === 'closed' ? ago(days) : null,
            state === 'closed' && days > 400 && i % 3 === 0 ? ago(1) : null,
        ]);
    }
    for (let i = 0; i < rows.length; i += 500) {
        const chunk = rows.slice(i, i + 500);
        await db.query(
            `INSERT INTO support_cases (category, state, outcome, account_id, channel, summary, opened_at,
                updated_at, closed_at, content_deleted_at) VALUES ${chunk.map(() => '(?)').join(', ')}`,
            { replacements: chunk },
        );
    }
    // Sanctions: a tenth of them name a case, some ended long ago, some in force, every seventh
    // replaced by the next one, every eleventh a warning.
    const ledger = [];
    for (let i = 0; i < 1500; i++) {
        ledger.push([
            i % 11 === 0 ? 'warning' : 'account-ban',
            100 + i,
            i % 10 === 0 ? 1 + i : null,
            'staff',
            'staff:1',
            ago(800),
            i % 3 === 0 ? null : ago(i % 2 ? 700 : 10),
            i % 7 === 0 ? i + 2 : null,
        ]);
    }
    await db.query(
        `INSERT INTO sanctions (kind, account_id, case_id, origin, issued_by, issued_at, expires_at,
            replaced_by) VALUES ${ledger.map(() => '(?)').join(', ')}`,
        { replacements: ledger },
    );
    // Timelines: three events for each of the first thousand cases.
    for (let first = 1; first <= 1000; first += 250) {
        const events = [];
        for (let caseId = first; caseId < first + 250; caseId++) {
            for (let n = 0; n < 3; n++) {
                events.push([caseId, 'submission', 'player', `text ${n}`, ago(10)]);
            }
        }
        await db.query(
            `INSERT INTO support_case_events (case_id, kind, author, body, created_at)
            VALUES ${events.map(() => '(?)').join(', ')}`,
            { replacements: events },
        );
    }
    await db.query('ANALYZE TABLE support_cases, sanctions, support_case_events');
    const explain = async (sql, replacements) =>
        (await db.query('EXPLAIN ' + sql.replace(/^SET STATEMENT [^ ]+ FOR\s+/, ''), { replacements }))[0];
    const cutoff = ago(7);
    const expiry = await explain(statements.SELECT_ANSWERED, [cutoff, 500]);
    t.diagnostic('expiry plan ' + JSON.stringify(expiry));
    assert.equal(expiry.length, 1);
    assert.equal(expiry[0].key, 'support_cases_queue');
    // state is the index's first column; updated_at is checked in the index (condition pushdown).
    assert.ok(['ref', 'range'].includes(expiry[0].type), expiry[0].type);
    const retained = ago(365);
    const retention = await explain(statements.SELECT_RETAINED, [retained, retained, 500]);
    t.diagnostic('retention plan ' + JSON.stringify(retention));
    assert.equal(retention[0].table, 'c');
    assert.equal(retention[0].key, 'support_cases_closed');
    assert.equal(retention[0].type, 'range');
    const sanctions = retention.find((row) => row.table === 's');
    assert.equal(sanctions?.key, 'sanctions_case');
    // The replacing sanction is read by primary key, one row per sanction naming a case.
    const replacing = retention.find((row) => row.table === 'r');
    assert.equal(replacing?.key, 'PRIMARY');
    assert.equal(replacing?.type, 'eq_ref');
    // The locked steps go by primary key.
    for (const [sql, replacements] of [
        [statements.LOCK_ANSWERED, [cutoff, 1]],
        [statements.LOCK_CLOSED, [retained, 1]],
    ]) {
        const [plan] = await explain(sql.replace(/ FOR UPDATE$/, ''), replacements);
        assert.ok(['const', 'eq_ref'].includes(plan.type), JSON.stringify(plan));
    }
    const [events] = await explain(statements.SELECT_CONTENT, [1, 0, 1000]);
    assert.equal(events.key, 'support_case_events_case');
});

test('MariaDB: the jobs log counts only, never content', mariadb, async (t) => {
    const { db } = await database(t);
    await insertCase(db, { updated_at: ago(8) });
    await insertCase(db, { account_id: 2, state: 'closed', closed_at: ago(400), updated_at: ago(400) });
    const logs = [];
    const logger = {
        info: (message, fields) => logs.push({ message, ...fields }),
        error: (message, fields) => logs.push({ level: 'error', message, ...fields }),
    };
    const job = new CaseJobs({ sequelize: db, logger, now: () => NOW, random: () => 0, minDelay: 1 });
    job.start();
    const started = Date.now();
    while (logs.length < 2 && Date.now() - started < 10000) {
        await sleep(20);
    }
    await job.close();
    assert.deepEqual(logs, [
        { message: 'Support cases expired', expired: 1 },
        { message: 'Support case content deleted', cases: 1 },
    ]);
    // A failure carries the error class and code, not the statement or its values.
    const failing = new CaseJobs({ sequelize: db, logger, now: () => NOW, random: () => 0, minDelay: 1 });
    await insertCase(db, { account_id: 3, updated_at: ago(8) });
    const query = db.query.bind(db);
    t.after(() => (db.query = query));
    db.query = async (sql, options) => {
        if (/UPDATE support_cases/.test(sql)) {
            return query('SELECT summary FROM support_cases WHERE nonexistent = ?', {
                ...options,
                replacements: ['SECRET value'],
            });
        }
        return query(sql, options);
    };
    failing.start();
    while (logs.length < 3 && Date.now() - started < 20000) {
        await sleep(20);
    }
    await failing.close();
    assert.equal(logs[2].message, 'Support case job failed');
    assert.equal(logs[2].code, 'ER_BAD_FIELD_ERROR');
    assert.equal(logs[2].job, 'expiry');
    assert.doesNotMatch(JSON.stringify(logs), SECRET);
});
