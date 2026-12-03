'use strict';
// A real listener, a real PROXY v2 header and a real TLS handshake. The fakes in
// admin-state.test.js cannot see how the TLS server takes over the socket.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');
const { proxyServer, SIGNATURE } = require('../utils/proxy-v2');

const fixtures = path.join(__dirname, 'fixtures');
const options = {
    key: fs.readFileSync(path.join(fixtures, 'proxy-tls.key')),
    cert: fs.readFileSync(path.join(fixtures, 'proxy-tls.crt')),
};

function header(source, port) {
    const frame = Buffer.alloc(28);
    SIGNATURE.copy(frame);
    frame[12] = 0x21;
    frame[13] = 0x11;
    frame.writeUInt16BE(12, 14);
    Buffer.from(source.split('.').map(Number)).copy(frame, 16);
    Buffer.from([127, 0, 0, 1]).copy(frame, 20);
    frame.writeUInt16BE(40000, 24);
    frame.writeUInt16BE(port, 26);
    return frame;
}

async function handshake(coalesce) {
    let accepted;
    const admitted = new Promise((resolve) => {
        accepted = resolve;
    });
    const server = proxyServer(options, ['127.0.0.0/8'], (socket) => {
        accepted(socket.verifiedAddress ?? socket._parent?.verifiedAddress);
        socket.end('hello');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
        const raw = net.connect(port, '127.0.0.1');
        await new Promise((resolve) => raw.once('connect', resolve));
        if (coalesce) {
            // The header and the ClientHello leave in one segment.
            raw.cork();
            raw.write(header('203.0.113.7', port));
            setImmediate(() => raw.uncork());
        } else {
            raw.write(header('203.0.113.7', port));
        }
        const client = tls.connect({
            socket: raw,
            servername: 'localhost',
            rejectUnauthorized: false,
        });
        const reply = await new Promise((resolve, reject) => {
            let data = '';
            client.on('data', (chunk) => {
                data += chunk;
            });
            client.on('end', () => resolve(data));
            client.on('error', reject);
        });
        assert.equal(reply, 'hello');
        assert.equal(await admitted, '203.0.113.7');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

test('PROXY mode completes the TLS handshake after a separate header', () =>
    handshake(false));

test('PROXY mode completes the TLS handshake when the header and ClientHello share a segment', () =>
    handshake(true));
