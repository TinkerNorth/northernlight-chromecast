import { describe, expect, test } from 'vitest';
import { DHPP_KIND_PONG, encodeClockPacket } from '../../domain/dhpp';
import { DHWC_CODEC_ID, DHWC_FLAG, encodeDhwcChunk } from '../../domain/dhwc';
import type { KeyframeReason } from '../../domain/protocol';
import {
    createFakeDataChannel,
    createFakeStage,
    createFakeStreamEnv,
    createFakeVideoFrame,
    type FakeStreamEnv,
    type FakeStreamEnvOptions
} from '../../test/fakeStreamScope';
import type { StreamMetricsSnapshot } from '../types';
import { startWebCodecsDcSession } from '../webcodecsDcSession';
import { dcRequest, flush } from './webcodecsDcSession.helpers';

const { DESC, KEY } = DHWC_FLAG;
const LATEST_ID = 0xffffffff;

interface FrameOptions {
    readonly codec?: number;
    readonly flags?: number;
    /** Chunk index and chunk count (default a frame in one chunk). */
    readonly part?: readonly [number, number];
    readonly payload?: readonly number[];
}

interface Rig {
    /** First payload byte of every chunk the decoders were given. */
    readonly decoded: () => readonly (number | undefined)[];
    readonly env: FakeStreamEnv;
    readonly health: string[];
    readonly requests: {
        readonly atMs: number;
        readonly frameId: number | null;
        readonly reason: KeyframeReason;
    }[];
    /** Send a message on the lossy channel. */
    readonly lossy: (frameId: number, options?: FrameOptions) => void;
    readonly metrics: () => Promise<StreamMetricsSnapshot>;
    /** Send a message on the reliable channel. */
    readonly reliable: (frameId: number, options?: FrameOptions) => void;
    /** Let time pass in steps of the session's sweep. */
    readonly wait: (ms: number) => void;
}

/**
 * Start a session with both video channels and record what it decodes, asks
 * for and reports. Like the receiver, it is stopped once it cannot go on. A
 * frame's payload is the low byte of its id.
 * @param options - Browser environment options.
 * @returns The rig.
 */
async function startSession(options: FakeStreamEnvOptions = {}): Promise<Rig> {
    const env = createFakeStreamEnv(options);
    const health: string[] = [];
    const requests: Rig['requests'] = [];

    const { session } = await startWebCodecsDcSession(
        env.scope,
        createFakeStage().port,
        dcRequest({
            onHealth: (value): void => {
                health.push(value);

                if (value !== 'live' && value !== 'stalled') {
                    session.stop();
                }
            },
            onKeyframeRequest: ({ frameId, reason }): void => {
                requests.push({
                    atMs: env.scope.performance.now(),
                    frameId,
                    reason
                });
            },
            unorderedVideo: true
        })
    );

    const sendOn =
        (label: string) =>
        (
            frameId: number,
            { codec, flags, part = [0, 1], payload }: FrameOptions = {}
        ): void => {
            env.pcs[0]?.channels
                .find((channel) => channel.label === label)
                ?.emitMessage(
                    encodeDhwcChunk(
                        {
                            chunkCount: part[1],
                            chunkIdx: part[0],
                            codec: codec ?? DHWC_CODEC_ID.VP9,
                            flags: flags ?? 0,
                            frameId,
                            hostDrawMs: env.scope.performance.now()
                        },
                        Uint8Array.from(payload ?? [frameId % 256])
                    )
                );
        };

    return {
        decoded: () =>
            env.encodedVideoChunks.map(
                (chunk) => new Uint8Array(chunk.data)[0]
            ),
        env,
        health,
        lossy: sendOn('video-u'),
        metrics: async () => session.getMetrics(),
        reliable: sendOn('video'),
        requests,
        wait: (ms): void => {
            for (let passed = 0; passed < ms; passed += 10) {
                env.advanceTime(10);
                env.fireIntervals();
            }
        }
    };
}

/**
 * Start a session whose decoder is configured and has taken a keyframe.
 * @param frameId - Id of the keyframe.
 * @returns The rig.
 */
async function startDecoding(frameId = 1): Promise<Rig> {
    const rig = await startSession();

    rig.reliable(frameId, { flags: KEY });
    await flush();
    expect(rig.decoded()).toEqual([frameId % 256]);

    return rig;
}

