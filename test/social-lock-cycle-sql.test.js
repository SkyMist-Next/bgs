'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomBytes, randomUUID } = require('node:crypto');
const { Sequelize, DataTypes } = require('sequelize');
const SocialRuntime = require('../social/runtime');

const OBJECT = '18446744073709551615';
const LOCK_WAIT_SECONDS = 3;

// Redis holds only client session ownership here; every lock is real InnoDB.
function memoryStore() {
    const rows = new Map();
    const client = {
        get: async (key) => rows.get(key) ?? null,
        getEx: async (key) => rows.get(key) ?? null,
        pTTL: async (key) => (rows.has(key) ? 300000 : -2),
        set: async (key, value) => {
            rows.set(key, value);
            return 'OK';
        },
    };
    return { run: async (work) => work(client) };
}

function modelsFor(sequelize) {
    return {
        sequelize,
        Account: sequelize.define(
            'Account',
            {
                id: { type: DataTypes.BIGINT, primaryKey: true },
                battleTag: { type: DataTypes.STRING, allowNull: false },
            },
            { tableName: 'accounts', timestamps: false, underscored: true },
        ),
        ...require('../models/socialruntime')(sequelize, DataTypes),
    };
}

// Explicit opt-in: an existing disposable loopback MariaDB, never a shared schema.
// BGS_SOCIAL_TEST_PORT=33317 node --test test/social-lock-cycle-sql.test.js
test(
    'reconciliation and Unsubscribe cannot wait on each other through a projection Account lock',
    { skip: !process.env.BGS_SOCIAL_TEST_PORT, timeout: 60000 },
    async (t) => {
        const port = Number(process.env.BGS_SOCIAL_TEST_PORT);
        assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
        const database = 'social_lock_cycle_test_' + randomBytes(6).toString('hex');
        const options = {
            dialect: 'mysql',
            host: '127.0.0.1',
            port,
            logging: false,
            dialectOptions: {
                supportBigNumbers: true,
                bigNumberStrings: true,
                jsonStrings: true,
            },
            pool: { max: 2, acquire: 10000 },
            retry: { max: 0 },
        };
        const admin = new Sequelize('', 'root', '', { ...options, pool: { max: 1 } });
        const [[{ previous }]] = await admin.query(
            'SELECT @@GLOBAL.innodb_lock_wait_timeout AS previous',
        );
        // Global, so that every replica connection opened below inherits the short wait.
        await admin.query(`SET GLOBAL innodb_lock_wait_timeout = ${LOCK_WAIT_SECONDS}`);
        const connections = [
            new Sequelize(database, 'root', '', options),
            new Sequelize(database, 'root', '', options),
        ];
        t.after(async () => {
            try {
                for (const sequelize of connections) {
                    await sequelize.close();
                }
                await admin.query(`DROP DATABASE IF EXISTS ${database}`);
                await admin.query(
                    `SET GLOBAL innodb_lock_wait_timeout = ${Number(previous)}`,
                );
            } finally {
                await admin.close();
            }
        });
        await admin.query(
            `CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`,
        );
        const models = connections.map(modelsFor),
            M = models[0];
        await M.Account.sync();
        await require('../migrations/20261112000003-social-runtime').up(
            connections[0].getQueryInterface(),
            DataTypes,
        );
        const store = memoryStore();
        const [reconciler, unsubscriber] = models.map(
            (models) => new SocialRuntime({ models, store, logger: { warn() {} } }),
        );
        for (const runtime of [reconciler, unsubscriber]) {
            runtime.notify = async () => true;
        }
        const accountId = '9007199254740993',
            connectionId = randomUUID(),
            address = '127.0.0.1';
        await M.Account.create({ id: accountId, battleTag: 'Self#1234' });
        await store.run((client) =>
            client.set(
                '/aurora/connections/' + connectionId,
                JSON.stringify({ accountId, applicationVersion: 15595, address }),
            ),
        );
        const route = {
            type: 'connection',
            connectionId,
            address,
            queueName: 'q:' + connectionId,
        };
        const row = await M.SocialSubscription.create({
            id: randomUUID(),
            sessionKey: 'c:' + connectionId,
            accountId,
            gameAccountId: null,
            kind: 'presence',
            target: 'a:' + accountId,
            objectId: OBJECT,
            route,
            filter: {},
            snapshot: { online: false },
            ready: true,
            expiresAt: new Date(Date.now() + 300000),
        });
        const owner = await unsubscriber.session({
            identity: { connectionId, address },
            queueName: route.queueName,
        });
        let handOver;
        const unsubscribing = new Promise((resolve) => {
            handOver = resolve;
        });
        reconciler.register('presence', {
            // Like PresenceService.state(): a separate transaction locks the subject's Account,
            // here the subscriber's own, while Unsubscribe on the other replica holds it and then
            // deletes this subscription.
            snapshot: async () => {
                handOver(unsubscriber.unsubscribe(owner, 'presence'));
                await new Promise((resolve) => setTimeout(resolve, 200));
                await models[0].sequelize.transaction((transaction) =>
                    models[0].Account.findByPk(accountId, {
                        transaction,
                        lock: transaction.LOCK.UPDATE,
                    }),
                );
                return { online: true };
            },
            diff: () => [{ payload: Buffer.alloc(0) }],
        });
        const started = Date.now();
        const results = await Promise.allSettled([
            reconciler.reconcileRow(row.id),
            unsubscribing,
        ]);
        const elapsed = Date.now() - started;
        for (const result of results) {
            assert.equal(
                result.status,
                'fulfilled',
                'lock wait between reconciliation and Unsubscribe: ' +
                    (result.reason?.original?.code || result.reason),
            );
        }
        assert.ok(
            elapsed < LOCK_WAIT_SECONDS * 1000,
            'both finished only after a lock wait timeout (' + elapsed + ' ms)',
        );
        assert.equal(await M.SocialSubscription.count(), 0);
    },
);
