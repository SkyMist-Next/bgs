'use strict';
// Support intake and case status on the realm RPC (SkyMist-Next/bgs#30). The tables and the
// rules every writer follows are bgs#29: account rows are locked before case rows (ADR 0003),
// a writer locks the case row FOR UPDATE before it changes the case or appends an event, and
// every change sets updated_at and appends an event in the same transaction.
//
// A submission's text is personal data. It is stored only in the case tables, and it is sent to
// MariaDB as a bound parameter, never inlined: the SQL trace (BGS_SQL_LOG_FILE) logs statements
// without their parameters. No result that the realm RPC journals carries text: support.status
// journals event IDs and fills the text in from the timeline whenever it answers (present()).
const { QueryTypes, Transaction } = require('sequelize');
const { Failure } = require('./contract');

const OPERATIONS = new Set([
    'support.submit',
    'support.status',
    'support.withdraw',
    'support.resolve',
    'support.survey',
    'support.delivered',
]);
const KINDS = new Set(['help', 'bug', 'suggestion', 'report']);
const REASONS = new Set([
    'spam',
    'harassment',
    'real_life_threat',
    'inappropriate_name',
    'inappropriate_battle_tag',
    'hacking',
    'botting',
    'other',
]);
const TEXT_BYTES = 8000;
const NAME_CHARACTERS = 48;
const SUMMARY_CHARACTERS = 160;
const CHAT_ENTRIES = 100;
const CHAT_TEXT_BYTES = 512;
const SURVEY_ITEMS = 15;
const SURVEY_COMMENT_BYTES = 1000;
const HOUR = 3600000;
const DAY = 86400000;
const SURVEY_WINDOW = DAY;
// Per submitting account, over a rolling window. Report submissions from realms count together
// with the Battle.net client's reports (social_reports, social/graph.js report()).
const LIMITS = Object.freeze({
    help: { kinds: ['help'], count: 10, window: HOUR },
    bug: { kinds: ['bug', 'suggestion'], count: 10, window: DAY },
    suggestion: { kinds: ['bug', 'suggestion'], count: 10, window: DAY },
    report: { kinds: ['report'], count: 20, window: DAY },
});
const MAX_SIGNED = 9223372036854775807n;
const MAX_UNSIGNED = 18446744073709551615n;
const MAX_UINT32 = 4294967295;
const ER_DUP_ENTRY = 1062;
const ER_LOCK_DEADLOCK = 1213;

// --- Arguments -------------------------------------------------------------------------------
// A size or shape this service refuses is answered with INVALID_SUBMISSION, so the realm can
// tell the player. Only the envelope stays a protocol error (realm/contract.js).

