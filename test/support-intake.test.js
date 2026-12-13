'use strict';
// Support intake on the realm RPC (SkyMist-Next/bgs#30): what the service refuses before any
// SQL, and what it changes on the paths that are not support operations. What the operations
// write is in support-intake-sql.test.js, against MariaDB.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { validate: validateEnvelope, Failure, LIMIT } = require('../realm/contract');
const support = require('../realm/support');
const RealmService = require('../realm/service');
const RealmReceiver = require('../realm/receiver');

const uid = '11111111-1111-4111-8111-111111111111';
const GAME = '9007199254740993';

function envelope(operation, args, game = GAME) {
    return {
        version: 1,
        request_id: uid,
        operation,
        deadline: new Date(Date.now() + 10000).toISOString(),
        realm: { namespace: 'test', realm_uid: uid, pod_uid: uid, instance_id: uid },
        game_account_id: game,
        session_id: uid,
        generation: '1',
        arguments: args,
    };
}
const properties = {
    contentType: 'application/json',
    correlationId: uid,
    userId: 'realm-' + uid,
    replyTo: 'realm.reply.' + uid + '.' + uid,
};
const wire = (request) => validateEnvelope(Buffer.from(JSON.stringify(request)), properties);

function submission(overrides = {}) {
    return {
        kind: 'help',
        character: { id: '18446744073709551615', name: 'Thrall' },
        text: 'I am stuck\nin a wall',
        location: { map: 0, x: -8949.95, y: -132.49, z: 83.53 },
        report: null,
        chat_log: [],
        ...overrides,
    };
}
function report(overrides = {}) {
    return submission({
        kind: 'report',
        text: '',
        report: {
            reason: 'spam',
            target: { character_id: '7', character_name: 'Spammer', game_account_id: '42' },
        },
        ...overrides,
    });
}
const survey = (answers = {}) => ({
    answers: { main: 1, items: [{ id: 2, rank: 5, comment: '' }], comment: '', ...answers },
});
const check = (operation, args) => support.validate(envelope(operation, args));
const refused = (operation, args) =>
    assert.throws(() => check(operation, args), (error) => {
        assert.ok(error instanceof Failure);
        assert.equal(error.code, 'INVALID_SUBMISSION');
        assert.equal(error.retryable, false);
        return true;
    });

test('the envelope of a support operation is checked as for every operation, its arguments are not', () => {
    for (const operation of support.OPERATIONS) {
        // Any arguments pass the protocol check: the service answers what it refuses.
        for (const args of [{}, [], null, 'text', { extra: true }]) {
            assert.equal(wire(envelope(operation, args)).operation, operation);
        }
        // An open session is needed: game account 0 stays a protocol error, as a bad envelope.
        assert.throws(() => wire(envelope(operation, {}, '0')), { code: 'INVALID_ID' });
        assert.throws(() => wire({ ...envelope(operation, {}), extra: true }), {
            code: 'INVALID_FIELDS',
        });
    }
});

test('a submission is accepted at each bound and refused one past it', () => {
    check('support.submit', submission());
    check('support.submit', submission({ text: 'a'.repeat(8000) }));
    check('support.submit', submission({ text: 'é'.repeat(4000) })); // 8000 bytes
    refused('support.submit', submission({ text: 'a'.repeat(8001) }));
    refused('support.submit', submission({ text: 'é'.repeat(4000) + 'a' }));
    check('support.submit', submission({ character: { id: '1', name: 'ä'.repeat(48) } }));
    refused('support.submit', submission({ character: { id: '1', name: 'a'.repeat(49) } }));
    refused('support.submit', submission({ character: { id: '1', name: '' } }));
    check('support.submit', submission({ location: null }));
    const entry = { at: 4294967295, text: 'b'.repeat(512) };
    check('support.submit', submission({ chat_log: Array(100).fill(entry) }));
    refused('support.submit', submission({ chat_log: Array(101).fill(entry) }));
    refused('support.submit', submission({ chat_log: [{ ...entry, text: 'b'.repeat(513) }] }));
    check('support.submit', submission({ chat_log: [{ at: null, text: '' }] }));
    for (const kind of ['bug', 'suggestion']) {
        check('support.submit', submission({ kind }));
    }
    check('support.submit', report());
    check('support.submit', report({ text: 'He keeps advertising gold' }));
});

