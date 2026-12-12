'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
    blocked,
    banned,
    canonicalIP,
    trustedPeer,
    checkIP,
} = require('../utils/admin-state');
const { parse, SIGNATURE } = require('../utils/proxy-v2');
const ConnectionPlugin = require('../servers/plugins/connection-plugin');
const fixture = require('./fixtures/canonical-ip.json');

function header(v6 = false) {
    const value = Buffer.alloc(v6 ? 52 : 28);
    SIGNATURE.copy(value);
    value[12] = 0x21;
    value[13] = v6 ? 0x21 : 0x11;
    value.writeUInt16BE(v6 ? 36 : 12, 14);
    if (v6) {
        value.writeUInt16BE(0x2001, 16);
        value.writeUInt16BE(0xdb8, 18);
        value[31] = 1;
    } else {
        Buffer.from([192, 0, 2, 1]).copy(value, 16);
    }
    return value;
}

test('PROXY v2 accepts IPv4/IPv6 fragments and preserves coalesced TLS bytes', () => {
    const hello = Buffer.from([0x16, 3, 3, 0, 4, 1, 2, 3, 4]);
    for (const v6 of [false, true]) {
        const value = header(v6);
        for (let i = 0; i < value.length; i++) {
            assert.equal(parse(value.subarray(0, i)), null);
        }
        const result = parse(Buffer.concat([value, hello]));
        assert.equal(result.address, v6 ? '2001:db8::1' : '192.0.2.1');
        assert.deepEqual(result.remaining, hello);
    }
});

test('PROXY v2 rejects missing, LOCAL, datagram, oversized and malformed TLV frames', () => {
    assert.throws(() => parse(Buffer.from('GET /')));
    for (const [offset, value] of [
        [12, 0x20],
        [13, 0x12],
        [14, 255],
        [15, 1],
    ]) {
        const frame = header();
        frame[offset] = value;
        assert.throws(() => parse(frame));
    }
    const frame = Buffer.concat([header(), Buffer.from([1, 0])]);
    frame.writeUInt16BE(14, 14);
    assert.throws(() => parse(frame));
    assert.equal(trustedPeer('::ffff:192.0.2.4', ['192.0.2.0/24']), true);
    assert.equal(trustedPeer('198.51.100.4', ['192.0.2.0/24']), false);
});

test('bans expire in UTC while suspension blocks independently and IPs canonicalize', async () => {
    const now = Date.parse('2026-11-02T16:00:00Z');
    assert.equal(banned({ isBanned: true }, now), true);
    assert.equal(
        banned({ isBanned: true, banExpiresAt: new Date(now) }, now),
        false,
    );
    assert.equal(
        blocked(
            { isSuspended: true, isBanned: true, banExpiresAt: new Date(now - 1) },
            now,
        ),
        true,
    );
    assert.equal(canonicalIP('::ffff:192.0.2.1'), '192.0.2.1');
    assert.equal(canonicalIP('2001:0DB8:0:0:0:0:0:1'), '2001:db8::1');
    assert.equal(canonicalIP('2001:db8::1:0:0:0:1'), '2001:db8:0:1::1');
    assert.equal(canonicalIP('2001:DB8:1:0:1:2:3:4'), '2001:db8:1:0:1:2:3:4');
    for (const value of [
        '192.0.2.0/24',
        'fe80::1%eth0',
        'fe80::1%1',
        '2001:db8::1 ',
        '01.2.3.4',
        '',
        null,
        42,
    ]) {
        assert.throws(() => canonicalIP(value), /Invalid exact IP address/);
    }
    await assert.rejects(
        checkIP(
            {
                ipBansEnabled: true,
                IPBan: {
                    findOne: async () => {
                        throw new Error('DB failed');
                    },
                },
            },
            '192.0.2.1',
        ),
    );
});

test('explicit Realm privilege zero wins and removing it restores global privilege', async () => {
    const { privilege } = require('../utils/admin-state');
    let override = { level: 0 };
    const models = {
        GameAccountPrivilege: {
            findOne: async ({ where }) => (where.realmUid ? override : { level: 3 }),
        },
    };
    assert.equal(await privilege(models, '1', 'realm-uid'), 0);
    override = null;
    assert.equal(await privilege(models, '1', 'realm-uid'), 3);
    models.GameAccountPrivilege.findOne = async () => null;
    assert.equal(await privilege(models, '1', 'realm-uid'), 0);
});

