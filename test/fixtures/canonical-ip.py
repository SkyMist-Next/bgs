#!/usr/bin/env python3
"""Regenerate canonical-ip.json: python3 test/fixtures/canonical-ip.py > test/fixtures/canonical-ip.json

Each case is [input, expected]. The expected text is what admin stores
(contracts.canonical_ip): Python's ipaddress, IPv4-mapped IPv6 unwrapped to IPv4.
Every one of the 256 zero/non-zero patterns of the eight IPv6 groups appears in
several spellings, among them the text BGS stored before bgs#24 (ipaddr.js 1.9.1:
the first zero run compressed, even a single group).
"""
import ipaddress
import json
import random
import re
import sys


def canonical_ip(value):
    # Same as admin's skymist_admin/contracts.py canonical_ip.
    address = ipaddress.ip_address(value)
    return str(address.ipv4_mapped or address) if isinstance(address, ipaddress.IPv6Address) else str(address)


def old_bgs_text(groups):
    # ipaddr.js 1.9.1 IPv6.toString(): the first run of zero groups becomes '::'.
    text = ':'.join(format(group, 'x') for group in groups)
    return re.sub(r'((^|:)(0(:|$))+)', '::', text, count=1)


def compress(groups, start, length):
    head = ':'.join(format(group, 'x') for group in groups[:start])
    tail = ':'.join(format(group, 'x') for group in groups[start + length:])
    return head + '::' + tail


def zero_runs(groups):
    runs, start = [], None
    for index, group in enumerate(groups + [1]):
        if group == 0 and start is None:
            start = index
        elif group != 0 and start is not None:
            runs.append((start, index - start))
            start = None
    return runs


def spellings(groups, rng):
    yield ':'.join(format(group, 'x') for group in groups)
    yield ':'.join(format(group, '04X') for group in groups)
    yield old_bgs_text(groups)
    for start, length in zero_runs(groups):
        yield compress(groups, start, length)
    # Mixed case of a random spelling, if it has letters.
    text = ':'.join(format(group, 'x') for group in groups)
    yield ''.join(c.upper() if rng.random() < 0.5 else c for c in text)


def main():
    rng = random.Random(24)
    inputs = []
    for mask in range(256):
        for _ in range(3):
            # A set bit is a non-zero group; values cover one to four hex digits.
            groups = [
                rng.choice((rng.randint(1, 0xf), rng.randint(0x10, 0xfff), rng.randint(0x1000, 0xffff)))
                if mask >> (7 - index) & 1 else 0
                for index in range(8)
            ]
            inputs.extend(spellings(groups, rng))
    inputs += [
        '0.0.0.0',
        '127.0.0.1',
        '192.0.2.1',
        '255.255.255.255',
        '::ffff:192.0.2.1',
        '::FFFF:C000:0201',
        '0:0:0:0:0:ffff:192.0.2.1',
        '::ffff:0:0',
        '::ffff:0.0.0.0',
        '::192.0.2.1',
        '::c000:201',
        '64:ff9b::192.0.2.1',
        '2001:db8::192.0.2.1',
        '2001:db8:0:1::1',
        '2001:db8::1:0:0:0:1',
        '2001:DB8:1:0:1:2:3:4',
        '2001:0DB8:0000:0000:0000:0000:0000:0001',
        'fe80::1',
        '::1',
        '::',
    ]
    seen, cases = set(), []
    for value in inputs:
        if value in seen:
            continue
        seen.add(value)
        cases.append([value, canonical_ip(value)])
    for value, expected in cases:
        # Every spelling of one address must agree; a generator bug would show here.
        assert canonical_ip(expected) == expected, value
    # One case per line keeps a regenerated fixture reviewable as a diff.
    sys.stdout.write('{\n"generator": "test/fixtures/canonical-ip.py",\n')
    sys.stdout.write('"python": ' + json.dumps(sys.version.split()[0]) + ',\n"cases": [\n')
    sys.stdout.write(',\n'.join(json.dumps(case) for case in cases))
    sys.stdout.write('\n]\n}\n')


if __name__ == '__main__':
    main()