test('a submission of any other shape is refused with INVALID_SUBMISSION', () => {
    const base = submission();
    const variants = [
        null,
        [],
        { ...base, extra: true },
        Object.fromEntries(Object.entries(base).filter(([key]) => key !== 'chat_log')),
        { ...base, kind: 'lag' },
        { ...base, text: '' }, // empty only for a report
        { ...base, kind: 'bug', text: '' },
        { ...base, text: 'lone \ud800 surrogate' },
        { ...base, text: 12 },
        { ...base, character: { id: '0', name: 'Thrall' } },
        { ...base, character: { id: '18446744073709551616', name: 'Thrall' } },
        { ...base, character: { id: 5, name: 'Thrall' } },
        { ...base, character: { id: '5' } },
        { ...base, location: { map: 0, x: 1, y: 2 } },
        { ...base, location: { map: -1, x: 1, y: 2, z: 3 } },
        { ...base, location: { map: 0, x: '1', y: 2, z: 3 } },
        { ...base, location: [] },
        { ...base, report: report().report }, // a report only with kind report
        { ...base, chat_log: null },
        { ...base, chat_log: [{ at: -1, text: '' }] },
        { ...base, chat_log: [{ at: 1.5, text: '' }] },
        { ...base, chat_log: [{ at: 1 }] },
        { ...report(), report: null },
        { ...report(), report: { ...report().report, reason: 'griefing' } },
        { ...report(), report: { reason: 'spam', target: { game_account_id: '42' } } },
        {
            ...report(),
            report: {
                reason: 'spam',
                target: { character_id: '7', character_name: 'Spammer', game_account_id: '0' },
            },
        },
        {
            ...report(),
            report: {
                reason: 'spam',
                target: {
                    character_id: '7',
                    character_name: 'Spammer',
                    game_account_id: '9223372036854775808',
                },
            },
        },
    ];
    for (const args of variants) {
        refused('support.submit', args);
    }
    for (const reason of [
        'spam',
        'harassment',
        'real_life_threat',
        'inappropriate_name',
        'inappropriate_battle_tag',
        'hacking',
        'botting',
        'other',
    ]) {
        check('support.submit', report({ report: { ...report().report, reason } }));
    }
});

test('the other operations take exactly their arguments', () => {
    for (const operation of ['support.status', 'support.withdraw', 'support.resolve']) {
        check(operation, {});
        refused(operation, { extra: true });
        refused(operation, null);
        refused(operation, []);
    }
    check('support.delivered', { event_id: '9223372036854775807' });
    for (const event_id of ['0', '9223372036854775808', 5, '05', null]) {
        refused('support.delivered', { event_id });
    }
    refused('support.delivered', {});
    check('support.survey', survey());
    const item = { id: 4294967295, rank: 255, comment: 'c'.repeat(1000) };
    check('support.survey', survey({ items: Array(15).fill(item), comment: 'd'.repeat(1000) }));
    refused('support.survey', survey({ items: Array(16).fill(item) }));
    refused('support.survey', survey({ items: [{ ...item, comment: 'c'.repeat(1001) }] }));
    refused('support.survey', survey({ comment: 'd'.repeat(1001) }));
    refused('support.survey', survey({ items: [{ ...item, rank: 256 }] }));
    refused('support.survey', survey({ items: [{ id: 1, rank: 1 }] }));
    refused('support.survey', survey({ main: -1 }));
    refused('support.survey', { answers: { main: 1, items: [] } });
    refused('support.survey', {});
});

test('text holds no control character other than tab and line breaks', () => {
    const allowed = 'a\tb\nc\r\nd';
    check('support.submit', submission({ text: allowed, chat_log: [{ at: 1, text: allowed }] }));
    check('support.survey', survey({ items: [{ id: 1, rank: 1, comment: allowed }], comment: allowed }));
    for (let code = 0; code < 0x20; code++) {
        if ([0x09, 0x0a, 0x0d].includes(code)) {
            continue;
        }
        const bad = 'a' + String.fromCharCode(code) + 'b';
        refused('support.submit', submission({ text: bad }));
        refused('support.submit', submission({ chat_log: [{ at: 1, text: bad }] }));
        refused('support.survey', survey({ comment: bad }));
        refused('support.survey', survey({ items: [{ id: 1, rank: 1, comment: bad }] }));
    }
    for (const bad of ['\u007f', 'x\u007fy']) {
        refused('support.submit', submission({ text: bad }));
        refused('support.submit', report({ text: bad }));
        refused('support.submit', submission({ chat_log: [{ at: null, text: bad }] }));
        refused('support.survey', survey({ comment: bad }));
        refused('support.survey', survey({ items: [{ id: 1, rank: 1, comment: bad }] }));
    }
    // C1 controls and other non-ASCII are text.
    check('support.submit', submission({ text: 'a\u0085b c d' }));
});