describe('webcodecs-dc: a broken chain', () => {
    test('a frame that was given up is followed by no delta until a keyframe', async () => {
        const rig = await startDecoding();

        rig.lossy(2, { part: [0, 2] });
        rig.wait(90);
        rig.lossy(3);
        rig.lossy(4);
        expect(rig.decoded()).toEqual([1]);
        expect(rig.requests[0]).toMatchObject({
            frameId: 2,
            reason: 'reassembly-timeout'
        });

        rig.reliable(5, { flags: KEY });
        rig.lossy(6);
        expect(rig.decoded()).toEqual([1, 5, 6]);
    });

    test.each([
        ['', 1],
        [' across the wrap', LATEST_ID]
    ])(
        'a frame of which no chunk arrives breaks it too%s',
        async (_name, first) => {
            const rig = await startSession();
            const id = (offset: number): number => (first + offset) >>> 0;

            rig.reliable(first, { flags: KEY });
            await flush();
            rig.lossy(id(2));
            rig.lossy(id(3));
            expect(rig.decoded()).toEqual([first % 256]);
            expect(rig.requests).toEqual([
                { atMs: 1000, frameId: id(2), reason: 'missing-keyframe' }
            ]);
            rig.reliable(id(4), { flags: KEY });
            rig.lossy(id(5));
            expect(rig.decoded()).toEqual([first % 256, id(4), id(5)]);
        }
    );

    test('a keyframe that comes after its first delta is shown, and the deltas after it wait for one more', async () => {
        const rig = await startDecoding();

        rig.lossy(3);
        rig.reliable(2, { flags: KEY });
        rig.lossy(4);
        rig.lossy(5);
        expect(rig.decoded()).toEqual([1, 2]);

        rig.wait(260);
        expect(rig.requests).toMatchObject([
            { frameId: 3, reason: 'missing-keyframe' },
            { frameId: 5, reason: 'missing-keyframe' }
        ]);
        rig.reliable(6, { flags: KEY });
        rig.lossy(7);
        rig.wait(1000);
        expect(rig.decoded()).toEqual([1, 2, 6, 7]);
        expect(rig.requests).toHaveLength(2);
    });

    test('a whole delta that comes after the next one is not decoded, nor is what follows it', async () => {
        const rig = await startDecoding();

        for (const frameId of [3, 2, 4]) {
            rig.lossy(frameId);
        }

        expect(rig.decoded()).toEqual([1]);
        rig.reliable(5, { flags: KEY });
        rig.lossy(6);
        expect(rig.decoded()).toEqual([1, 5, 6]);
    });

    test('a delta that overtakes one still arriving waits for it', async () => {
        const rig = await startDecoding();

        rig.lossy(2, { part: [0, 2] });
        rig.lossy(4);
        rig.lossy(3);
        rig.wait(20);
        expect(rig.decoded()).toEqual([1]);

        rig.lossy(2, { part: [1, 2] });
        expect(rig.decoded()).toEqual([1, 2, 3, 4]);
        rig.wait(500);
        expect(rig.requests).toEqual([]);
    });

    test.each([
        ['', 1],
        [' across the wrap', LATEST_ID - 1]
    ])(
        'deltas that overtake a slow keyframe are decoded after it%s',
        async (_name, first) => {
            const rig = await startDecoding(first);
            const id = (offset: number): number => (first + offset) >>> 0;

            rig.reliable(id(1), { flags: KEY, part: [0, 2] });
            rig.lossy(id(2));
            rig.lossy(id(3));
            rig.wait(300);
            rig.reliable(id(1), { flags: KEY, part: [1, 2] });
            expect(rig.decoded()).toEqual(
                [first, id(1), id(2), id(3)].map((frameId) => frameId % 256)
            );
            expect(rig.requests).toEqual([]);
        }
    );

    test('a keyframe slower than a whole second of deltas is still decoded', async () => {
        const rig = await startDecoding();

        rig.reliable(2, { flags: KEY, part: [0, 2] });

        for (let frameId = 3; frameId < 63; frameId += 1) {
            rig.lossy(frameId);
        }

        rig.reliable(2, { flags: KEY, part: [1, 2] });
        expect(rig.decoded()).toEqual([1, 2]);
        rig.reliable(63, { flags: KEY });
        rig.lossy(64);
        expect(rig.decoded()).toEqual([1, 2, 63, 64]);
    });

    test('a delta lost while an older keyframe arrives breaks the chain after that keyframe', async () => {
        const rig = await startDecoding();

        rig.reliable(2, { flags: KEY, part: [0, 2] });
        rig.lossy(3, { part: [0, 2] });
        rig.wait(90);
        rig.reliable(2, { flags: KEY, part: [1, 2] });
        rig.lossy(4);
        expect(rig.decoded()).toEqual([1, 2]);

        rig.wait(250);
        expect(rig.requests.length).toBeGreaterThan(0);
        rig.reliable(5, { flags: KEY });
        rig.lossy(6);
        expect(rig.decoded()).toEqual([1, 2, 5, 6]);
    });

    test.each([
        ['', 1],
        [' across the wrap', LATEST_ID - 4]
    ])(
        'the request names the latest frame that is missing, also when an older one comes late%s',
        async (_name, first) => {
            const rig = await startDecoding(first);
            const id = (offset: number): number => (first + offset) >>> 0;

            rig.lossy(id(4), { part: [0, 2] });
            rig.wait(80);
            rig.lossy(id(5));
            rig.lossy(id(2));
            rig.wait(260);
            expect(rig.requests.map(({ frameId }) => frameId)).toEqual([
                id(4),
                id(5)
            ]);
        }
    );

    test('a delta the decoder refuses breaks the chain', async () => {
        const rig = await startDecoding();

        rig.env.decoders[0]?.setDecodeThrows(true);
        rig.lossy(2);
        rig.env.decoders[0]?.setDecodeThrows(false);
        rig.lossy(3);
        expect(rig.decoded()).not.toContain(3);
        expect(rig.requests[0]).toMatchObject({
            frameId: 2,
            reason: 'decoder-error'
        });
    });

    test('a late chunk of a frame older than the last keyframe breaks nothing', async () => {
        const rig = await startDecoding();

        rig.reliable(5, { flags: KEY });
        rig.lossy(3, { part: [0, 2] });
        rig.lossy(6);
        rig.wait(200);
        rig.lossy(7);
        expect(rig.decoded()).toEqual([1, 5, 6, 7]);
        expect(rig.requests).toEqual([]);
    });
});

