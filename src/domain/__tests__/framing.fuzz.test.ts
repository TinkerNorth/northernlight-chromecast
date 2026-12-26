import { afterAll, assert, describe, expect, test } from 'vitest';
import { createPrng, objectPrototypeKeys, type Prng } from '../../test/prng';
import {
    decodeClockPacket,
    DHPP_KIND_PING,
    DHPP_KIND_PONG,
    DHPP_PACKET_BYTES,
    encodeClockPacket
} from '../dhpp';
import {
    buildAacLcAudioSpecificConfig,
    decodeDhwaPacket,
    DHWA_CODEC_ID,
    DHWA_FLAG,
    DHWA_HEADER_BYTES,
    encodeDhwaPacket,
    isAdtsFrame,
    parseOpusTocFrameDurationUs
} from '../dhwa';
import {
    chunkDhwcFrame,
    decodeDhwcChunk,
    deriveDhwcCodecCandidates,
    DHWC_CODEC_ID,
    DHWC_FLAG,
    DHWC_HEADER_BYTES,
    encodeDhwcChunk,
    lookupDhwcCodec,
    type DhwcChunkMessage
} from '../dhwc';
import { createFrameReassembler } from '../dhwcReassembly';
import { buildOpusHead, OPUS_SURROUND_5_1 } from '../opusHead';
import { describeError } from '../report';

const SEEDS: readonly number[] = [3, 11, 2024, 0xc0ffee];
const ITERATIONS = 300;
const PROTOTYPE_KEYS = objectPrototypeKeys();
const OPUS_FRAME_DURATIONS_US = new Set([
    2500, 5000, 10_000, 20_000, 40_000, 60_000
]);
const CODEC_CANDIDATE_PATTERN =
    /^(?:avc1\.[0-9a-f]{6}|hvc1\.[ABC]?\d+\.[0-9A-F]+\.[LH]\d+(?:\.[0-9A-F]{2}){0,6}|vp09\.\d{2}\.\d{2}\.\d{2})$/u;

/**
 * Mutate a valid packet: truncate, extend, flip bytes or overwrite a field
 * region with hostile bytes.
 * @param prng - Seeded generator.
 * @param valid - Valid encoded packet.
 * @returns Mutated copy (the input is untouched).
 */
function mutatePacket(prng: Prng, valid: Uint8Array): Uint8Array<ArrayBuffer> {
    const roll = prng.int(0, 3);

    if (roll === 0) {
        return valid.slice(0, prng.int(0, valid.byteLength));
    }

    if (roll === 1) {
        const extended = new Uint8Array(valid.byteLength + prng.int(1, 64));

        extended.set(valid);

        return extended;
    }

    const copy = valid.slice();
    const flips = prng.int(1, 6);

    for (let index = 0; index < flips; index += 1) {
        copy[prng.int(0, copy.byteLength - 1)] = prng.int(0, 255);
    }

    if (roll === 3) {
        new DataView(copy.buffer).setFloat64(16, prng.hostileNumber(), true);
    }

    return copy;
}

/**
 * Build a random but well-formed DHWC chunk.
 * @param prng - Seeded generator.
 * @returns Encoded chunk bytes.
 */
function validDhwcChunk(prng: Prng): Uint8Array<ArrayBuffer> {
    const chunkCount = prng.int(1, 8);

    return encodeDhwcChunk(
        {
            chunkCount,
            chunkIdx: prng.int(0, chunkCount - 1),
            codec: prng.pick(Object.values(DHWC_CODEC_ID)),
            flags: prng.pick([0, DHWC_FLAG.KEY, DHWC_FLAG.DESC, 3]),
            frameId: prng.int(0, 0xffff_ffff),
            hostDrawMs: prng.float() * 1e7
        },
        prng.bytes(256)
    );
}

/**
 * Build a random but well-formed DHWA packet.
 * @param prng - Seeded generator.
 * @returns Encoded packet bytes.
 */
