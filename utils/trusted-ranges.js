'use strict';

const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const net = require('node:net');
const ipaddr = require('ipaddr.js');

// One CIDR per line; blank lines and '#' comments are ignored. Any invalid line
// rejects the whole list so a half-written file never narrows or widens trust.
function parseList(text) {
    const ranges = [];
    text.split('\n').forEach((raw, index) => {
        const line = raw.replace(/#.*/, '').trim();
        if (!line) {
            return;
        }
        // Only plain dotted-quad or IPv6 text with a decimal prefix: ipaddr.js
        // would read 010.0.0.0 as octal and 10 as 0.0.0.10.
        const [address, prefix, extra] = line.split('/');
        try {
            if (
                extra !== undefined ||
                !/^\d{1,3}$/.test(prefix ?? '') ||
                !net.isIP(address) ||
                address.includes('%')
            ) {
                throw new Error('Not a CIDR');
            }
            ipaddr.parseCIDR(line);
        } catch {
            throw new Error('Invalid CIDR on line ' + (index + 1));
        }
        ranges.push(line);
    });
    return ranges;
}

function validateRanges(ranges) {
    if (
        !Array.isArray(ranges) ||
        ranges.some((range) => typeof range !== 'string')
    ) {
        throw new Error('Trusted proxy CIDRs must be an array of strings');
    }
    ranges.forEach((range) => ipaddr.parseCIDR(range));
    return [...ranges];
}

// Keeps a PROXY listener's trusted peer list current: the static list from the
// environment plus the networks listed in a file that is polled for changes.
class TrustedRanges {
    constructor(config, logger) {
        this.config = config;
        this.logger = logger;
        this.static = validateRanges(config.trustedProxyCIDRs ?? []);
        this.file = config.trustedProxyCIDRsFile;
        this.stopped = false;
    }

    async read() {
        // Kubernetes swaps ConfigMap volumes through a symlink; reading across a
        // swap could mix generations, so retry on the next poll instead.
        const before = await fs.realpath(this.file);
        const text = await fs.readFile(before, 'utf8');
        const after = await fs.realpath(this.file);
        if (before !== after) {
            throw new Error('Trusted proxy network file changed during read');
        }
        return text;
    }

    async load() {
        const ranges = parseList(await this.read());
        if (!ranges.length) {
            throw new Error('Trusted proxy network file lists no networks');
        }
        return {
            ranges,
            digest: crypto.createHash('sha256').update(ranges.join('\n')).digest('hex'),
        };
    }

    ranges(active = this.active) {
        return [...new Set([...this.static, ...(active?.ranges ?? [])])];
    }

    async initialize() {
        if (this.file) {
            try {
                this.active = await this.load();
            } catch (error) {
                this.reject(error);
            }
        }
        return this.ranges();
    }

    start(server) {
        this.server = server;
        if (this.file) {
            this.schedule();
        }
    }

    schedule() {
        if (this.stopped) {
            return;
        }
        this.timer = setTimeout(async () => {
            await this.reload();
            this.schedule();
        }, this.config.trustedProxyReloadIntervalMs ?? 30000);
        this.timer.unref();
    }

    async reload() {
        try {
            const candidate = await this.load();
            if (this.stopped) {
                return;
            }
            if (candidate.digest !== this.active?.digest) {
                const ranges = this.ranges(candidate);
                this.server?.setTrustedRanges(ranges);
                this.active = candidate;
                this.logger?.info(
                    'Trusted proxy networks updated: ' + ranges.length + ' networks',
                );
            }
            this.failed = false;
        } catch (error) {
            this.reject(error);
        }
    }

    reject(error) {
        if (!this.stopped && !this.failed) {
            this.logger?.error(
                'Trusted proxy network list rejected; retaining active list: ' +
                    error.message,
            );
        }
        this.failed = true;
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.timer);
    }
}

module.exports = { TrustedRanges, parseList, validateRanges };
