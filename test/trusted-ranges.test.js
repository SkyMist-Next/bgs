'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { TrustedRanges, parseList } = require('../utils/trusted-ranges');
const { proxyServer } = require('../utils/proxy-v2');
const { proxyConfiguration } = require('../servers/configuration');
const ConnectionPlugin = require('../servers/plugins/connection-plugin');

async function directory(t) {
    const value = await fs.mkdtemp(path.join(os.tmpdir(), 'bgs-trusted-'));
    t.after(() => fs.rm(value, { recursive: true, force: true }));
    return value;
}

// Mirrors a Kubernetes ConfigMap volume: the key is a symlink into ..data, and an
// update writes a new generation and swaps the ..data link atomically.
async function publish(root, generation, text) {
    await fs.mkdir(path.join(root, generation));
    await fs.writeFile(path.join(root, generation, 'trusted-networks'), text);
    await fs.symlink(generation, path.join(root, '..next'));
    await fs.rename(path.join(root, '..next'), path.join(root, '..data'));
}

function logger() {
    const messages = { info: [], error: [] };
    return {
        messages,
        info: (message) => messages.info.push(message),
        error: (message) => messages.error.push(message),
    };
}

function peer(server, address) {
    const socket = new PassThrough();
    socket.remoteAddress = address;
    server.emit('connection', socket);
    return socket;
}

test('the trusted network file format ignores blanks and comments and rejects bad lines', () => {
    assert.deepEqual(
        parseList(
            '﻿# Gcore edge\n\n192.0.2.0/24\r\n  2001:db8::/32  # v6\n#198.51.100.0/24\n',
        ),
        ['192.0.2.0/24', '2001:db8::/32'],
    );
    assert.deepEqual(parseList(''), []);
    assert.throws(() => parseList('192.0.2.0/24\n192.0.2.1\n'), /line 2/);
    assert.throws(() => parseList('192.0.2.0/33'), /line 1/);
    assert.throws(() => parseList('example.com/24'), /line 1/);
    for (const ambiguous of ['010.0.0.0/8', '0xa.0.0.0/8', '10/8', 'fe80::1%eth0/64', '192.0.2.0/24/1', '192.0.2.0/+8']) {
        assert.throws(() => parseList(ambiguous), /line 1/, ambiguous);
    }
});

test('the environment names the static list and the reloaded file', () => {
    assert.deepEqual(proxyConfiguration({}), {
        proxyProtocol: false,
        trustedProxyCIDRs: [],
        trustedProxyCIDRsFile: undefined,
    });
    assert.deepEqual(
        proxyConfiguration({
            BGS_PROXY_PROTOCOL: 'v2',
            BGS_TRUSTED_PROXY_CIDRS: '["192.0.2.0/24"]',
            BGS_TRUSTED_PROXY_CIDRS_FILE: '/config/trusted-proxies/trusted-networks',
        }),
        {
            proxyProtocol: true,
            trustedProxyCIDRs: ['192.0.2.0/24'],
            trustedProxyCIDRsFile: '/config/trusted-proxies/trusted-networks',
        },
    );
    assert.equal(
        proxyConfiguration({ BGS_TRUSTED_PROXY_CIDRS_FILE: '' })
            .trustedProxyCIDRsFile,
        undefined,
    );
    assert.equal(proxyConfiguration({ BGS_PROXY_PROTOCOL: 'v1' }).proxyProtocol, false);
    assert.throws(() => proxyConfiguration({ BGS_TRUSTED_PROXY_CIDRS: '192.0.2.0/24' }));
    assert.throws(
        () => new TrustedRanges({ trustedProxyCIDRs: ['192.0.2.0'] }),
        /./,
    );
    assert.throws(
        () => new TrustedRanges({ trustedProxyCIDRs: '192.0.2.0/24' }),
        /array of strings/,
    );
});

test('a reload picks up a changed file and a bad file keeps the last good list', async (t) => {
    const root = await directory(t);
    await publish(root, 'one', '192.0.2.0/24\n203.0.113.0/24\n');
    await fs.symlink('..data/trusted-networks', path.join(root, 'trusted-networks'));
    const log = logger();
    const ranges = new TrustedRanges(
        {
            trustedProxyCIDRs: ['203.0.113.0/24'],
            trustedProxyCIDRsFile: path.join(root, 'trusted-networks'),
        },
        log,
    );
    t.after(() => ranges.stop());
    assert.deepEqual(await ranges.initialize(), ['203.0.113.0/24', '192.0.2.0/24']);
    const applied = [];
    ranges.server = { setTrustedRanges: (list) => applied.push(list) };

    await ranges.reload();
    assert.deepEqual(applied, [], 'an unchanged file is not applied again');

    await publish(root, 'two', '# Gcore\n198.51.100.0/24\n2001:db8::/32\n');
    await ranges.reload();
    assert.deepEqual(applied, [
        ['203.0.113.0/24', '198.51.100.0/24', '2001:db8::/32'],
    ]);
    assert.equal(log.messages.info.length, 1);

    for (const [generation, text] of [
        ['empty', '# nothing listed\n\n'],
        ['invalid', '198.51.100.0/24\nnot-a-network\n'],
    ]) {
        await publish(root, generation, text);
        await ranges.reload();
        assert.equal(applied.length, 1);
        assert.deepEqual(ranges.ranges(), [
            '203.0.113.0/24',
            '198.51.100.0/24',
            '2001:db8::/32',
        ]);
    }
    await fs.rm(path.join(root, 'trusted-networks'));
    await ranges.reload();
    assert.equal(applied.length, 1);
    assert.equal(log.messages.error.length, 1, 'one log per failure episode');

    await fs.symlink('..data/trusted-networks', path.join(root, 'trusted-networks'));
    await publish(root, 'three', '198.51.100.0/24\n');
    await ranges.reload();
    assert.deepEqual(applied.at(-1), ['203.0.113.0/24', '198.51.100.0/24']);
    assert.equal(ranges.failed, false);
    await fs.writeFile(path.join(root, 'three', 'trusted-networks'), '');
    await ranges.reload();
    assert.equal(log.messages.error.length, 2, 'a new failure episode logs again');

    ranges.stop();
    await publish(root, 'four', '192.0.2.0/24\n');
    await ranges.reload();
    assert.equal(applied.length, 2, 'a stopped reloader applies nothing');
});

