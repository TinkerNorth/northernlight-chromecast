import { describe, expect, it } from 'vitest';
import { createPrng, type Prng } from '../../../src/test/prng.ts';
import {
    decodeCastMessage,
    encodeCastMessage,
    type CastMessage
} from '../castMessage.ts';
import { parseChallenge } from '../deviceAuth.ts';
import { DNS_TYPE, encodeName, parseDnsQuery } from '../dns.ts';
import { createFrameReader, encodeFrame } from '../frames.ts';
import { bytesField, varintField } from '../protobuf.ts';
import { createSocketReader } from '../webSocketFrames.ts';
import { queryPacket, SERVICE } from './dns.helpers.ts';
import { GROUP, LOOPBACK, respond } from './mdns.helpers.ts';
import { clientFrame } from './webSocket.helpers.ts';

const SEED = 0x63_61_73_74;
const ITERATIONS = 3000;

/**
 * Build a random message.
 * @param prng - Seeded generator.
 * @returns The message.
 */
function randomMessage(prng: Prng): CastMessage {
    return {
        destinationId: prng.string(20),
        namespace: prng.string(40),
        payload: prng.bool()
            ? { kind: 'string', text: prng.string(300) }
            : { bytes: prng.bytes(300), kind: 'binary' },
        sourceId: prng.string(20)
    };
}

/**
 * Change, cut or extend some bytes.
 * @param prng - Seeded generator.
 * @param bytes - Bytes to damage.
 * @returns Damaged copy.
 */
function damage(prng: Prng, bytes: Uint8Array): Uint8Array {
    const copy = Uint8Array.from(bytes);

    for (let count = prng.int(1, 4); count > 0; count -= 1) {
        copy[prng.int(0, Math.max(0, copy.byteLength - 1))] = prng.int(0, 255);
    }

    return Buffer.concat([
        copy.subarray(0, prng.int(0, copy.byteLength)),
        prng.bytes(prng.bool(0.3) ? 8 : 0)
    ]);
}

/**
 * Cut a byte stream into random pieces.
 * @param prng - Seeded generator.
 * @param bytes - Stream.
 * @returns Pieces, in order.
 */
function slices(prng: Prng, bytes: Uint8Array): readonly Uint8Array[] {
    const pieces: Uint8Array[] = [];
    let offset = 0;

    while (offset < bytes.byteLength) {
        const end = offset + prng.int(1, 40);

        pieces.push(bytes.subarray(offset, end));
        offset = end;
    }

    return pieces;
}

/**
 * Build one name as an attacker would: labels of any length and any bytes, and
 * pointers that go anywhere, themselves included.
 * @param prng - Seeded generator.
 * @returns Name bytes.
 */
function hostileName(prng: Prng): Uint8Array {
    if (prng.bool(0.3)) {
        return encodeName(SERVICE);
    }

    const labels = Array.from({ length: prng.int(0, 6) }, () => {
        const text = prng.bool()
            ? Buffer.alloc(prng.int(1, 63), prng.pick([0x61, 0xc3, 0xff]))
            : Buffer.from(prng.bytes(63));

        return Buffer.concat([Uint8Array.of(text.byteLength), text]);
    });
    const end = prng.pick([
        Uint8Array.of(0),
        Uint8Array.of(0xc0, 12),
        Uint8Array.of(0xc0 + prng.int(0, 63), prng.int(0, 255)),
        Uint8Array.of(prng.int(0x40, 0xbf))
    ]);

    return Buffer.concat([...labels, end]);
}

/**
 * Build a query of many hostile questions, sometimes damaged, sometimes with
 * a count that is not true, sometimes far too large.
 * @param prng - Seeded generator.
 * @returns Datagram.
 */
function hostileQuery(prng: Prng): Uint8Array {
    const count = prng.int(1, prng.bool(0.1) ? 90 : 12);
    const head = Buffer.alloc(12);

    head.writeUInt16BE(prng.int(0, 0xffff), 0);
    head.writeUInt16BE(prng.bool(0.1) ? prng.int(0, 0xffff) : count, 4);

    const packet = Buffer.concat([
        head,
        ...Array.from({ length: count }, () =>
            Buffer.concat([
                hostileName(prng),
                Uint8Array.of(0, prng.pick([1, 12, 16, 33, 255])),
                Uint8Array.of(prng.pick([0, 0x80]), 1)
            ])
        ),
        Buffer.alloc(prng.bool(0.02) ? 60_000 : 0, 0xc0)
    ]);

    return prng.bool(0.3) ? damage(prng, packet) : packet;
}