function invalid() {
    throw new Failure('INVALID_SUBMISSION');
}
function exact(value, keys) {
    if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        Object.keys(value).sort().join(',') !== keys.slice().sort().join(',')
    ) {
        invalid();
    }
}
// A C0 control character other than tab, line feed and carriage return, or DEL: refused in a
// player's text, as admin refuses it in staff text (contracts.case_text). It also bounds the
// encoded request: the characters left escape to at most two bytes in JSON.
function control(value) {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
            return true;
        }
    }
    return false;
}
function text(value, bytes, empty = true) {
    if (
        typeof value !== 'string' ||
        !value.isWellFormed() ||
        Buffer.byteLength(value) > bytes ||
        (!empty && value === '') ||
        control(value)
    ) {
        invalid();
    }
}
function name(value) {
    if (typeof value !== 'string' || !value.isWellFormed()) {
        invalid();
    }
    const length = [...value].length;
    if (length < 1 || length > NAME_CHARACTERS) {
        invalid();
    }
}
function decimal(value, maximum) {
    if (
        typeof value !== 'string' ||
        !/^[1-9][0-9]{0,19}$/.test(value) ||
        BigInt(value) > maximum
    ) {
        invalid();
    }
}
function integer(value, maximum) {
    if (!Number.isInteger(value) || value < 0 || value > maximum) {
        invalid();
    }
}
function submission(args) {
    exact(args, ['kind', 'character', 'text', 'location', 'report', 'chat_log']);
    if (!KINDS.has(args.kind)) {
        invalid();
    }
    exact(args.character, ['id', 'name']);
    decimal(args.character.id, MAX_UNSIGNED);
    name(args.character.name);
    text(args.text, TEXT_BYTES, args.kind === 'report');
    if (args.location !== null) {
        exact(args.location, ['map', 'x', 'y', 'z']);
        integer(args.location.map, MAX_UINT32);
        if (!['x', 'y', 'z'].every((axis) => Number.isFinite(args.location[axis]))) {
            invalid();
        }
    }
    if ((args.kind === 'report') !== (args.report !== null)) {
        invalid();
    }
    if (args.report !== null) {
        exact(args.report, ['reason', 'target']);
        if (!REASONS.has(args.report.reason)) {
            invalid();
        }
        const target = args.report.target;
        exact(target, ['character_id', 'character_name', 'game_account_id']);
        decimal(target.character_id, MAX_UNSIGNED);
        name(target.character_name);
        decimal(target.game_account_id, MAX_SIGNED);
    }
    if (!Array.isArray(args.chat_log) || args.chat_log.length > CHAT_ENTRIES) {
        invalid();
    }
    for (const entry of args.chat_log) {
        exact(entry, ['at', 'text']);
        if (entry.at !== null) {
            integer(entry.at, MAX_UINT32);
        }
        text(entry.text, CHAT_TEXT_BYTES);
    }
}
function survey(args) {
    exact(args, ['answers']);
    const answers = args.answers;
    exact(answers, ['main', 'items', 'comment']);
    integer(answers.main, MAX_UINT32);
    if (!Array.isArray(answers.items) || answers.items.length > SURVEY_ITEMS) {
        invalid();
    }
    for (const item of answers.items) {
        exact(item, ['id', 'rank', 'comment']);
        integer(item.id, MAX_UINT32);
        integer(item.rank, 255);
        text(item.comment, SURVEY_COMMENT_BYTES);
    }
    text(answers.comment, SURVEY_COMMENT_BYTES);
}
// Runs before any SQL, and before the request is fingerprinted: arguments of any shape are only
// walked here, by these bounded checks.
function validate(request) {
    const args = request.arguments;
    switch (request.operation) {
        case 'support.submit':
            submission(args);
            break;
        case 'support.survey':
            survey(args);
            break;
        case 'support.delivered':
            exact(args, ['event_id']);
            decimal(args.event_id, MAX_SIGNED);
            break;
        default:
            exact(args, []);
    }
}

// --- SQL -------------------------------------------------------------------------------------

// Naive UTC with milliseconds, as the columns are DATETIME(3) and admin writes them.
const stamp = (millis) => new Date(millis).toISOString().replace('T', ' ').replace('Z', '');
// ISO-8601 UTC text of a DATETIME(3) column, independent of the driver's time zone handling.
const iso = (column) =>
    `CONCAT(LEFT(DATE_FORMAT(${column}, '%Y-%m-%dT%H:%i:%s.%f'), 23), 'Z')`;
// The first line of the text, cut to 160 characters (code points, as VARCHAR counts them).
const summary = (value) =>
    [...value.split(/\r\n|\r|\n/, 1)[0]].slice(0, SUMMARY_CHARACTERS).join('');

// A report without text is summarized by its reason and its target, cut the same way: the
// reported character from a realm (bgs#30), the reported BattleTag from the Battle.net client
// (bgs#31).
const reportSummary = (text, reason, target) =>
    text === ''
        ? [...`${reason}: ${target}`].slice(0, SUMMARY_CHARACTERS).join('')
        : summary(text);
const opening = (args) =>
    args.kind === 'report'
        ? reportSummary(args.text, args.report.reason, args.report.target.character_name)
        : summary(args.text);