function validDhwaPacket(prng: Prng): Uint8Array<ArrayBuffer> {
    return encodeDhwaPacket(
        {
            channels: prng.pick([2, 6] as const),
            codec: prng.pick(Object.values(DHWA_CODEC_ID)),
            flags: prng.pick([0, DHWA_FLAG.KEY, DHWA_FLAG.DESC]),
            frameId: prng.int(0, 0xffff_ffff),
            hostCaptureMs: prng.float() * 1e7,
            sampleRate: prng.pick([8000, 16_000, 44_100, 48_000])
        },
        prng.bytes(256)
    );
}

/**
 * Build a random but well-formed DHPP clock packet.
 * @param prng - Seeded generator.
 * @returns Encoded packet bytes.
 */
function validClockPacket(prng: Prng): Uint8Array<ArrayBuffer> {
    return encodeClockPacket({
        clientT0Ms: prng.float() * 1e7,
        hostNowMs: prng.float() * 1e7,
        kind: prng.pick([DHPP_KIND_PING, DHPP_KIND_PONG] as const),
        seq: prng.int(0, 0xffff_ffff)
    });
}

/**
 * Produce a hostile binary input: pure noise, a mutated valid packet or a
 * view into a larger buffer at a random offset.
 * @param prng - Seeded generator.
 * @param valid - Valid packet to mutate.
 * @returns Candidate input.
 */
function hostileBytes(prng: Prng, valid: Uint8Array): Uint8Array {
    const roll = prng.int(0, 2);

    if (roll === 0) {
        return prng.bytes(96);
    }

    const mutated = mutatePacket(prng, valid);

    if (roll === 1) {
        return mutated;
    }

    const offset = prng.int(1, 7);
    const backing = new Uint8Array(mutated.byteLength + offset);

    backing.set(mutated, offset);

    return backing.subarray(offset);
}

/**
 * Run one fuzz step, re-throwing any escaping exception with the seed and
 * iteration so the failure can be replayed.
 * @param label - Seed and iteration.
 * @param action - Step under test.
 * @returns The step result.
 */
function labelled<T>(label: string, action: () => T): T {
    try {
        return action();
    } catch (error) {
        return assert.fail(`${label}: ${describeError(error)}`);
    }
}

/**
 * Deterministically shuffle a list (Fisher-Yates) without mutating it.
 * @param prng - Seeded generator.
 * @param items - Items to shuffle.
 * @returns Shuffled copy.
 */
function shuffled<T>(prng: Prng, items: readonly T[]): T[] {
    const copy = [...items];

    for (let index = copy.length - 1; index > 0; index -= 1) {
        const swap = prng.int(0, index);
        const current = copy[index];
        const other = copy[swap];

        if (current !== undefined && other !== undefined) {
            copy[index] = other;
            copy[swap] = current;
        }
    }

    return copy;
}

