'use strict';

// Each login path records one row at its point of success, and its result,
// error codes and timing are the same whatever the history does.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const loadProto = require('../utils/protobuf');
const { RedisStore } = require('../utils/redis-store');
const { memoryRedis } = require('./support/memory-redis');
const AuthenticationService = require('../services/authentication');
const createRestApp = require('../utils/rest-app');
const { RealmJoin } = require('../realm/join');
const { LoginHistory } = require('../utils/login-history');
const { realmFixture, REALM_UID } = require('./support/realm-join-fixture');

const root = loadProto('proto/bgs/low/pb/client/authentication_service.proto');
const LogonResult = root.lookupType('bgs.protocol.authentication.v1.LogonResult');
const EntityId = root.lookupType('bgs.protocol.EntityId');
const WOW = 0x576f57;
const ACCOUNT = '9007199254740993';
const GAME = '9007199254740993';
const quiet = { info() {}, debug() {}, error() {} };

// What the history does: nothing at all, or misbehave in each way it could.
const BEHAVIOURS = {
    absent: () => undefined,
    throws: () => ({
        record() {
            throw new Error('history threw');
        },
    }),
    rejects: () => ({ record: () => Promise.reject(new Error('history rejected')) }),
    hangs: () => ({ record: () => new Promise(() => {}) }),
    'insert rejects': () =>
        new LoginHistory({
            sequelize: { query: async () => Promise.reject(new Error('insert rejected')) },
            logger: quiet,
        }),
    'insert hangs': () =>
        new LoginHistory({
            sequelize: { query: () => new Promise(() => {}) },
            logger: quiet,
            insertTimeout: 60000,
        }),
};

function spy() {
    const entries = [];
    return { entries, record: (entry) => void entries.push(entry) };
}

async function withoutUnhandledRejections(run) {
    let unhandled = 0;
    const onUnhandled = () => unhandled++;
    process.on('unhandledRejection', onUnhandled);
    try {
        await run();
        await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(unhandled, 0);
    } finally {
        process.removeListener('unhandledRejection', onUnhandled);
    }
}

// The insert of a real LoginHistory is still pending when the login has finished.
function assertNotWaitedFor(name, history) {
    if (name === 'insert hangs') {
        assert.ok(history.inFlight.size > 0);
    }
}

function authentication(history, { banned = false } = {}) {
    const redis = memoryRedis();
    const store = {
        ...redis,
        createReconnectCredential: RedisStore.prototype.createReconnectCredential,
        consumeReconnectCredential: RedisStore.prototype.consumeReconnectCredential,
        getLoginTicket: async () => ({
            accountId: ACCOUNT,
            program: 'WoW',
            connectionId: 'web-connection',
            address: '::ffff:192.0.2.5',
            applicationVersion: '15595',
        }),
    };
    const account = {
        entityId: EntityId.fromObject({ high: '72057594037927936', low: ACCOUNT }),
        id: ACCOUNT,
        battleTag: 'Demo#1234',
        isBanned: banned,
        gameAccounts: [
            {
                program: 'WoW',
                region: 1,
                expansion: 3,
                entityId: EntityId.fromObject({ high: '144115196671098711', low: '9007199254740995' }),
            },
        ],
    };
    const messages = [];
    const service = new AuthenticationService({
        logger: quiet,
        models: {
            Account: { findOne: async () => account },
            GameAccount: {},
            IPBan: { findOne: async () => null },
            ipBansEnabled: true,
            loginHistory: history,
        },
        store,
        amqpConnection: {
            createChannel: async () => ({
                sendToQueue: (...args) => messages.push(args) && true,
                close: async () => {},
            }),
        },
    });
    const sessions = new Map([
        [
            'first',
            {
                accountId: ACCOUNT,
                address: '2001:db8::7',
                applicationVersion: 15595,
                credentialVersion: '1',
                authenticatorGeneration: '0',
                authenticatorVerifiedAt: 0,
            },
        ],
    ]);
    service.sessions.open = async (identity, value) => {
        sessions.set(identity.connectionId, {
            accountId: String(value.accountId),
            address: identity.address,
            applicationVersion: value.applicationVersion,
            ...value.proof,
        });
    };
    service.sessions.resolve = async (context) => {
        const session = sessions.get(context.identity.connectionId);
        if (!session) {
            throw 0xa;
        }
        return { ...session, connectionId: context.identity.connectionId };
    };
    const outcome = (returned) => {
        assert.equal(messages.length, 1, 'exactly one OnLogonComplete');
        const result = LogonResult.decode(messages.splice(0)[0][1]);
        return {
            returned,
            errorCode: result.errorCode,
            account: result.accountId?.low?.toString() ?? null,
            games: result.gameAccountId.map((id) => id.low.toString()),
            sessionKeyBytes: result.sessionKey?.length ?? 0,
        };
    };
    return {
        async web() {
            return outcome(
                await service.VerifyWebCredential({
                    identity: { connectionId: 'web-connection', address: '::ffff:192.0.2.5' },
                    queueName: 'client',
                    request: { webCredentials: Buffer.from('ticket') },
                }),
            );
        },
        async reconnect() {
            const issuing = {
                identity: { connectionId: 'first', address: '2001:db8::7' },
                request: { program: WOW },
                response: {},
            };
            assert.equal(await service.GenerateWebCredentials(issuing), 0);
            return outcome(
                await service.Logon({
                    identity: { connectionId: 'second', address: '2001:db8::7' },
                    queueName: 'client',
                    request: {
                        program: 'WoW',
                        platform: 'Wn64',
                        applicationVersion: 15595,
                        cachedWebCredentials: issuing.response.webCredentials,
                    },
                }),
            );
        },
    };
}