describe('webcodecs-dc: a keyframe that was overtaken', () => {
    test.each([
        ['', 1],
        [' across the wrap', LATEST_ID - 1]
    ])(
        'is shown and mends nothing, nor does the next one that was: another is asked for, also when nothing follows%s',
        async (_name, first) => {
            const rig = await startDecoding(first);
            const id = (offset: number): number => (first + offset) >>> 0;

            rig.lossy(id(3));
            rig.reliable(id(1), { flags: KEY });
            rig.reliable(id(2), { flags: KEY });
            rig.wait(260);
            expect(rig.decoded()).toEqual(
                [first, id(1), id(2)].map((frameId) => frameId % 256)
            );
            expect(rig.requests.map(({ frameId }) => frameId)).toEqual([
                id(3),
                id(3)
            ]);
            rig.reliable(id(4), { flags: KEY });
            rig.lossy(id(5));
            rig.wait(1000);
            expect(rig.decoded().slice(-2)).toEqual([id(4), id(5)]);
            expect(rig.requests).toHaveLength(2);
        }
    );

    test('by 1,000 ids was; by more, the ids jumped and it mends', async () => {
        const rig = await startDecoding(5000);

        rig.lossy(6002);
        rig.reliable(5002, { flags: KEY });
        rig.lossy(5003);
        expect(rig.decoded()).toEqual([5000 % 256, 5002 % 256]);

        // 5003 was dropped: the latest frame that is missing is still 6002.
        rig.reliable(5001, { flags: KEY });
        rig.lossy(5002);
        expect(rig.decoded().slice(-2)).toEqual([5001 % 256, 5002 % 256]);
    });

    test('after a jump of the ids, a slow one is an answer and what was lost is forgotten', async () => {
        const rig = await startDecoding(1000);

        rig.lossy(2200);

        for (let part = 0; part < 3; part += 1) {
            rig.reliable(1100, { flags: KEY, part: [part, 3] });
            rig.wait(200);
        }

        rig.lossy(1101);
        rig.lossy(1103);
        rig.reliable(1250, { flags: KEY });
        rig.lossy(1251);
        expect(rig.decoded().slice(1)).toEqual(
            [1100, 1101, 1250, 1251].map((frameId) => frameId % 256)
        );
        expect(rig.requests.map(({ frameId }) => frameId)).toEqual([
            2200, 1103
        ]);
    });

    test.each([
        ['in order', 1, [1, 3]],
        ['the later one first', 1, [3, 1]],
        ['in order, across the wrap', LATEST_ID - 1, [1, 3]],
        ['the later one first, across the wrap', LATEST_ID - 1, [3, 1]]
    ])(
        'by the later of two frames given up together mends nothing; they began to come %s',
        async (_name, first, begun) => {
            const rig = await startDecoding(first);
            const id = (offset: number): number => (first + offset) >>> 0;

            for (const offset of begun) {
                rig.lossy(id(offset), { part: [0, 2] });
            }

            rig.wait(90);
            rig.reliable(id(2), { flags: KEY });
            rig.wait(260);
            expect(rig.decoded()).toEqual([first % 256, id(2) % 256]);
            expect(rig.requests.map(({ frameId }) => frameId)).toEqual([
                id(3),
                id(3)
            ]);
        }
    );

    test('by a frame the decoder had when it failed mends nothing', async () => {
        const rig = await startDecoding();

        rig.reliable(5, { flags: KEY });
        rig.env.decoders[0]?.emitError(new Error('decode failed'));
        rig.reliable(3, { flags: KEY });
        await flush();
        rig.lossy(4);
        rig.wait(250);
        expect(rig.decoded()).toEqual([1, 5, 3]);
        expect(rig.requests).toHaveLength(2);
    });

    test('and given up, but then comes whole, mends the chain', async () => {
        const rig = await startDecoding();

        rig.lossy(2, { flags: KEY, part: [0, 2] });
        rig.wait(90);
        expect(rig.requests).toMatchObject([{ frameId: 2 }]);
        rig.lossy(2, { flags: KEY });
        rig.lossy(3);
        expect(rig.decoded()).toEqual([1, 2, 3]);
    });
});

describe('webcodecs-dc: the picture never goes back', () => {
    test('a keyframe up to 1,000 ids older than the newest frame is dropped; one further back is taken', async () => {
        const rig = await startDecoding(5000);

        rig.lossy(5001);
        rig.reliable(4001, { flags: KEY });
        rig.lossy(5002);
        rig.reliable(4002, { flags: KEY });
        expect(rig.decoded()).toEqual(
            [5000, 5001, 5002].map((frameId) => frameId % 256)
        );
        rig.reliable(4001, { flags: KEY });
        rig.lossy(4002, { part: [0, 2] });
        rig.lossy(4003);
        rig.lossy(4002, { part: [1, 2] });
        expect(rig.decoded().slice(3)).toEqual(
            [4001, 4002, 4003].map((frameId) => frameId % 256)
        );
        expect(rig.requests).toEqual([]);

        const { metrics } = await rig.metrics();

        expect(metrics).toMatchObject({ framesDropped: 2 });
    });

    test('nor does its description do anything', async () => {
        const rig = await startSession();
        const codec = DHWC_CODEC_ID.H264_AVCC;

        rig.reliable(5, { codec, flags: DESC, payload: [1, 2, 3] });
        rig.reliable(5, { codec, flags: KEY });
        await flush();
        rig.lossy(6, { codec });
        rig.lossy(4, { codec, flags: DESC, payload: [1, 2, 4] });
        rig.lossy(4, { codec, flags: KEY });
        await flush();
        rig.lossy(7, { codec });
        expect(rig.decoded()).toEqual([5, 6, 7]);
        expect(rig.env.decoders[0]?.configs).toHaveLength(1);
        expect(rig.requests).toEqual([]);
    });

    test('nor does what is older hold back what follows', async () => {
        const rig = await startDecoding();

        rig.reliable(6, { flags: KEY });
        rig.lossy(7);
        rig.lossy(5, { part: [0, 2] });
        rig.reliable(4, { flags: KEY });
        rig.lossy(8);
        expect(rig.decoded()).toEqual([1, 6, 7, 8]);
        rig.wait(200);
        expect(rig.requests).toEqual([]);
    });
});

describe('webcodecs-dc: a frame that is still arriving', () => {
    test('is not given up on the lossy channel, however long it takes', async () => {
        const rig = await startDecoding();

        for (let part = 0; part < 6; part += 1) {
            rig.lossy(2, { part: [part, 6] });
            rig.wait(70);
        }

        expect(rig.decoded()).toEqual([1, 2]);
        expect(rig.requests).toEqual([]);
    });

    test('is given up 80 ms after its last chunk came', async () => {
        const rig = await startDecoding();

        rig.lossy(2, { part: [0, 3] });
        rig.wait(70);
        rig.lossy(2, { part: [1, 3] });
        rig.env.advanceTime(79);
        rig.env.fireIntervals();
        expect(rig.requests).toEqual([]);
        rig.env.advanceTime(1);
        rig.env.fireIntervals();
        expect(rig.requests).toEqual([
            { atMs: 1150, frameId: 2, reason: 'reassembly-timeout' }
        ]);
    });
});

