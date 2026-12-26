import { describe, expect, test } from 'vitest';
import { startWorld, type WorldOptions } from './webcodecsDcWorld.helpers';

/** 8 Mbit/s at 30 frames a second, on a link of 12 Mbit/s. */
const NARROW: WorldOptions = {
    decodeMs: 5,
    deltaBytes: 33_333,
    fps: 30,
    isDutiful: false,
    keyBytes: 1_000_000,
    linkBytesPerMs: 1500,
    takesTurns: true
};

/** 20 Mbit/s at 60 frames a second, on a link of 100 Mbit/s. */
const WIDE: WorldOptions = {
    decodeMs: 12,
    deltaBytes: 41_667,
    fps: 60,
    isDutiful: false,
    keyBytes: 2_000_000,
    linkBytesPerMs: 12_500,
    takesTurns: false
};

/** A decoder no faster than the stream, and a keyframe of half a second. */
const TIGHT: WorldOptions = {
    decodeMs: 16.6,
    deltaBytes: 10_000,
    fps: 60,
    isDutiful: false,
    keyBytes: 4_700_000,
    linkBytesPerMs: 10_000,
    takesTurns: true
};

/**
 * Find the longest time without a break in which three or more frames waited.
 * @param waiting - How many waited in each millisecond.
 * @returns The time in milliseconds.
 */
function longestLag(waiting: readonly number[]): number {
    let longest = 0;
    let sofar = 0;

    for (const count of waiting) {
        sofar = count >= 3 ? sofar + 1 : 0;
        longest = Math.max(longest, sofar);
    }

    return longest;
}

describe('webcodecs-dc: one frame lost on a busy link', () => {
    test.each([
        ['a narrow link that the channels share in turns', NARROW],
        ['a wide link with one queue', WIDE],
        [
            'a sender that waits for its link, however large the keyframe',
            { ...NARROW, isDutiful: true, keyBytes: 5_000_000 }
        ],
        [
            'the same with one queue and more frames',
            { ...WIDE, isDutiful: true, keyBytes: 5_000_000 }
        ]
    ])('costs one keyframe: %s', async (_name, options) => {
        const world = await startWorld(options);

        await world.run(5000);

        const before = world.keyframes();

        world.loseDelta();
        await world.run(30_000);
        expect(world.keyframes() - before).toBe(1);
    });
});

describe('webcodecs-dc: a decoder that takes frames and gives none back', () => {
    test('is a stall, though pings are answered and keyframes come', async () => {
        const world = await startWorld({ ...WIDE, isDutiful: true });

        await world.run(5000);
        world.hangDecoder();
        await world.run(4000);
        expect(world.health()).toEqual([]);
        await world.run(2000);
        expect(world.health()).toEqual(['stalled']);
        await world.run(60_000);
        expect(world.health()).toEqual(['stalled']);
        expect(world.keyframes()).toBeGreaterThan(10);
    });
});

describe('webcodecs-dc: a decoder no faster than the stream', () => {
    test('is behind a slow keyframe for little more than a second at a time', async () => {
        const world = await startWorld(TIGHT);
        const waiting = await world.run(12_000);

        expect(Math.max(...waiting)).toBe(30);
        expect(longestLag(waiting)).toBeLessThan(1500);
    });

    test('is never behind by more than a frame when the sender waits for its link', async () => {
        const world = await startWorld({ ...TIGHT, isDutiful: true });
        const waiting = await world.run(12_000);

        expect(Math.max(...waiting)).toBe(1);
    });
});