test('a client session authenticated by web credential or reconnect records one client row', async () => {
    const history = spy();
    const auth = authentication(history);
    assert.equal((await auth.web()).errorCode, 0);
    assert.equal((await auth.reconnect()).errorCode, 0);
    assert.deepEqual(history.entries, [
        { event: 'client', accountId: ACCOUNT, address: '::ffff:192.0.2.5', build: 15595 },
        { event: 'client', accountId: ACCOUNT, address: '2001:db8::7', build: 15595 },
    ]);

    const refused = spy();
    const banned = authentication(refused, { banned: true });
    assert.equal((await banned.web()).errorCode, 0xa);
    assert.deepEqual(refused.entries, [], 'a refused logon records nothing');
});

test('authentication returns the same result whatever the history does', async () => {
    const expected = {
        web: await authentication(undefined).web(),
        reconnect: await authentication(undefined).reconnect(),
        banned: await authentication(undefined, { banned: true }).web(),
    };
    assert.equal(expected.web.errorCode, 0);
    assert.equal(expected.web.sessionKeyBytes, 64);
    await withoutUnhandledRejections(async () => {
        for (const [name, make] of Object.entries(BEHAVIOURS)) {
            const history = make();
            assert.deepEqual(await authentication(history).web(), expected.web, name);
            assertNotWaitedFor(name, history);
            assert.deepEqual(await authentication(history).reconnect(), expected.reconnect, name);
            assert.deepEqual(
                await authentication(history, { banned: true }).web(),
                expected.banned,
                name,
            );
        }
    });
});

async function web(t, history, { authenticator = false, password = true } = {}) {
    const writes = [];
    const account = { id: ACCOUNT, hash: 'controlled' };
    const app = createRestApp({
        models: {
            ipBansEnabled: true,
            IPBan: { findOne: async () => null },
            Account: { findOne: async () => account, findByPk: async () => account },
            loginHistory: history,
        },
        store: {
            getLoginTicket: async () => ({
                ticket: 'ticket-value',
                program: 'WoW',
                address: '::ffff:192.0.2.1',
                applicationVersion: '15595',
                ...(authenticator && {
                    authenticatorPending: JSON.stringify({
                        accountId: ACCOUNT,
                        expiresAt: Math.floor(Date.now() / 1000) + 60,
                        challenge: 'c',
                    }),
                }),
            }),
            authorizeLoginTicket: async (ticket, accountId) => void writes.push(accountId),
        },
        logger: quiet,
        isReady: () => true,
        compare: async () => password,
        authenticator: { key: Buffer.alloc(32), verify: async () => ({ authenticatorVerifiedAt: 1 }) },
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(
        () =>
            new Promise((resolve) => {
                server.closeAllConnections();
                server.close(resolve);
            }),
    );
    const inputs = authenticator
        ? [{ input_id: 'authenticator_token', value: '12345678' }]
        : [
            { input_id: 'account_name', value: 'demo@example.test' },
            { input_id: 'password', value: 'password' },
        ];
    const response = await fetch(`http://127.0.0.1:${server.address().port}/bnetserver/login/ticket`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ inputs }),
    });
    return { status: response.status, body: await response.json(), writes };
}