describe('webcodecs-dc: no request while its answer is arriving', () => {
    test.each([
        ['on the reliable channel', 'reliable', 1],
        ['on the lossy channel', 'lossy', 1],
        ['across the wrap', 'reliable', LATEST_ID - 2]
    ] as const)(
        'a keyframe that arrives slowly is not asked for again: %s',
        async (_name, channel, first) => {
            const rig = await startDecoding(first);
            const id = (offset: number): number => (first + offset) >>> 0;

            rig.lossy(id(2));
            expect(rig.requests).toHaveLength(1);

            for (let part = 0; part < 30; part += 1) {
                rig[channel](id(3), { flags: KEY, part: [part, 30] });
                rig.wait(70);
            }

            rig.lossy(id(4));
            expect(rig.decoded()).toEqual([first % 256, id(3), id(4)]);
            expect(rig.requests).toHaveLength(1);
        }
    );

    test('a delta that arrives slowly is no answer', async () => {
        const rig = await startDecoding();

        rig.lossy(3);

        for (let part = 0; part < 9; part += 1) {
            rig.lossy(4, { part: [part, 9] });
            rig.wait(70);
        }

        expect(rig.requests.map(({ atMs }) => atMs)).toEqual([
            1000, 1250, 1500
        ]);
    });

    test('one that stands still for more than 250 ms is, at the usual limit, until it goes on', async () => {
        const rig = await startDecoding();

        rig.lossy(3);
        rig.reliable(4, { flags: KEY, part: [0, 3] });
        rig.wait(200);
        rig.reliable(4, { flags: KEY, part: [1, 3] });
        rig.wait(250);
        expect(rig.requests).toHaveLength(1);
        rig.env.advanceTime(1);
        rig.env.fireIntervals();
        rig.wait(260);
        rig.reliable(4, { flags: KEY, part: [2, 3] });
        rig.wait(1000);
        expect(rig.requests.map(({ atMs }) => atMs)).toEqual([
            1000, 1451, 1701
        ]);
    });

    test.each([
        ['', 1],
        [' across the wrap', LATEST_ID - 1]
    ])(
        'a keyframe older than the lost frame is no answer%s',
        async (_name, first) => {
            const rig = await startDecoding(first);
            const id = (offset: number): number => (first + offset) >>> 0;

            rig.reliable(id(1), { flags: KEY, part: [0, 9] });
            rig.lossy(id(2), { part: [0, 2] });

            for (let part = 1; part < 9; part += 1) {
                rig.wait(70);
                rig.reliable(id(1), { flags: KEY, part: [part, 9] });
            }

            expect(rig.requests.map(({ atMs }) => atMs)).toEqual([1080, 1330]);
        }
    );

    test.each([
        ['', 1],
        [' across the wrap', LATEST_ID]
    ])(
        'after an error of the decoder a keyframe newer than what it was given is one%s',
        async (_name, first) => {
            const rig = await startDecoding(first);

            rig.reliable((first + 4) >>> 0, { flags: KEY, part: [0, 2] });
            rig.env.decoders[0]?.emitError(new Error('decode failed'));
            rig.wait(250);
            expect(rig.requests).toEqual([]);
            rig.wait(10);
            expect(rig.requests).toEqual([
                { atMs: 1260, frameId: null, reason: 'decoder-error' }
            ]);
        }
    );
});

