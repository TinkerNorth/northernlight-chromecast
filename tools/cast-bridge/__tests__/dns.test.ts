import { describe, expect, test } from 'vitest';
import {
    DNS_TYPE,
    encodeDnsResponse,
    encodeName,
    encodeSrvData,
    encodeTxtData,
    parseDnsQuery,
    sameName
} from '../dns.ts';
import { queryPacket, SERVICE } from './dns.helpers.ts';

describe('mDNS packets', () => {
    test('writes names as length-prefixed labels and refuses labels DNS cannot carry', () => {
        expect(Buffer.from(encodeName(['ab', 'c'])).toString('hex')).toBe(
            '02616201'.concat('6300')
        );
        expect(() => encodeName([''])).toThrow('Not a DNS label');
        expect(() => encodeName(['x'.repeat(64)])).toThrow(RangeError);
    });

    test('writes SRV and TXT data, cutting a long entry at a character', () => {
        expect(Buffer.from(encodeSrvData(8009, ['h'])).toString('hex')).toBe(
            '000000001f49016800'
        );
        expect(
            Buffer.from(
                encodeTxtData([
                    ['a', 'b'],
                    ['rm', '']
                ])
            ).toString('latin1')
        ).toBe('\u0003a=b\u0003rm=');

        const cut = encodeTxtData([['rs', 'é'.repeat(200)]]);

        expect(cut[0]).toBe(255);
        expect(Buffer.from(cut.subarray(1)).toString('utf8')).toBe(
            `rs=${'é'.repeat(126)}`
        );
    });

    test('writes an authoritative response with questions, answers and additionals', () => {
        const packet = Buffer.from(
            encodeDnsResponse({
                additionals: [
                    {
                        data: Uint8Array.of(127, 0, 0, 1),
                        name: ['h'],
                        ttlSeconds: 120,
                        type: DNS_TYPE.A,
                        unique: true
                    }
                ],
                answers: [
                    {
                        data: Uint8Array.of(0),
                        name: ['s'],
                        ttlSeconds: 4500,
                        type: DNS_TYPE.PTR,
                        unique: false
                    }
                ],
                id: 7,
                questions: [{ name: ['s'], type: 12, unicast: true }]
            })
        );

        expect(packet.toString('hex')).toBe(
            [
                '00078400',
                '0001000100000001',
                '017300000c0001',
                '017300000c00010000119400',
                '0100',
                '01680000018001000000780004',
                '7f000001'
            ].join('')
        );
    });

    test('reads questions, the unicast bit and compressed names', () => {
        expect(
            parseDnsQuery(
                queryPacket(SERVICE, DNS_TYPE.PTR, { id: 9, unicast: true })
            )
        ).toEqual({
            id: 9,
            questions: [{ name: SERVICE, type: DNS_TYPE.PTR, unicast: true }]
        });

        const first = queryPacket(SERVICE, DNS_TYPE.PTR);
        const packet = Buffer.concat([
            first,
            Buffer.from('0161c00c00100001', 'hex')
        ]);

        packet.writeUInt16BE(2, 4);
        expect(parseDnsQuery(packet)?.questions).toEqual([
            { name: SERVICE, type: DNS_TYPE.PTR, unicast: false },
            { name: ['a', ...SERVICE], type: DNS_TYPE.TXT, unicast: false }
        ]);
    });

    test.each([
        ['a short header', '0000'],
        ['a response', '000084000001000000000000'.concat('00000c0001')],
        ['a question that is not there', '000000000001000000000000'],
        ['a question cut short', '000000000001000000000000'.concat('00000c')],
        ['a label that runs out', '000000000001000000000000'.concat('0561')],
        ['a reserved label type', '000000000001000000000000'.concat('4000')],
        ['a pointer cut short', '000000000001000000000000'.concat('c0')],
        [
            'a pointer to itself',
            '000000000001000000000000'.concat('c00c000c0001')
        ]
    ])('refuses %s', (_case, hex) => {
        expect(parseDnsQuery(Buffer.from(hex, 'hex'))).toBeNull();
    });

    test('drops a question whose name is not text, and keeps the others', () => {
        const good = queryPacket(SERVICE, DNS_TYPE.PTR);
        const packet = Buffer.concat([
            good,
            Buffer.from('02ff61', 'hex'),
            Buffer.from('0000100001', 'hex'),
            Buffer.from('c00c00100001', 'hex')
        ]);

        packet.writeUInt16BE(3, 4);
        expect(parseDnsQuery(packet)?.questions).toEqual([
            { name: SERVICE, type: DNS_TYPE.PTR, unicast: false },
            { name: SERVICE, type: DNS_TYPE.TXT, unicast: false }
        ]);
    });

    test('takes a name of 255 bytes and 64 questions, and no more of either', () => {
        const long = [...Array<string>(3).fill('x'.repeat(63)), 'y'.repeat(61)];
        const many = (count: number): Buffer => {
            const packet = Buffer.concat([
                queryPacket(['a'], DNS_TYPE.PTR),
                ...Array<Buffer>(count - 1).fill(
                    Buffer.from('c00c000c0001', 'hex')
                )
            ]);

            packet.writeUInt16BE(count, 4);

            return packet;
        };

        expect(parseDnsQuery(queryPacket(long, 1))?.questions[0]?.name).toEqual(
            long
        );
        expect(
            parseDnsQuery(queryPacket([...long.slice(0, 3), 'y'.repeat(62)], 1))
        ).toBeNull();
        expect(parseDnsQuery(many(64))?.questions).toHaveLength(64);
        expect(parseDnsQuery(many(65))).toBeNull();
    });

    test('compares names without regard to case', () => {
        expect(
            sameName(['_GoogleCast', 'local'], ['_googlecast', 'LOCAL'])
        ).toBe(true);
        expect(sameName(['a'], ['a', 'b'])).toBe(false);
        expect(sameName(['a'], ['b'])).toBe(false);
    });
});