test('a successful web login records one web row with the ticket address, after the password or the authenticator', async (t) => {
    const history = spy();
    assert.equal((await web(t, history)).body.authentication_state, 'DONE');
    assert.equal((await web(t, history, { authenticator: true })).body.authentication_state, 'DONE');
    assert.equal((await web(t, history, { password: false })).body.authentication_state, 'LOGIN');
    const entry = { event: 'web', accountId: ACCOUNT, address: '::ffff:192.0.2.1', build: '15595' };
    assert.deepEqual(history.entries, [entry, entry]);
});

test('web login returns the same result whatever the history does', async (t) => {
    const cases = [{}, { authenticator: true }, { password: false }];
    const expected = [];
    for (const options of cases) {
        expected.push(await web(t, undefined, options));
    }
    assert.deepEqual(expected[0], {
        status: 200,
        body: { login_ticket: 'ticket-value', authentication_state: 'DONE' },
        writes: [ACCOUNT],
    });
    await withoutUnhandledRejections(async () => {
        for (const [name, make] of Object.entries(BEHAVIOURS)) {
            const history = make();
            for (const [i, options] of cases.entries()) {
                assert.deepEqual(await web(t, history, options), expected[i], name);
            }
            assertNotWaitedFor(name, history);
        }
    });
});

const ADDRESS = 0x01010001;
async function join(history, build, change) {
    const f = realmFixture(build);
    f.models.loginHistory = history;
    const realmJoin = new RealmJoin({
        store: f.redis,
        models: f.models,
        realmDirectory: f.realmDirectory,
    });
    const ticket = await realmJoin.issueListTicket(f.context, {
        gameAccountId: GAME,
        clientInfo: f.clientInfo(),
    });
    Object.assign(f.rows[0], change);
    try {
        const joined = await realmJoin.join(f.context, ticket, ADDRESS, build);
        return {
            endpoints: joined.endpoints,
            ticketBytes: joined.ticket.length,
            joinSecretBytes: joined.joinSecret?.length,
            accountName: joined.accountName,
            sessionKeyBytes: joined.sessionKey?.length,
        };
    } catch (error) {
        return { error };
    }
}

test('an issued realm join ticket records one join row with game account and realm', async () => {
    const history = spy();
    for (const build of [26972, 15595]) {
        assert.equal((await join(history, build)).ticketBytes, 20);
    }
    assert.deepEqual((await join(history, 26972, { available: 0 })).error, 0x80000075);
    assert.deepEqual(
        history.entries,
        [26972, 15595].map((build) => ({
            event: 'join',
            accountId: '1',
            gameAccountId: GAME,
            realmUid: REALM_UID,
            address: '127.0.0.1',
            build,
        })),
    );
});

test('realm join returns the same result whatever the history does', async () => {
    const cases = [[26972], [15595], [26972, { available: 0 }]];
    const expected = [];
    for (const [build, change] of cases) {
        expected.push(await join(undefined, build, change));
    }
    assert.equal(expected[0].ticketBytes, 20);
    assert.equal(expected[2].error, 0x80000075);
    await withoutUnhandledRejections(async () => {
        for (const [name, make] of Object.entries(BEHAVIOURS)) {
            const history = make();
            for (const [i, [build, change]] of cases.entries()) {
                assert.deepEqual(await join(history, build, change), expected[i], name);
            }
            assertNotWaitedFor(name, history);
        }
    });
});