describe('webcodecs-dc: a decoder that lags', () => {
    /**
     * Send a delta every 100 ms while a number of frames wait for the decoder.
     * @param rig - The rig.
     * @param first - Id of the first delta.
     * @param waiting - How many wait each time.
     * @returns The id after the last one.
     */
    function sendWhile(
        rig: Rig,
        first: number,
        waiting: readonly number[]
    ): number {
        waiting.forEach((size, index) => {
            rig.env.decoders[0]?.setDecodeQueueSize(size);
            rig.lossy(first + index);
            rig.env.advanceTime(100);
        });

        return first + waiting.length;
    }

    test('is one for which three frames wait for a whole second', async () => {
        const rig = await startDecoding();
        const next = sendWhile(rig, 2, [3, 4, 9, 3, 3, 3, 5, 3, 3, 3]);

        expect(rig.decoded()).toHaveLength(11);
        expect(rig.requests).toEqual([]);
        rig.lossy(next);
        expect(rig.decoded()).toHaveLength(11);
        expect(rig.requests).toEqual([
            { atMs: 2000, frameId: next, reason: 'decoder-backlog' }
        ]);
    });

    test('is none when fewer wait in between, also when a keyframe finds that', async () => {
        const rig = await startDecoding();
        const next = sendWhile(rig, 2, [3, 3, 3, 3, 3, 3, 3, 3, 3]);

        rig.env.decoders[0]?.setDecodeQueueSize(2);
        rig.reliable(next, { flags: KEY });
        rig.env.advanceTime(100);
        sendWhile(rig, next + 1, [3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 2, 3, 3, 3]);
        expect(rig.requests).toEqual([]);
        expect(rig.decoded()).toHaveLength(25);
    });

    test('is one for which 32 wait at once, and 31 are a burst', async () => {
        const rig = await startDecoding();

        sendWhile(rig, 2, [31]);
        expect(rig.requests).toEqual([]);
        sendWhile(rig, 3, [32]);
        expect(rig.requests).toMatchObject([
            { frameId: 3, reason: 'decoder-backlog' }
        ]);
        expect(rig.decoded()).toEqual([1, 2]);
    });

    test('is emptied for the keyframe that ends the lag, and never for another one', async () => {
        const rig = await startDecoding();
        const [decoder] = rig.env.decoders;

        sendWhile(rig, 2, [32]);
        rig.reliable(3, { flags: KEY });
        expect(decoder?.resetCount()).toBe(1);
        expect(decoder?.configs).toHaveLength(2);
        expect(decoder?.configs[1]).toEqual(decoder?.configs[0]);
        rig.lossy(4);
        decoder?.setDecodeQueueSize(9);
        rig.reliable(5, { flags: KEY });
        rig.lossy(6);
        expect(decoder?.resetCount()).toBe(1);
        expect(rig.decoded()).toEqual([1, 3, 4, 5, 6]);
        expect(rig.requests).toHaveLength(1);
    });

    test('is not what a delta of another codec means: the keyframe after it goes behind what waits', async () => {
        const rig = await startDecoding();

        rig.lossy(2, { codec: DHWC_CODEC_ID.H264_ANNEXB });
        rig.env.decoders[0]?.setDecodeQueueSize(2);
        rig.reliable(3, { flags: KEY });
        expect(rig.env.decoders[0]?.resetCount()).toBe(0);
        expect(rig.decoded()).toEqual([1, 3]);
    });

    test('has nothing to empty once it has caught up', async () => {
        const rig = await startDecoding();
        const [decoder] = rig.env.decoders;

        sendWhile(rig, 2, [32]);
        decoder?.setDecodeQueueSize(0);
        rig.reliable(3, { flags: KEY });
        decoder?.setDecodeQueueSize(9);
        rig.reliable(4, { flags: KEY });
        expect(decoder?.resetCount()).toBe(0);
        expect(rig.decoded()).toEqual([1, 3, 4]);
    });

    test('that cannot be emptied is configured again for the next keyframe', async () => {
        const rig = await startDecoding();
        const [decoder] = rig.env.decoders;

        sendWhile(rig, 2, [32]);
        decoder?.setResetThrows(true);
        rig.reliable(3, { flags: KEY });
        rig.wait(260);
        expect(rig.requests[1]).toMatchObject({
            frameId: 3,
            reason: 'decoder-error'
        });
        rig.reliable(4, { flags: KEY });
        await flush();
        rig.lossy(5);
        expect(rig.decoded()).toEqual([1, 4, 5]);
    });

    test('counts what it gave up as dropped', async () => {
        const rig = await startDecoding();

        sendWhile(rig, 2, [32]);
        rig.reliable(3, { flags: KEY });

        const { metrics } = await rig.metrics();

        expect(metrics).toMatchObject({ framesDropped: 33 });
    });

    test('clears in-flight decode metadata when emptying the decoder so discarded timestamps do not pollute decode latency', async () => {
        const rig = await startDecoding();
        const [decoder] = rig.env.decoders;

        // Frame 1 was submitted at t=1000 with timestamp 0 and never emitted.
        rig.env.advanceTime(1000);
        sendWhile(rig, 2, [32]);
        rig.reliable(3, { flags: KEY });

        // A stale/late output carrying the discarded frame 1 timestamp must not match old inFlightDecode metadata.
        decoder?.emitOutput(createFakeVideoFrame(0, 1920, 1080));

        const { metrics } = await rig.metrics();

        expect(metrics).toMatchObject({
            decodeP50Ms: null,
            framesDecoded: 1
        });
    });
});

describe('webcodecs-dc: the reliable channel', () => {
    test('nothing is given up for its age where everything is delivered in order', async () => {
        const rig = await startDecoding();

        rig.reliable(2, { part: [0, 2] });
        rig.wait(5000);
        rig.reliable(2, { part: [1, 2] });
        rig.reliable(3);
        expect(rig.decoded()).toEqual([1, 2, 3]);
        expect(rig.requests).toEqual([]);
    });

    test('a frame that is begun there and not finished is given up once 32 more have come', async () => {
        const rig = await startDecoding();

        rig.reliable(2, { part: [0, 2] });

        for (let frameId = 3; frameId < 34; frameId += 1) {
            rig.reliable(frameId);
        }

        rig.wait(1000);
        expect(rig.requests).toEqual([]);
        rig.reliable(34);
        expect(rig.requests).toEqual([
            { atMs: 2000, frameId: 2, reason: 'incomplete-frame' }
        ]);
    });

    test.each([
        ['has no order', { ordered: false }],
        ['resends a few times only', { maxRetransmits: 2 }],
        ['resends for a while only', { maxPacketLifeTime: 100 }]
    ])(
        "a sender's own video channel that %s may lose a frame, so its frames age",
        async (_name, init) => {
            const rig = await startDecoding();
            const channel = createFakeDataChannel('video', 'open', init);

            rig.env.pcs[0]?.emitDataChannel(channel);
            channel.emitMessage(
                encodeDhwcChunk(
                    {
                        chunkCount: 2,
                        chunkIdx: 0,
                        codec: DHWC_CODEC_ID.VP9,
                        flags: 0,
                        frameId: 2,
                        hostDrawMs: 0
                    },
                    Uint8Array.of(2)
                )
            );
            rig.wait(90);
            expect(rig.requests).toHaveLength(1);
        }
    );
});