test('a maximal valid submission, encoded as the realm sends it, stays under the message limit', (t) => {
    // Among the characters a text may hold, '"' (like '\\', tab and line breaks) escapes to the
    // most JSON bytes per UTF-8 byte: two. Non-ASCII is written as UTF-8, unescaped, by the
    // realm's rapidjson Writer and by JSON.stringify alike. Names keep control characters, which
    // escape to six bytes (\u0001).
    const worst = '"';
    const name = '\u0001'.repeat(48);
    const request = {
        ...envelope('support.submit', {
            kind: 'report',
            character: { id: '18446744073709551615', name },
            text: worst.repeat(8000),
            location: { map: 4294967295, x: -1.7976931348623157e308, y: -2.2250738585072014e-308, z: -Number.MAX_VALUE },
            report: {
                reason: 'inappropriate_battle_tag',
                target: {
                    character_id: '18446744073709551615',
                    character_name: name,
                    game_account_id: '9223372036854775807',
                },
            },
            chat_log: Array(100).fill({ at: 4294967295, text: worst.repeat(512) }),
        }, '9223372036854775807'),
        realm: { namespace: 'n'.repeat(63), realm_uid: uid, pod_uid: uid, instance_id: uid },
        generation: '9223372036854775807',
    };
    const body = Buffer.from(JSON.stringify(request));
    t.diagnostic(`maximal submission: ${body.length} bytes of ${LIMIT}`);
    assert.ok(body.length < LIMIT, `${body.length} bytes`);
    support.validate(validateEnvelope(body, properties));
    // One character more anywhere in a text is refused, not dropped.
    refused('support.submit', { ...request.arguments, text: worst.repeat(8001) });
    // What bounds it is the control rule: with control characters (six bytes each) the same
    // submission would pass the limit and be dropped without an answer.
    const control = {
        ...request,
        arguments: {
            ...request.arguments,
            text: '\u0001'.repeat(8000),
            chat_log: Array(100).fill({ at: 4294967295, text: '\u0001'.repeat(512) }),
        },
    };
    const oversized = Buffer.byteLength(JSON.stringify(control));
    t.diagnostic(`with control characters: ${oversized} bytes`);
    assert.ok(oversized > LIMIT);
    refused('support.submit', control.arguments);
});

test('a summary is the first line of the text, cut to 160 characters', () => {
    assert.equal(support.summary('first\nsecond'), 'first');
    assert.equal(support.summary('first\r\nsecond'), 'first');
    assert.equal(support.summary('first\rsecond'), 'first');
    assert.equal(support.summary(''), '');
    assert.equal(support.summary('\nsecond'), '');
    assert.equal(support.summary('x'.repeat(200)), 'x'.repeat(160));
    // Characters, not UTF-16 units or bytes: VARCHAR(160) counts code points.
    assert.equal(support.summary('😀'.repeat(200)), '😀'.repeat(160));
});

test('a report without text is summarized by its reason and the reported character', () => {
    assert.equal(support.opening(report()), 'spam: Spammer');
    assert.equal(support.opening(report({ text: 'first\nsecond' })), 'first');
    assert.equal(support.opening(submission({ text: 'help\nme' })), 'help');
    const long = report();
    long.report = {
        reason: 'inappropriate_battle_tag',
        target: { character_id: '7', character_name: '😀'.repeat(200), game_account_id: '42' },
    };
    // Longer than any valid name, to show the cut: 160 characters.
    assert.equal(support.opening(long), 'inappropriate_battle_tag: ' + '😀'.repeat(134));
});

test('a deadlock, or the open slot taken by another writer, is answered retryable', () => {
    const sequelizeError = (errno, sqlMessage = '') => ({ original: { errno, sqlMessage } });
    assert.equal(support.busy(sequelizeError(1213)), true);
    assert.equal(
        support.busy(
            sequelizeError(1062, "Duplicate entry 'help:7' for key 'support_cases_open_slot'"),
        ),
        true,
    );
    assert.equal(
        support.busy(sequelizeError(1062, "Duplicate entry 'x' for key 'PRIMARY'")),
        false,
    );
    assert.equal(support.busy(sequelizeError(1205)), false);
    assert.equal(support.busy(new Failure('SUPPORT_LIMIT')), false);
    assert.equal(support.busy(undefined), false);
});