describe('bridge wire format fuzzing', () => {
    it('brings every CastMessage back unchanged', () => {
        const prng = createPrng(SEED);

        for (let index = 0; index < ITERATIONS; index += 1) {
            const message = randomMessage(prng);

            expect(
                decodeCastMessage(encodeCastMessage(message)),
                `seed ${prng.seed} iteration ${index}`
            ).toEqual(message);
        }
    });

    it('decodes damaged and random bytes to a whole message or to null, never throwing', () => {
        const prng = createPrng(SEED + 1);

        for (let index = 0; index < ITERATIONS; index += 1) {
            const bytes = prng.bool(0.7)
                ? damage(prng, encodeCastMessage(randomMessage(prng)))
                : prng.bytes(80);
            const message = decodeCastMessage(bytes);

            if (message !== null) {
                expect(
                    decodeCastMessage(encodeCastMessage(message)),
                    `seed ${prng.seed} iteration ${index}`
                ).toEqual(message);
            }
        }
    });

    it('finds the same frames however the stream is cut, and survives noise', () => {
        const prng = createPrng(SEED + 2);

        for (let index = 0; index < 500; index += 1) {
            const label = `seed ${prng.seed} iteration ${index}`;
            const bodies = Array.from({ length: prng.int(1, 6) }, () =>
                Uint8Array.of(1, ...prng.bytes(90))
            );
            const stream = Buffer.concat(
                bodies.map((body) => encodeFrame(body) ?? new Uint8Array())
            );
            const reader = createFrameReader();
            const noise = createFrameReader();

            expect(
                slices(prng, stream).flatMap(
                    (piece) => reader.push(piece).frames
                ),
                label
            ).toEqual(bodies);

            for (const piece of slices(prng, damage(prng, stream))) {
                for (const frame of noise.push(piece).frames) {
                    expect(frame.byteLength, label).toBeGreaterThan(0);
                }
            }
        }
    });

    it('reads the same WebSocket texts however the stream is cut, and survives noise', () => {
        const prng = createPrng(SEED + 3);
        const kinds = ['close', 'error', 'ping', 'text'];

        for (let index = 0; index < 500; index += 1) {
            const label = `seed ${prng.seed} iteration ${index}`;
            const texts = Array.from({ length: prng.int(1, 5) }, () =>
                prng.string(200)
            );
            const stream = Buffer.concat(
                texts.map((text) => clientFrame(0x1, text))
            );
            const reader = createSocketReader();
            const noise = createSocketReader();

            expect(
                slices(prng, stream).flatMap((piece) => reader.push(piece)),
                label
            ).toEqual(texts.map((text) => ({ text, type: 'text' })));

            for (const event of slices(prng, damage(prng, stream)).flatMap(
                (piece) => noise.push(piece)
            )) {
                expect(kinds, label).toContain(event.type);
            }
        }
    });

    it('parses damaged and random DNS packets to a query or to null, never throwing or hanging', () => {
        const prng = createPrng(SEED + 4);

        for (let index = 0; index < ITERATIONS; index += 1) {
            const name = Array.from(
                { length: prng.int(1, 4) },
                () => `x${prng.string(12)}`
            );
            const packet = queryPacket(name, DNS_TYPE.PTR);
            const label = `seed ${prng.seed} iteration ${index}`;

            expect(parseDnsQuery(packet)?.questions, label).toEqual([
                { name, type: DNS_TYPE.PTR, unicast: false }
            ]);
            expect(encodeName(name).byteLength, label).toBeGreaterThan(2);

            const query = parseDnsQuery(
                prng.bool(0.7) ? damage(prng, packet) : prng.bytes(60)
            );

            if (query !== null) {
                expect(Number.isInteger(query.id), label).toBe(true);
            }
        }
    });

    it('answers or drops hostile mDNS datagrams through the listener, and stays able to answer', async () => {
        const prng = createPrng(SEED + 5);
        const { ask, close, malformed, sent } = await respond([
            LOOPBACK,
            '192.0.2.7'
        ]);
        const good = queryPacket(SERVICE, DNS_TYPE.PTR);
        let hostile = 0;

        for (let index = 0; index < ITERATIONS; index += 1) {
            const label = `seed ${prng.seed} iteration ${index}`;
            const datagram = hostileQuery(prng);
            const on = prng.pick([LOOPBACK, '192.0.2.7']);
            const from = {
                address: prng.pick([LOOPBACK, '192.0.2.9', '198.51.100.1']),
                port: prng.pick([5353, 50_000])
            };
            const isHeard =
                from.address === (on === LOOPBACK ? LOOPBACK : '192.0.2.9');
            const before = malformed();

            sent.length = 0;
            expect(() => {
                ask(on, datagram, from);
            }, label).not.toThrow();
            expect(sent.length, label).toBeLessThanOrEqual(isHeard ? 1 : 0);
            hostile += malformed() - before;

            if (!isHeard) {
                expect(malformed(), label).toBe(before);
            }

            for (const { from: via, text, to } of sent) {
                expect(via, label).toBe(on);
                expect([from, GROUP], label).toContainEqual(to);
                expect(text.length, label).toBeLessThanOrEqual(9000);
            }

            sent.length = 0;
            ask(LOOPBACK, good, { address: LOOPBACK, port: 5353 });
            expect(sent, label).toHaveLength(1);
        }

        expect(hostile).toBeGreaterThan(ITERATIONS / 20);
        await close();
    });

    it('reads damaged and random challenges to one it can answer or to an error, never throwing', () => {
        const prng = createPrng(SEED + 6);

        for (let index = 0; index < ITERATIONS; index += 1) {
            const label = `seed ${prng.seed} iteration ${index}`;
            const nonce = prng.bytes(40);
            const challenge = bytesField(
                1,
                Buffer.concat([
                    bytesField(2, nonce),
                    varintField(1, prng.int(0, 1)),
                    varintField(3, prng.int(0, 1))
                ])
            );

            expect(parseChallenge(challenge), label).toMatchObject({ nonce });

            const parsed = parseChallenge(
                prng.bool(0.7) ? damage(prng, challenge) : prng.bytes(60)
            );

            if (typeof parsed === 'string') {
                expect(['malformed', 'unsupported'], label).toContain(parsed);
            } else {
                expect(['sha1', 'sha256'], label).toContain(parsed.hash);
            }
        }
    });
});
