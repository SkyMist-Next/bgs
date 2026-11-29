'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const RealmDirectory = require('../utils/realm-directory');
const RealmService = require('../realm/service');

const realm = { realm_uid: 'realm-1', namespace: 'test' };

function directory() {
    const queries = [];
    const models = {
        sequelize: {
            query: async (sql, options) => {
                queries.push(options);
                return [{ ...realm, build: 26972 }];
            },
        },
    };
    return { directory: new RealmDirectory(models), models, queries };
}

test('the realm directory reads on the caller transaction when one is held', async () => {
    const f = directory();
    const transaction = { id: 'locked' };
    await f.directory.rows(transaction);
    await f.directory.rows();
    assert.deepEqual(f.queries, [
        { type: 'SELECT', transaction },
        { type: 'SELECT', transaction: undefined },
    ]);
});

test('realm authorization forwards the transaction so locked realm RPCs use one connection', async () => {
    const f = directory();
    const service = new RealmService({
        models: f.models,
        store: {},
        realmDirectory: f.directory,
    });
    const transaction = { id: 'locked' };
    const found = await service.authorizeRealm({ realm }, transaction);
    assert.equal(found.build, 26972);
    assert.equal(f.queries[0].transaction, transaction);
});