// Every ORDER BY names the qualified column: a result column with the same name, such as
// CAST(id AS CHAR) AS id, would hide it and sort as text.
function select(service, transaction, sql, bind) {
    return service.models.sequelize.query(sql, {
        bind,
        transaction,
        type: QueryTypes.SELECT,
    });
}
async function insert(service, transaction, sql, bind) {
    const [id] = await service.models.sequelize.query(sql, {
        bind,
        transaction,
        type: QueryTypes.INSERT,
    });
    if (typeof id === 'number' && !Number.isSafeInteger(id)) {
        throw new Error('Unsafe insert ID');
    }
    return String(id);
}
async function update(service, transaction, sql, bind) {
    const [, affected] = await service.models.sequelize.query(sql, {
        bind,
        transaction,
        type: QueryTypes.UPDATE,
    });
    return affected;
}
// Account rows first, one at a time in ascending ID order (ADR 0003): ORDER BY does not fix
// the order in which the optimizer takes row locks.
async function lockAccounts(service, transaction, ids) {
    const sorted = [...new Set(ids)].sort((a, b) =>
        BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0,
    );
    for (const id of sorted) {
        const rows = await select(
            service,
            transaction,
            'SELECT id FROM accounts WHERE id = $id FOR UPDATE',
            { id },
        );
        if (!rows.length) {
            throw new Failure('ACCOUNT_UNAVAILABLE');
        }
    }
}
// The account's help or report case that is not closed, locked. The account row is already
// locked, so nobody takes or frees the slot meanwhile.
async function lockOpenCase(service, transaction, category, accountId) {
    const rows = await select(
        service,
        transaction,
        `SELECT CAST(id AS CHAR) AS id, state FROM support_cases
        WHERE open_slot = $slot FOR UPDATE`,
        { slot: category + ':' + accountId },
    );
    return rows[0] ?? null;
}
function appendEvent(service, transaction, event) {
    return insert(
        service,
        transaction,
        `INSERT INTO support_case_events
            (case_id, kind, author, account_id, request_id, body, attachment, details, created_at)
        VALUES ($case_id, $kind, 'player', $account_id, $request_id, $body, $attachment,
            $details, $created_at)`,
        {
            body: null,
            attachment: null,
            ...event,
            details: event.details === null ? null : JSON.stringify(event.details),
        },
    );
}
async function count(service, transaction, accountId, limit, now) {
    const since = stamp(now - limit.window);
    const [events] = await select(
        service,
        transaction,
        `SELECT COUNT(*) AS n FROM support_case_events
        WHERE account_id = $account AND created_at >= $since
            AND kind = 'submission' AND author = 'player'
            AND JSON_VALUE(details, '$.source') = 'realm'
            AND JSON_VALUE(details, '$.kind') IN (${limit.kinds.map((kind) => `'${kind}'`).join(',')})`,
        { account: accountId, since },
    );
    let total = Number(events.n);
    if (limit.kinds.includes('report')) {
        const [reports] = await select(
            service,
            transaction,
            `SELECT COUNT(*) AS n FROM social_reports
            WHERE reporter_id = $account AND created_at >= $since`,
            { account: accountId, since },
        );
        total += Number(reports.n);
    }
    return total;
}

// --- Operations ------------------------------------------------------------------------------