test('PROXY mode rejects untrusted peers and bounds missing-header admission time', async () => {
    const { PassThrough } = require('node:stream');
    const { proxyServer } = require('../utils/proxy-v2');
    const server = proxyServer(
        {},
        ['192.0.2.0/24'],
        () => assert.fail('Must not admit missing PROXY header'),
        { timeout: 10 },
    );
    const spoof = new PassThrough();
    spoof.remoteAddress = '198.51.100.1';
    server.emit('connection', spoof);
    assert.equal(spoof.destroyed, true);
    const silent = new PassThrough();
    silent.remoteAddress = '192.0.2.1';
    server.emit('connection', silent);
    await new Promise((resolve) => silent.once('close', resolve));
    assert.equal(silent.destroyed, true);
});

test('email preflight reports conflicting row IDs without issuing DDL or modifying records', async () => {
    const migration = require('../migrations/20261102000000-administration');
    const queries = [];
    const q = {
        sequelize: {
            query: async (sql) => {
                queries.push(sql);
                return [[{ id: '9007199254740993' }, { id: '2' }]];
            },
        },
    };
    await assert.rejects(
        migration.up(q, {}),
        (error) =>
            error.code === 'BGS_EMAIL_CONFLICT' &&
      error.message.includes('9007199254740993'),
    );
    assert.equal(queries.length, 1);
    assert.match(queries[0], /^SELECT/);
    await assert.rejects(migration.down(), /additive/);
});

test('disabled IP bans never query the database', async () => {
    await checkIP(
        { IPBan: { findOne: () => assert.fail('IP ban query while disabled') } },
        '192.0.2.1',
    );
});

test('enabled IP bans reject active records and allow expired records', async () => {
    const models = {
        ipBansEnabled: true,
        IPBan: { findOne: async () => ({ expiresAt: null }) },
    };
    await assert.rejects(checkIP(models, '192.0.2.1'), (error) => error === 0xa);
    models.IPBan.findOne = async () => ({ expiresAt: new Date(0) });
    await checkIP(models, '192.0.2.1');
});

test('canonicalIP produces the text of Python\'s ipaddress, as admin stores it', () => {
    // Regenerate with test/fixtures/canonical-ip.py (every zero-run shape).
    assert.ok(fixture.cases.length > 3000);
    const wrong = fixture.cases.filter(
        ([value, expected]) => canonicalIP(value) !== expected,
    );
    assert.deepEqual(wrong.slice(0, 5), []);
});

test('an IPv6 ban written by admin blocks a connection from that address', async () => {
    // ip_bans.address holds admin's text; the lookup is an exact match.
    const rows = [{ address: '2001:db8:0:1::1', expiresAt: null }];
    const queried = [];
    const admitted = [];
    const plugin = new ConnectionPlugin(
        { tlsEnabled: false },
        {
            ConnectionService: class {
                onNewConnection(socket) {
                    admitted.push(socket);
                }
                drain() {}
            },
        },
    );
    const server = await plugin.initialize({
        signal: new AbortController().signal,
        isAccepting: () => true,
        models: {
            ipBansEnabled: true,
            IPBan: {
                findOne: async ({ where }) => {
                    queried.push(where.address);
                    return rows.find((row) => row.address === where.address) ?? null;
                },
            },
        },
    });
    const { PassThrough } = require('node:stream');
    const connect = (remoteAddress) => {
        const socket = new PassThrough();
        socket.remoteAddress = remoteAddress;
        server.emit('connection', socket);
        return socket;
    };
    // The TCP peer spelling, the old BGS text and the PROXY header's address.
    const proxied = Buffer.alloc(52);
    SIGNATURE.copy(proxied);
    proxied[12] = 0x21;
    proxied[13] = 0x21;
    proxied.writeUInt16BE(36, 14);
    [0x2001, 0xdb8, 0, 1, 0, 0, 0, 1].forEach((group, index) =>
        proxied.writeUInt16BE(group, 16 + index * 2),
    );
    const banned = [
        connect('2001:db8:0:1:0:0:0:1'),
        connect('2001:db8::1:0:0:0:1'),
        connect(parse(proxied).address),
    ];
    const other = connect('2001:db8:0:1::2');
    await plugin.drain();
    assert.deepEqual(queried, [
        '2001:db8:0:1::1',
        '2001:db8:0:1::1',
        '2001:db8:0:1::1',
        '2001:db8:0:1::2',
    ]);
    assert.ok(banned.every((socket) => socket.destroyed));
    assert.deepEqual(admitted, [other]);
    other.destroy();
});
