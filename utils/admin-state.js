'use strict';
const ipaddr = require('ipaddr.js');

// The text admin stores for an address (Python's ipaddress, as admin's
// contracts.canonical_ip): IPv4-mapped IPv6 becomes IPv4, other IPv6 is lower
// case RFC 5952, compressing the longest run of two or more zero groups and the
// first such run on a tie. ipaddr.js's toString() compresses the first run even
// when it is a single group, and its toRFC5952String() picks the wrong run on a
// tie. Any valid spelling is accepted; a zone ('%eth0') is not an exact address.
function canonicalIP(value) {
    const family =
        typeof value === 'string' && !value.includes('%')
            ? require('node:net').isIP(value)
            : 0;
    if (!family) {
        throw new Error('Invalid exact IP address');
    }
    // ipaddr.js 1.9.1 parses a dotted IPv4 tail only after ::ffff:, so spell it
    // as two groups ('2001:db8::192.0.2.1' is '2001:db8::c000:201').
    const ip = ipaddr.process(
        family === 6
            ? value.replace(
                /(\d+)\.(\d+)\.(\d+)\.(\d+)$/,
                (_, a, b, c, d) =>
                    (Number(a) * 256 + Number(b)).toString(16) +
                    ':' +
                    (Number(c) * 256 + Number(d)).toString(16),
            )
            : value,
    );
    if (ip.kind() === 'ipv4') {
        return ip.toString();
    }
    const groups = ip.parts.map((part) => part.toString(16));
    let start = -1,
        length = 1;
    for (let index = 0; index < 8; ) {
        let end = index;
        while (end < 8 && ip.parts[end] === 0) {
            end++;
        }
        if (end - index > length) {
            start = index;
            length = end - index;
        }
        index = Math.max(end, index + 1);
    }
    return start === -1
        ? groups.join(':')
        : groups.slice(0, start).join(':') +
            '::' +
            groups.slice(start + length).join(':');
}
// Whether two values spell the same exact IP address; false if either is not one.
function sameIP(left, right) {
    try {
        return canonicalIP(left) === canonicalIP(right);
    } catch {
        return false;
    }
}
function trustedPeer(address, ranges) {
    const ip = ipaddr.process(canonicalIP(address));
    return ranges.some((range) => {
        const [network, prefix] = ipaddr.parseCIDR(range);
        return network.kind() === ip.kind() && ip.match(network, prefix);
    });
}
function banned(record, now = Date.now()) {
    return Boolean(
        record?.isBanned &&
    (!record.banExpiresAt || new Date(record.banExpiresAt).getTime() > now),
    );
}
function blocked(record, now = Date.now()) {
    return !record || Boolean(record.isSuspended) || banned(record, now);
}
async function checkIP(models, address, now = Date.now(), options = {}) {
    if (!models.ipBansEnabled) {
        return;
    }
    const row = await models.IPBan.findOne({
        ...options,
        where: { address: canonicalIP(address) },
    });
    if (row && (!row.expiresAt || new Date(row.expiresAt).getTime() > now)) {
        throw 0xa;
    }
}
async function privilege(models, id, realmUid, options = {}) {
    // Presence of an override (including zero) wins over the global row.
    if (realmUid) {
        const override = await models.GameAccountPrivilege.findOne({
            ...options,
            where: { gameAccountId: id, realmUid },
        });
        if (override) {
            return override.level;
        }
    }
    const global = await models.GameAccountPrivilege.findOne({
        ...options,
        where: { gameAccountId: id, realmUid: '' },
    });
    return global?.level ?? 0;
}
module.exports = {
    privilege,
    canonicalIP,
    sameIP,
    trustedPeer,
    banned,
    blocked,
    checkIP,
};