function changeDetails(request, change, extra = {}) {
    return {
        change,
        ...extra,
        source: 'realm',
        realm_uid: request.realm.realm_uid,
    };
}
async function submit(service, request, policy, transaction) {
    const args = request.arguments,
        accountId = policy.account_id,
        now = service.clock(),
        at = stamp(now);
    let subject = accountId,
        game = policy.game_account_id,
        character = args.character;
    if (args.kind === 'report') {
        const target = args.report.target;
        // A game account's parent never changes (admin refuses game-account.reassign), so this
        // unlocked read stays true while the accounts are locked below.
        const [row] = await select(
            service,
            transaction,
            'SELECT CAST(account_id AS CHAR) AS account_id FROM game_accounts WHERE id = $id',
            { id: target.game_account_id },
        );
        if (!row) {
            throw new Failure('TARGET_UNKNOWN');
        }
        if (row.account_id === accountId) {
            throw new Failure('INVALID_SUBMISSION');
        }
        subject = row.account_id;
        game = target.game_account_id;
        character = { id: target.character_id, name: target.character_name };
    }
    // The submitter's row serializes its limit; the subject's row serializes its open slot.
    await lockAccounts(service, transaction, [accountId, subject]);
    const limit = LIMITS[args.kind];
    if ((await count(service, transaction, accountId, limit, now)) >= limit.count) {
        throw new Failure('SUPPORT_LIMIT');
    }
    const caseId = await file(service, transaction, {
        category: args.kind,
        subject,
        at,
        opening: {
            game_account_id: game,
            realm_uid: request.realm.realm_uid,
            character_id: character.id,
            character_name: character.name,
            summary: opening(args),
        },
        opened: changeDetails(request, 'opened', { kind: args.kind }),
        submission: {
            account_id: accountId,
            request_id: request.request_id,
            body: args.text,
            attachment: args.chat_log.length ? JSON.stringify(args.chat_log) : null,
            details: {
                kind: args.kind,
                source: 'realm',
                realm_uid: request.realm.realm_uid,
                character: args.character,
                location: args.location,
                report: args.report,
            },
        },
    });
    // Only a help case is the submitter's own: a reporter learns nothing about the reported
    // account's case, not even whether this report opened it or joined it.
    return { case_id: args.kind === 'help' ? caseId : null };
}
// Joins the subject's help or report case that is not closed, or opens a case; then appends the
// submission. Shared by the realm RPC and the Battle.net client's reports (social/graph.js
// report()), so both write the same shapes. The caller has locked the account rows (ADR 0003):
// the subject's row serializes its open slot. Returns the case ID.
//
// `opening` holds the columns of a new case (game_account_id, realm_uid, character_id,
// character_name, summary), `opened` the details of its `opened` change, and `submission` the
// submission event (account_id, request_id, body, attachment, details); the change carries the
// submission's account_id and request_id.
async function file(service, transaction, { category, subject, at, opening, opened, submission }) {
    let caseId = null;
    if (category === 'help' || category === 'report') {
        const open = await lockOpenCase(service, transaction, category, subject);
        if (open) {
            caseId = open.id;
            // A player's submission to an answered case sets it to open (bgs#29).
            await update(
                service,
                transaction,
                'UPDATE support_cases SET state = \'open\', updated_at = $at WHERE id = $id',
                { at, id: caseId },
            );
        }
    }
    if (caseId === null) {
        caseId = await insert(
            service,
            transaction,
            `INSERT INTO support_cases (category, state, account_id, game_account_id, realm_uid,
                character_id, character_name, channel, summary, escalation, opened_at, updated_at)
            VALUES ($category, 'open', $account_id, $game_account_id, $realm_uid, $character_id,
                $character_name, 'game', $summary, 1, $at, $at)`,
            {
                category,
                account_id: subject,
                game_account_id: opening.game_account_id,
                realm_uid: opening.realm_uid,
                character_id: opening.character_id,
                character_name: opening.character_name,
                summary: opening.summary,
                at,
            },
        );
        await appendEvent(service, transaction, {
            case_id: caseId,
            kind: 'change',
            account_id: submission.account_id,
            request_id: submission.request_id,
            details: opened,
            created_at: at,
        });
    }
    await appendEvent(service, transaction, {
        case_id: caseId,
        kind: 'submission',
        ...submission,
        created_at: at,
    });
    return caseId;
}
async function close(service, request, policy, transaction) {
    const accountId = policy.account_id,
        at = stamp(service.clock());
    // Closing frees the account's open slot: the account row first (ADR 0003).
    await lockAccounts(service, transaction, [accountId]);
    const open = await lockOpenCase(service, transaction, 'help', accountId);
    if (!open) {
        throw new Failure('NO_OPEN_CASE');
    }
    const resolve = request.operation === 'support.resolve';
    if (resolve && open.state !== 'answered') {
        throw new Failure('NO_REPLY');
    }
    const outcome = resolve ? 'resolved' : 'withdrawn';
    await update(
        service,
        transaction,
        `UPDATE support_cases SET state = 'closed', outcome = $outcome, closed_at = $at,
            updated_at = $at WHERE id = $id`,
        { outcome, at, id: open.id },
    );
    await appendEvent(service, transaction, {
        case_id: open.id,
        kind: 'change',
        account_id: accountId,
        request_id: request.request_id,
        details: changeDetails(
            request,
            outcome,
            resolve ? {} : { previous_state: open.state },
        ),
        created_at: at,
    });
    return { case_id: open.id };
}
async function recordSurvey(service, request, policy, transaction) {
    const accountId = policy.account_id,
        now = service.clock(),
        since = stamp(now - SURVEY_WINDOW),
        at = stamp(now);
    const [last] = await select(
        service,
        transaction,
        `SELECT CAST(id AS CHAR) AS id FROM support_cases
        WHERE account_id = $account AND category = 'help' AND state = 'closed'
        ORDER BY closed_at DESC, support_cases.id DESC LIMIT 1`,
        { account: accountId },
    );
    if (!last) {
        return { recorded: false };
    }
    // Appending an event: the case row first. Taking no slot, a survey locks no account row.
    const [row] = await select(
        service,
        transaction,
        `SELECT state, closed_at >= $since AS recent,
            content_deleted_at IS NOT NULL AS deleted
        FROM support_cases WHERE id = $id FOR UPDATE`,
        { id: last.id, since },
    );
    // After retention deleted a case's content, no text is added to it.
    if (row.state !== 'closed' || !Number(row.recent) || Number(row.deleted)) {
        return { recorded: false };
    }
    // One survey per close: another for the same close is not recorded.
    const [earlier] = await select(
        service,
        transaction,
        `SELECT e.id FROM support_case_events e JOIN support_cases c ON c.id = e.case_id
        WHERE e.case_id = $id AND e.kind = 'survey' AND e.created_at >= c.closed_at LIMIT 1`,
        { id: last.id },
    );
    if (earlier) {
        return { recorded: false };
    }
    const answers = request.arguments.answers;
    const comments = answers.items
        .filter((item) => item.comment !== '')
        .map((item) => ({ id: item.id, comment: item.comment }));
    await update(
        service,
        transaction,
        'UPDATE support_cases SET updated_at = $at WHERE id = $id',
        { at, id: last.id },
    );
    // The ranks stay in details; the player's comments are content, which retention removes.
    await appendEvent(service, transaction, {
        case_id: last.id,
        kind: 'survey',
        account_id: accountId,
        request_id: request.request_id,
        body: answers.comment === '' ? null : answers.comment,
        attachment: comments.length ? JSON.stringify(comments) : null,
        details: {
            main: answers.main,
            items: answers.items.map((item) => ({ id: item.id, rank: item.rank })),
            source: 'realm',
            realm_uid: request.realm.realm_uid,
        },
        created_at: at,
    });
    return { recorded: true };
}
async function delivered(service, request, policy, transaction) {
    const [reply] = await select(
        service,
        transaction,
        `SELECT CAST(e.case_id AS CHAR) AS case_id FROM support_case_events e
        JOIN support_cases c ON c.id = e.case_id
        WHERE e.id = $id AND e.kind = 'reply' AND c.account_id = $account`,
        { id: request.arguments.event_id, account: policy.account_id },
    );
    // Another account's event, or one that is not a reply, gets the same answer and no change:
    // the answer tells nothing about events that are not the caller's.
    if (reply) {
        await select(
            service,
            transaction,
            'SELECT id FROM support_cases WHERE id = $id FOR UPDATE',
            { id: reply.case_id },
        );
        await update(
            service,
            transaction,
            `UPDATE support_case_events SET delivered_at = $at
            WHERE id = $id AND delivered_at IS NULL`,
            { at: stamp(service.clock()), id: request.arguments.event_id },
        );
    }
    return {};
}
// A read: it locks nothing. Its journaled result names the events whose text it shows.
//
// The case, its latest submission and its latest reply come from one statement, so from one
// snapshot: under READ COMMITTED each statement reads its own, and a submission from another game
// account of the account committed between separate reads would pair an answered state and its
// reply with the submission that reopened the case. The texts present() reads later by event ID
// do not change, except to NULL by retention.
async function status(service, request, policy, transaction) {
    const accountId = policy.account_id;
    const [oldest] = await select(
        service,
        transaction,
        `SELECT ${iso('MIN(updated_at)')} AS at FROM support_cases
        WHERE state = 'open' AND category = 'help'`,
        {},
    );
    const [row] = await select(
        service,
        transaction,
        `SELECT CAST(c.id AS CHAR) AS id, c.state, ${iso('c.opened_at')} AS opened_at,
            ${iso('c.updated_at')} AS updated_at, c.assigned_to IS NOT NULL AS assigned,
            c.escalation,
            (SELECT CAST(s.id AS CHAR) FROM support_case_events s
                WHERE s.case_id = c.id AND s.kind = 'submission' AND s.author = 'player'
                    AND s.account_id = $account
                ORDER BY s.id DESC LIMIT 1) AS text_event_id,
            CAST(r.id AS CHAR) AS reply_id, ${iso('r.created_at')} AS reply_created_at,
            r.delivered_at IS NOT NULL AS reply_delivered
        FROM support_cases c
        LEFT JOIN support_case_events r ON c.state = 'answered' AND r.id = (
            SELECT l.id FROM support_case_events l WHERE l.case_id = c.id AND l.kind = 'reply'
            ORDER BY l.id DESC LIMIT 1)
        WHERE c.open_slot = $slot`,
        { slot: 'help:' + accountId, account: accountId },
    );
    if (!row) {
        return { case: null, oldest_open_at: oldest.at };
    }
    return {
        case: {
            case_id: row.id,
            state: row.state,
            text_event_id: row.text_event_id ?? null,
            opened_at: row.opened_at,
            updated_at: row.updated_at,
            assigned: Boolean(Number(row.assigned)),
            escalation: Number(row.escalation),
            reply:
                row.reply_id === null
                    ? null
                    : {
                        event_id: row.reply_id,
                        created_at: row.reply_created_at,
                        delivered: Boolean(Number(row.reply_delivered)),
                    },
        },
        oldest_open_at: oldest.at,
    };
}