// Every model or SQL access fails the test.
const noSQL = () =>
    new Proxy(
        {},
        {
            get: (_, name) => {
                throw new Error('unexpected SQL access to ' + String(name));
            },
        },
    );

test('refused arguments are answered before any SQL, and the receiver replies instead of dropping', async () => {
    const service = new RealmService({ models: noSQL(), store: noSQL(), realmDirectory: null });
    await assert.rejects(
        service.execute(envelope('support.submit', submission({ text: '' }))),
        { code: 'INVALID_SUBMISSION', retryable: false },
    );
    const replies = [],
        settled = [];
    const channel = {
        sendToQueue: (queue, payload, options, confirm) => {
            replies.push(JSON.parse(payload));
            confirm(null);
        },
        ack: () => settled.push('ack'),
        nack: (message, all, requeue) => settled.push(requeue ? 'requeue' : 'drop'),
    };
    const receiver = new RealmReceiver(service, { isAccepting: () => true, onFatal: () => {} });
    receiver.channel = channel;
    const message = (args) => ({
        content: Buffer.from(JSON.stringify(envelope('support.submit', args))),
        properties,
    });
    await receiver.receive(message({ kind: 'help' }));
    assert.deepEqual(replies, [
        {
            version: 1,
            request_id: uid,
            status: 'rejected',
            error: { code: 'INVALID_SUBMISSION', retryable: false },
        },
    ]);
    assert.deepEqual(settled, ['ack']);
});

test('only support operations change the realm RPC transaction', async () => {
    // A recording substitute for the journal and session rows: enough for account.policy to
    // run through execute(). Authorization itself is covered by realm-authority.test.js.
    const calls = [];
    const request = envelope('account.policy', { address: '127.0.0.1' });
    const row = (name) => ({
        bulkCreate: async () => calls.push(name + '.bulkCreate'),
        findOne: async () => {
            calls.push(name + '.findOne');
            return name === 'RealmRPCOutcome'
                ? { fingerprint: require('../realm/contract').fingerprint(request), response: null }
                : {
                    game_account_id: GAME,
                    generation: '1',
                    session_id: uid,
                    realm_uid: uid,
                    pod_uid: uid,
                    instance_id: uid,
                    pending_request_id: null,
                };
        },
        update: async () => calls.push(name + '.update'),
    });
    const transactions = [];
    const models = {
        RealmRPCOutcome: row('RealmRPCOutcome'),
        GameAccountSession: row('GameAccountSession'),
        sequelize: {
            transaction: async (options, work) => {
                transactions.push(options);
                return work({ LOCK: { UPDATE: 'UPDATE' } });
            },
            query: async (sql) => {
                calls.push(sql);
                return [];
            },
        },
    };
    const service = new RealmService({ models, store: noSQL(), realmDirectory: null });
    service.authorize = async () => ({ account_id: '1', game_account_id: GAME });
    const response = await service.execute(request);
    assert.equal(response.status, 'success');
    // No isolation level and no statement beyond the journal and session rows.
    assert.deepEqual(transactions, [{}]);
    assert.deepEqual(calls, [
        'RealmRPCOutcome.bulkCreate',
        'RealmRPCOutcome.findOne',
        'GameAccountSession.bulkCreate',
        'GameAccountSession.findOne',
        'RealmRPCOutcome.update',
    ]);
});

test('a busy support operation is answered retryable and the worker keeps running', async () => {
    // The receiver's own guard: a non-Failure error stops the worker; a Failure is answered.
    const fatal = [];
    const receiver = new RealmReceiver(
        { execute: async () => Promise.reject(new Failure('SUPPORT_BUSY', true)) },
        { isAccepting: () => true, onFatal: (error) => fatal.push(error) },
    );
    const replies = [];
    receiver.channel = Object.assign(new EventEmitter(), {
        sendToQueue: (queue, payload, options, confirm) => {
            replies.push(JSON.parse(payload));
            confirm(null);
        },
        ack: () => {},
        nack: () => assert.fail('a support request was dropped'),
    });
    await receiver.receive({
        content: Buffer.from(JSON.stringify(envelope('support.status', {}))),
        properties,
    });
    assert.deepEqual(replies[0].error, { code: 'SUPPORT_BUSY', retryable: true });
    assert.deepEqual(fatal, []);
});