describe('binary DataChannel framing seeded fuzzing', () => {
    afterAll(() => {
        expect(objectPrototypeKeys()).toEqual(PROTOTYPE_KEYS);
    });

    test.each(SEEDS)(
        'DHWC chunks decode to null or a frozen, in-bounds, re-encodable chunk (seed %i)',
        (seed) => {
            const prng = createPrng(seed);

            for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
                const label = `seed ${seed} iteration ${iteration}`;
                const input = hostileBytes(prng, validDhwcChunk(prng));
                const chunk = labelled(label, () => decodeDhwcChunk(input));

                if (chunk === null) {
                    continue;
                }

                expect(Object.isFrozen(chunk), label).toBe(true);
                expect(chunk.chunkIdx, label).toBeLessThan(chunk.chunkCount);
                expect(Number.isFinite(chunk.hostDrawMs), label).toBe(true);
                expect(chunk.payload.byteLength, label).toBe(chunk.payloadLen);
                expect(
                    DHWC_HEADER_BYTES + chunk.payloadLen,
                    label
                ).toBeLessThanOrEqual(input.byteLength);
                expect(
                    decodeDhwcChunk(encodeDhwcChunk(chunk, chunk.payload)),
                    label
                ).toEqual(chunk);
            }
        }
    );

    test.each(SEEDS)(
        'DHWA packets decode to null or a frozen packet with a valid layout (seed %i)',
        (seed) => {
            const prng = createPrng(seed);

            for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
                const label = `seed ${seed} iteration ${iteration}`;
                const input = hostileBytes(prng, validDhwaPacket(prng));
                const packet = labelled(label, () => decodeDhwaPacket(input));

                if (packet === null) {
                    continue;
                }

                expect(Object.isFrozen(packet), label).toBe(true);
                expect([2, 6], label).toContain(packet.channels);
                expect(packet.sampleRate, label).toBeGreaterThanOrEqual(8000);
                expect(packet.sampleRate, label).toBeLessThanOrEqual(48_000);
                expect(Number.isFinite(packet.hostCaptureMs), label).toBe(true);
                expect(
                    DHWA_HEADER_BYTES + packet.payloadLen,
                    label
                ).toBeLessThanOrEqual(input.byteLength);
                expect(
                    decodeDhwaPacket(encodeDhwaPacket(packet, packet.payload)),
                    label
                ).toEqual(packet);
            }
        }
    );

    test.each(SEEDS)(
        'DHPP clock packets decode to null or a frozen finite PING/PONG (seed %i)',
        (seed) => {
            const prng = createPrng(seed);

            for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
                const label = `seed ${seed} iteration ${iteration}`;
                const input = hostileBytes(prng, validClockPacket(prng));
                const packet = labelled(label, () => decodeClockPacket(input));

                if (packet === null) {
                    continue;
                }

                expect(input.byteLength, label).toBeGreaterThanOrEqual(
                    DHPP_PACKET_BYTES
                );
                expect(Object.isFrozen(packet), label).toBe(true);
                expect([DHPP_KIND_PING, DHPP_KIND_PONG], label).toContain(
                    packet.kind
                );
                expect(Number.isFinite(packet.clientT0Ms), label).toBe(true);
                expect(Number.isFinite(packet.hostNowMs), label).toBe(true);
                expect(
                    decodeClockPacket(encodeClockPacket(packet)),
                    label
                ).toEqual(packet);
            }
        }
    );

    test.each(SEEDS)(
        'the reassembler survives hostile chunk streams and only emits exact frames (seed %i)',
        (seed) => {
            const prng = createPrng(seed);
            const reassembler = createFrameReassembler(8, 40);
            let nowMs = 1;
            let lastDropped = 0;

            for (
                let iteration = 0;
                iteration < ITERATIONS * 3;
                iteration += 1
            ) {
                const label = `seed ${seed} iteration ${iteration}`;
                const chunkCount = prng.int(1, 4);
                const payload = prng.bytes(32);
                const message: DhwcChunkMessage = {
                    chunkCount,
                    chunkIdx: prng.int(0, chunkCount - 1),
                    codec: DHWC_CODEC_ID.VP9,
                    flags: prng.pick([0, DHWC_FLAG.KEY]),
                    frameId: prng.int(0, 24),
                    hostDrawMs: nowMs,
                    payload,
                    payloadLen: payload.byteLength
                };

                nowMs += prng.pick([0, 1, 5, 50, prng.hostileNumber()]);

                const stepNowMs = nowMs;
                const frame = labelled(label, () => {
                    const pushed = reassembler.push(message, stepNowMs);

                    reassembler.pruneExpired(stepNowMs);

                    return pushed;
                });

                const drops = reassembler.drainDrops();

                expect(Object.isFrozen(drops), label).toBe(true);
                expect(
                    reassembler.droppedIncomplete(),
                    label
                ).toBeGreaterThanOrEqual(lastDropped);
                lastDropped = reassembler.droppedIncomplete();

                if (frame !== null) {
                    expect(Object.isFrozen(frame), label).toBe(true);
                }
            }
        }
    );

    test.each(SEEDS)(
        'chunked frames of random sizes always reassemble byte-identically (seed %i)',
        (seed) => {
            const prng = createPrng(seed);
            const reassembler = createFrameReassembler();

            for (let frameId = 0; frameId < 60; frameId += 1) {
                const payload = prng.bytes(4096);
                const encoded = chunkDhwcFrame(
                    {
                        codec: DHWC_CODEC_ID.H264_ANNEXB,
                        flags: DHWC_FLAG.KEY,
                        frameId,
                        hostDrawMs: frameId,
                        payload
                    },
                    prng.int(
                        Math.max(1, Math.ceil(payload.byteLength / 255)),
                        600
                    )
                );
                const order = shuffled(prng, encoded);
                const frames = order
                    .map((bytes) => decodeDhwcChunk(bytes))
                    .map((chunk) =>
                        chunk === null ? null : reassembler.push(chunk, 1)
                    )
                    .filter((frame) => frame !== null);

                expect(frames, `seed ${seed} frame ${frameId}`).toHaveLength(1);
                expect(
                    frames[0]?.payload,
                    `seed ${seed} frame ${frameId}`
                ).toEqual(payload);
            }
        }
    );

    test.each(SEEDS)(
        'audio payload helpers never throw on random payloads and sample rates (seed %i)',
        (seed) => {
            const prng = createPrng(seed);

            for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
                const label = `seed ${seed} iteration ${iteration}`;
                const payload = prng.bytes(8);
                const duration = parseOpusTocFrameDurationUs(payload);
                const rate = prng.pick([
                    prng.hostileNumber(),
                    prng.int(0, 200_000),
                    48_000
                ]);
                const asc = buildAacLcAudioSpecificConfig(
                    rate,
                    prng.pick([2, 6] as const)
                );
                const head = buildOpusHead(OPUS_SURROUND_5_1, rate);

                if (payload.byteLength === 0) {
                    expect(duration, label).toBeNull();
                } else {
                    expect(
                        OPUS_FRAME_DURATIONS_US.has(duration ?? -1),
                        label
                    ).toBe(true);
                }

                expect(typeof isAdtsFrame(payload), label).toBe('boolean');
                expect(asc === null || asc.byteLength === 2, label).toBe(true);
                expect(head.byteLength, label).toBe(
                    21 + OPUS_SURROUND_5_1.mapping.length
                );
                expect(
                    new TextDecoder().decode(head.subarray(0, 8)),
                    label
                ).toBe('OpusHead');
            }
        }
    );

    test.each(SEEDS)(
        'deriveDhwcCodecCandidates always emits frozen, deduplicated valid codec strings for hostile avcC and hvcC bytes (seed %i)',
        (seed) => {
            const prng = createPrng(seed);
            const specs = Object.values(DHWC_CODEC_ID)
                .map(lookupDhwcCodec)
                .filter((spec) => spec !== null);

            for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
                const label = `seed ${seed} iteration ${iteration}`;
                const spec = prng.pick(specs);
                const raw = prng.bytes(32);

                if (raw.byteLength > 0 && prng.bool()) {
                    raw[0] = 1;
                }

                const offset = prng.int(0, 4);
                const backing = new Uint8Array(raw.byteLength + offset);

                backing.set(raw, offset);

                const desc = prng.bool() ? backing.subarray(offset) : null;
                const candidates = labelled(label, () =>
                    deriveDhwcCodecCandidates(spec, desc)
                );

                expect(Object.isFrozen(candidates), label).toBe(true);
                expect(candidates.length, label).toBeGreaterThanOrEqual(2);
                expect(new Set(candidates).size, label).toBe(candidates.length);

                for (const candidate of candidates) {
                    expect(candidate, label).toMatch(CODEC_CANDIDATE_PATTERN);
                }
            }
        }
    );
});