test('the poller applies a new file on its own timer', async (t) => {
    const root = await directory(t);
    const file = path.join(root, 'trusted-networks');
    await fs.writeFile(file, '192.0.2.0/24\n');
    const ranges = new TrustedRanges({
        trustedProxyCIDRsFile: file,
        trustedProxyReloadIntervalMs: 5,
    });
    t.after(() => ranges.stop());
    await ranges.initialize();
    const applied = new Promise((resolve) => {
        ranges.start({ setTrustedRanges: resolve });
    });
    await fs.writeFile(file, '198.51.100.0/24\n');
    assert.deepEqual(await applied, ['198.51.100.0/24']);
});

test('the setter changes which peers the next connection must come from', () => {
    const server = proxyServer({}, ['192.0.2.0/24'], () => {}, { timeout: 1000 });
    const gcore = peer(server, '198.51.100.7');
    assert.equal(gcore.destroyed, true);
    const old = peer(server, '192.0.2.7');
    assert.equal(old.destroyed, false);

    server.setTrustedRanges(['198.51.100.0/24']);
    const admitted = peer(server, '198.51.100.7');
    assert.equal(admitted.destroyed, false, 'waits for its PROXY header');
    assert.equal(peer(server, '192.0.2.8').destroyed, true);
    assert.equal(old.destroyed, false, 'established peers are not re-checked');

    assert.throws(() => server.setTrustedRanges([]), /requires trusted peer/);
    assert.throws(() => server.setTrustedRanges(['bad']));
    const kept = peer(server, '198.51.100.8');
    assert.equal(kept.destroyed, false, 'a rejected list keeps the old one');
    [old, admitted, kept].forEach((socket) => socket.destroy());
});

test('PROXY mode refuses to start without any trusted network and reloads the file', async (t) => {
    const root = await directory(t);
    const file = path.join(root, 'trusted-networks');
    const plugin = (config) =>
        new ConnectionPlugin(
            { proxyProtocol: true, ...config },
            { ConnectionService: class {} },
        );
    const context = () => {
        const controller = new AbortController();
        t.after(() => controller.abort());
        return {
            signal: controller.signal,
            tlsOptions: {},
            logger: logger(),
            isAccepting: () => true,
            abort: () => controller.abort(),
        };
    };

    await assert.rejects(
        plugin({ trustedProxyCIDRs: [] }).initialize(context()),
        /requires trusted peer CIDRs/,
    );
    await assert.rejects(
        plugin({ trustedProxyCIDRs: [], trustedProxyCIDRsFile: file }).initialize(
            context(),
        ),
        /requires trusted peer CIDRs/,
        'a missing file and no static list',
    );
    await fs.writeFile(file, '# empty\n');
    await assert.rejects(
        plugin({ trustedProxyCIDRsFile: file }).initialize(context()),
        /requires trusted peer CIDRs/,
        'an empty file and no static list',
    );

    // An unreadable file still starts on the static list and is retried.
    await fs.rm(file);
    const fallback = plugin({
        trustedProxyCIDRs: ['192.0.2.0/24'],
        trustedProxyCIDRsFile: file,
    });
    const fallbackContext = context();
    await fallback.initialize(fallbackContext);
    assert.deepEqual(fallback.trustedRanges.ranges(), ['192.0.2.0/24']);
    assert.equal(fallbackContext.logger.messages.error.length, 1);

    await fs.writeFile(file, '198.51.100.0/24\n');
    const started = plugin({ trustedProxyCIDRsFile: file });
    const startedContext = context();
    const server = await started.initialize(startedContext);
    assert.equal(peer(server, '192.0.2.1').destroyed, true);
    await fs.writeFile(file, '192.0.2.0/24\n');
    await started.trustedRanges.reload();
    const socket = peer(server, '192.0.2.1');
    assert.equal(socket.destroyed, false);
    socket.destroy();
    assert.ok(started.trustedRanges.timer, 'the poller runs with a file');
    startedContext.abort();
    assert.equal(started.trustedRanges.stopped, true);
});