describe('webcodecs-dc: while the decoder is configured', () => {
    const AVCC = DHWC_CODEC_ID.H264_AVCC;
    const OLD_DESCRIPTION = [1, 0x64, 0, 0x2a];
    const NEW_DESCRIPTION = [1, 0x64, 0, 0x34];

    /**
     * Start a session whose first configuration waits for an answer.
     * @param description - Sent ahead of keyframe 1, for a codec that has one.
     * @returns The rig and what answers each question about support.
     */
    async function startConfiguring(description?: readonly number[]): Promise<{
        readonly answers: ((supported: boolean) => void)[];
        readonly rig: Rig;
    }> {
        const answers: ((supported: boolean) => void)[] = [];
        const rig = await startSession({
            isConfigSupported: async () =>
                new Promise((resolve) => {
                    answers.push((supported) => {
                        resolve({ supported });
                    });
                })
        });

        if (description === undefined) {
            rig.reliable(1, { flags: KEY });
        } else {
            rig.reliable(1, { codec: AVCC, flags: DESC, payload: description });
            rig.reliable(1, { codec: AVCC, flags: KEY });
        }

        return { answers, rig };
    }

    test('up to 31 frames wait behind the keyframe; the next one breaks the chain, and what waited is shown', async () => {
        const { answers, rig } = await startConfiguring();

        for (let frameId = 2; frameId <= 32; frameId += 1) {
            rig.lossy(frameId);
        }

        expect(rig.requests).toEqual([]);
        rig.lossy(33);
        expect(rig.requests).toEqual([
            { atMs: 1000, frameId: 33, reason: 'missing-keyframe' }
        ]);
        answers[0]?.(true);
        await flush();
        rig.lossy(34);
        expect(rig.decoded()).toHaveLength(32);
        rig.env.decoders[0]?.setDecodeQueueSize(9);
        rig.reliable(35, { flags: KEY });
        rig.lossy(36);
        expect(rig.decoded().slice(-3)).toEqual([32, 35, 36]);
        expect(rig.env.decoders[0]?.resetCount()).toBe(0);
    });

    test('three frames that have waited for a whole second break it, too', async () => {
        const { rig } = await startConfiguring();

        rig.lossy(2);
        rig.lossy(3);
        rig.lossy(4);
        rig.env.advanceTime(999);
        rig.lossy(5);
        expect(rig.requests).toEqual([]);
        rig.env.advanceTime(1);
        rig.lossy(6);
        expect(rig.requests).toEqual([
            { atMs: 2000, frameId: 6, reason: 'missing-keyframe' }
        ]);
    });

    test('the decoder has a second of its own to catch up with what waited', async () => {
        const { answers, rig } = await startConfiguring();

        for (const frameId of [2, 3, 4]) {
            rig.lossy(frameId);
        }

        rig.env.advanceTime(900);
        answers[0]?.(true);
        await flush();
        rig.env.decoders[0]?.setDecodeQueueSize(4);
        rig.lossy(5);
        rig.env.advanceTime(999);
        rig.lossy(6);
        expect(rig.requests).toEqual([]);
        rig.env.advanceTime(1);
        rig.lossy(7);
        expect(rig.requests).toEqual([
            { atMs: 2900, frameId: 7, reason: 'decoder-backlog' }
        ]);
    });

    test('a keyframe is never the frame that finds it full', async () => {
        const { answers, rig } = await startConfiguring();

        for (let frameId = 2; frameId <= 32; frameId += 1) {
            rig.lossy(frameId);
        }

        rig.reliable(33, { flags: KEY });
        rig.lossy(34);
        answers[0]?.(true);
        await flush();
        rig.lossy(35);
        expect(rig.decoded()).toEqual([33, 34, 35]);
        expect(rig.requests).toEqual([]);
    });

    test('a keyframe of another codec starts the configuration again', async () => {
        const { answers, rig } = await startConfiguring();

        rig.lossy(2, { codec: DHWC_CODEC_ID.HEVC_ANNEXB });
        expect(rig.requests).toHaveLength(1);
        rig.reliable(3, { codec: DHWC_CODEC_ID.HEVC_ANNEXB, flags: KEY });
        answers[0]?.(true);
        answers[1]?.(true);
        await flush();
        expect(
            rig.env.decoders[0]?.configs.map(({ codec }) => codec.slice(0, 4))
        ).toEqual(['hvc1']);
        expect(rig.decoded()).toEqual([3]);
    });

    test('a keyframe of the codec the decoder has ends the configuration for another one', async () => {
        const { answers, rig } = await startConfiguring();

        answers[0]?.(true);
        await flush();
        rig.reliable(2, { codec: DHWC_CODEC_ID.HEVC_ANNEXB, flags: KEY });
        rig.reliable(3, { flags: KEY });
        answers[1]?.(true);
        await flush();
        rig.lossy(4);
        rig.reliable(5, { codec: DHWC_CODEC_ID.HEVC_ANNEXB, flags: KEY });
        answers[2]?.(true);
        await flush();
        expect(
            rig.env.decoders[0]?.configs.map(({ codec }) => codec.slice(0, 4))
        ).toEqual(['vp09', 'hvc1']);
        expect(rig.decoded()).toEqual([1, 3, 4, 5]);
        expect(rig.requests).toEqual([]);
    });

    test('the description it is configured with, sent again, does not cost the keyframe', async () => {
        const { answers, rig } = await startConfiguring(OLD_DESCRIPTION);

        rig.reliable(2, {
            codec: AVCC,
            flags: DESC,
            payload: OLD_DESCRIPTION
        });
        rig.reliable(2, { codec: AVCC });
        answers[0]?.(true);
        await flush();
        expect(rig.decoded()).toEqual([1, 2]);
        expect(rig.requests).toEqual([]);
    });

    test('a new description ends the configuration for the old one, also when its keyframe is slow', async () => {
        const { answers, rig } = await startConfiguring(OLD_DESCRIPTION);

        rig.reliable(2, {
            codec: AVCC,
            flags: DESC,
            payload: NEW_DESCRIPTION
        });
        answers[0]?.(true);
        await flush();
        expect(rig.decoded()).toEqual([]);
        rig.reliable(2, { codec: AVCC, flags: KEY });
        answers[1]?.(true);
        await flush();
        rig.lossy(3, { codec: AVCC });
        expect(rig.decoded()).toEqual([2, 3]);
        expect(
            rig.env.decoders[0]?.configs.map(({ description }) => description)
        ).toEqual([Uint8Array.from(NEW_DESCRIPTION)]);
    });

    test('a decoder that refuses the keyframe is given none of what follows it', async () => {
        const { answers, rig } = await startConfiguring();

        rig.lossy(2);
        rig.env.decoders[0]?.setDecodeThrows(true);
        answers[0]?.(true);
        await flush();
        rig.env.decoders[0]?.setDecodeThrows(false);
        rig.lossy(3);
        expect(rig.decoded()).toEqual([1]);
        expect(rig.requests).toEqual([
            { atMs: 1000, frameId: 1, reason: 'decoder-error' }
        ]);
    });

    test('a keyframe that could not be configured is asked for again', async () => {
        const rig = await startSession({
            isConfigSupported: async () =>
                Promise.reject(new Error('codec process gone'))
        });

        rig.reliable(1, { flags: KEY });
        await flush();
        expect(rig.requests).toEqual([
            { atMs: 1000, frameId: 1, reason: 'missing-keyframe' }
        ]);
        expect(rig.health).toEqual([]);
    });
});