// The result as the journal keeps it. Validation already ran (validate()).
function execute(service, request, policy, transaction) {
    switch (request.operation) {
        case 'support.submit':
            return submit(service, request, policy, transaction);
        case 'support.status':
            return status(service, request, policy, transaction);
        case 'support.withdraw':
        case 'support.resolve':
            return close(service, request, policy, transaction);
        case 'support.survey':
            return recordSurvey(service, request, policy, transaction);
        case 'support.delivered':
            return delivered(service, request, policy, transaction);
        default:
            throw new Failure('UNSUPPORTED_OPERATION');
    }
}
// The result as the realm gets it, from the journaled one: support.status gets the text of the
// events its journaled result names, read from the timeline on the same transaction.
async function present(service, request, response, transaction) {
    const found = response.result?.case;
    if (request.operation !== 'support.status' || !found) {
        return response;
    }
    const ids = [found.text_event_id, found.reply?.event_id].filter((id) => id);
    const rows = ids.length
        ? await select(
            service,
            transaction,
            `SELECT CAST(id AS CHAR) AS id, body FROM support_case_events
            WHERE case_id = $case AND id IN (${ids.map((_, i) => '$e' + i).join(',')})`,
            { case: found.case_id, ...Object.fromEntries(ids.map((id, i) => ['e' + i, id])) },
        )
        : [];
    // After retention removed it, a text reads as empty.
    const body = (id) => rows.find((row) => row.id === id)?.body ?? '';
    const { text_event_id: textEvent, ...rest } = found;
    return {
        ...response,
        result: {
            ...response.result,
            case: {
                ...rest,
                text: textEvent ? body(textEvent) : '',
                reply: found.reply ? { ...found.reply, text: body(found.reply.event_id) } : null,
            },
        },
    };
}
// A deadlock rolls the whole transaction back. A slot taken meanwhile by a writer that did not
// lock the account row ends this statement with 1062. Either way a retry under the same request
// ID runs again from the start and finds the case: the realm RPC answers it retryable.
function busy(error) {
    const errno = error?.original?.errno ?? error?.parent?.errno ?? error?.errno;
    if (errno === ER_LOCK_DEADLOCK) {
        return true;
    }
    const message = String(error?.original?.sqlMessage ?? error?.original?.message ?? '');
    return errno === ER_DUP_ENTRY && message.includes('support_cases_open_slot');
}
// Every count after the account lock sees what committed before it (bgs#29 README: a plain read
// in REPEATABLE READ may miss a case or submission committed after the transaction's snapshot).
const ISOLATION = Transaction.ISOLATION_LEVELS.READ_COMMITTED;

module.exports = {
    OPERATIONS,
    LIMITS,
    ISOLATION,
    validate,
    execute,
    present,
    busy,
    summary,
    opening,
    // Shared with the Battle.net client's reports (social/graph.js report(), bgs#31).
    control,
    count,
    file,
    reportSummary,
    stamp,
};