describe('webcodecs-dc: a keyframe is owed while the chain is broken', () => {
    test('a request held back by the limit is sent when the limit allows', async () => {
        const rig = await startDecoding();

        rig.lossy(2, { part: [0, 2] });
        rig.wait(80);
        rig.reliable(3, { flags: KEY });
        expect(rig.requests).toHaveLength(1);

        const [first] = rig.requests;

        rig.lossy(4, { part: [0, 2] });
        rig.wait(90);
        expect(rig.requests).toHaveLength(1);
        rig.wait(200);
        expect(rig.requests).toHaveLength(2);
        expect(rig.requests[1]).toMatchObject({
            frameId: 4,
            reason: 'reassembly-timeout'
        });
        expect(
            Number(rig.requests[1]?.atMs) - Number(first?.atMs)
        ).toBeGreaterThanOrEqual(250);
    });

    test('it is asked for again until it comes, never faster than the limit, and not after', async () => {
        const rig = await startDecoding();

        rig.lossy(2, { part: [0, 2] });
        rig.wait(80);
        rig.wait(1000);
        expect(rig.requests).toHaveLength(5);
        rig.reliable(3, { flags: KEY });
        rig.wait(2000);
        expect(rig.requests).toHaveLength(5);
    });

    test('the limit is 250 ms, whatever comes meanwhile', async () => {
        const rig = await startDecoding();

        rig.lossy(3);
        rig.env.advanceTime(249);
        rig.env.fireIntervals();
        rig.lossy(4);
        expect(rig.requests).toHaveLength(1);
        rig.env.advanceTime(1);
        rig.lossy(5);
        expect(rig.requests.map(({ atMs }) => atMs)).toEqual([1000, 1250]);
    });

    test('a delta that comes late does not change what a request after an error of the decoder names', async () => {
        const rig = await startDecoding();

        rig.lossy(4);
        rig.reliable(5, { flags: KEY });
        rig.env.decoders[0]?.emitError(new Error('decode failed'));
        rig.lossy(3);
        rig.wait(250);
        expect(rig.requests).toEqual([
            { atMs: 1000, frameId: 4, reason: 'missing-keyframe' },
            { atMs: 1250, frameId: null, reason: 'decoder-error' }
        ]);
        rig.lossy(6);
        rig.wait(250);
        expect(rig.requests.slice(2)).toEqual([
            { atMs: 1500, frameId: 6, reason: 'decoder-error' }
        ]);
    });

    test('nothing is owed before the first frame, nor for a new description', async () => {
        const rig = await startSession();
        const codec = DHWC_CODEC_ID.H264_AVCC;

        rig.wait(1000);
        rig.reliable(1, { codec, flags: DESC, payload: [1, 0x64, 0, 0x2a] });
        rig.reliable(1, { codec, flags: KEY });
        await flush();
        rig.reliable(2, { codec, flags: DESC, payload: [1, 0x64, 0, 0x34] });
        rig.wait(1000);
        rig.reliable(2, { codec, flags: KEY });
        await flush();
        expect(rig.decoded()).toEqual([1, 2]);
        expect(rig.requests).toEqual([]);
    });
});

describe('webcodecs-dc: a picture that stands still', () => {
    type Sender = 'answers' | 'answers no ping' | 'closed its clock channel';

    /**
     * Start a stream that shows a picture.
     * @param sender - What becomes of the pings.
     * @returns The rig, what shows a picture and what lets time pass.
     */
    async function startShowing(sender: Sender): Promise<{
        readonly pass: (ms: number, each?: () => void) => void;
        readonly rig: Rig;
        readonly show: () => void;
    }> {
        const rig = await startDecoding();
        const clock = rig.env.pcs[0]?.channels.find(
            ({ label }) => label === 'clock'
        );
        const answer = (): void => {
            clock?.emitMessage(
                encodeClockPacket({
                    clientT0Ms: 998,
                    hostNowMs: 5000,
                    kind: DHPP_KIND_PONG,
                    seq: 1
                })
            );
        };
        const show = (): void => {
            rig.env.decoders[0]?.emitOutput(createFakeVideoFrame(0));
        };

        for (const channel of rig.env.pcs[0]?.channels ?? []) {
            channel.emitOpen();
        }

        show();

        if (sender === 'closed its clock channel') {
            answer();
            clock?.close();
        }

        return {
            pass: (ms, each = (): void => undefined): void => {
                for (let passed = 0; passed < ms; passed += 10) {
                    if (sender === 'answers') {
                        answer();
                    }

                    each();
                    rig.wait(10);
                }
            },
            rig,
            show
        };
    }

    test.each([
        ['whose pings are answered', 'answers'],
        ['that never had an answer to a ping', 'answers no ping'],
        ['whose clock channel is closed', 'closed its clock channel']
    ] as const)(
        'because no keyframe comes is a stall after five seconds, until one does, on a link %s',
        async (_name, sender) => {
            const { pass, rig, show } = await startShowing(sender);
            let frameId = 2;

            pass(60_000);
            expect(rig.health).toEqual([]);
            pass(4990, () => {
                frameId += 1;
                rig.lossy(frameId);
            });
            expect(rig.health).toEqual([]);
            pass(10);
            expect(rig.health).toEqual(['stalled']);
            pass(5000);
            expect(rig.health).toEqual(['stalled']);
            rig.reliable(frameId + 1, { flags: KEY });
            show();
            pass(60_000);
            expect(rig.health).toEqual(['stalled', 'live']);
        }
    );

    test('because the decoder gives nothing back is a stall after five seconds, too', async () => {
        const { pass, rig, show } = await startShowing('answers');
        let frameId = 1;
        const next = (): void => {
            frameId += 1;
            rig.reliable(frameId);
        };

        pass(5010, next);
        expect(rig.health).toEqual(['stalled']);
        show();
        pass(10, next);
        expect(rig.health).toEqual(['stalled', 'live']);
    });
});

describe('webcodecs-dc: a decoder that cannot be configured', () => {
    /**
     * Start a session of which the test says how each configuration ends.
     * @returns The rig and what the next questions about support are answered.
     */
    async function startRefusing(): Promise<{
        readonly answers: { works: boolean };
        readonly rig: Rig;
    }> {
        const answers = { works: false };
        const rig = await startSession({
            isConfigSupported: async () =>
                answers.works
                    ? Promise.resolve({ supported: true })
                    : Promise.reject(new Error('codec process gone'))
        });

        return { answers, rig };
    }

    /**
     * Send one keyframe after the other, each to a decoder that has to be
     * configured for it.
     * @param rig - The rig.
     * @param frameIds - Their ids.
     */
    async function sendKeyframes(
        rig: Rig,
        frameIds: readonly number[]
    ): Promise<void> {
        for (const frameId of frameIds) {
            rig.reliable(frameId, {
                codec: DHWC_CODEC_ID.HEVC_ANNEXB,
                flags: KEY
            });
            await flush();
        }
    }

    test('three times in a row ends the stream, and nothing more is asked for', async () => {
        const { rig } = await startRefusing();

        await sendKeyframes(rig, [1, 2]);
        expect(rig.health).toEqual([]);

        const { length } = rig.requests;

        await sendKeyframes(rig, [3, 4]);
        rig.wait(1000);
        expect(rig.health).toEqual(['decoder-failed']);
        expect(rig.requests).toHaveLength(length);
    });

    test('is counted anew after a configuration that works', async () => {
        const { answers, rig } = await startRefusing();

        await sendKeyframes(rig, [1, 2]);
        answers.works = true;
        rig.reliable(3, { flags: KEY });
        await flush();
        answers.works = false;
        await sendKeyframes(rig, [4, 5]);
        expect(rig.health).toEqual([]);
        await sendKeyframes(rig, [6]);
        expect(rig.health).toEqual(['decoder-failed']);
    });

    test('is counted anew after a picture', async () => {
        const { answers, rig } = await startRefusing();

        answers.works = true;
        rig.reliable(1, { flags: KEY });
        await flush();
        answers.works = false;
        await sendKeyframes(rig, [2, 3]);
        rig.env.decoders[0]?.emitOutput(createFakeVideoFrame(0));
        await sendKeyframes(rig, [4, 5]);
        expect(rig.health).toEqual([]);
        await sendKeyframes(rig, [6]);
        expect(rig.health).toEqual(['decoder-failed']);
    });

    test('is not what a keyframe without its description means', async () => {
        const rig = await startSession();

        for (let frameId = 1; frameId < 9; frameId += 1) {
            rig.reliable(frameId, {
                codec: DHWC_CODEC_ID.H264_AVCC,
                flags: KEY
            });
            await flush();
        }

        expect(rig.health).toEqual([]);
    });
});

describe('webcodecs-dc: frame ids wrap', () => {
    test('decodes on across the wrap and still knows what is late', async () => {
        const rig = await startSession();

        rig.reliable(LATEST_ID - 1, { flags: KEY });
        await flush();
        rig.lossy(LATEST_ID);
        rig.lossy(0);
        rig.lossy(1);
        rig.lossy(LATEST_ID);
        expect(rig.decoded()).toEqual([254, 255, 0, 1]);
    });

    test('a frame given up on one side of the wrap breaks the chain on the other', async () => {
        const rig = await startSession();

        rig.reliable(LATEST_ID - 1, { flags: KEY });
        await flush();
        rig.lossy(LATEST_ID, { part: [0, 2] });
        rig.lossy(0);
        expect(rig.decoded()).toEqual([254]);
        rig.wait(90);
        rig.lossy(1);
        expect(rig.decoded()).toEqual([254]);
        rig.reliable(2, { flags: KEY });
        rig.lossy(3);
        expect(rig.decoded()).toEqual([254, 2, 3]);
    });
});

describe('webcodecs-dc: a codec that cannot be played', () => {
    test.each([
        ['a keyframe', KEY],
        ['a description', DESC],
        ['a delta', 0]
    ])(
        'ends the stream at the first frame when it is %s',
        async (_name, flags) => {
            const rig = await startSession();

            rig.reliable(1, { codec: 99, flags });
            rig.reliable(2, { codec: 99, flags });
            rig.wait(1000);
            expect(rig.health).toEqual(['unsupported']);
            expect(rig.requests).toEqual([]);
        }
    );

    test('takes nothing of what waited behind that frame', async () => {
        const rig = await startSession();

        rig.reliable(1, { codec: 99, flags: KEY, part: [0, 2] });
        rig.lossy(2);
        rig.lossy(3);
        rig.reliable(1, { codec: 99, flags: KEY, part: [1, 2] });
        expect(rig.health).toEqual(['unsupported']);
        expect(rig.requests).toEqual([]);
    });

    test('ends it when the device plays no form of a codec that is known', async () => {
        const rig = await startSession({
            isConfigSupported: async () => Promise.resolve({ supported: false })
        });

        rig.reliable(1, { flags: KEY });
        await flush();
        expect(rig.health).toEqual(['unsupported']);
    });
});
