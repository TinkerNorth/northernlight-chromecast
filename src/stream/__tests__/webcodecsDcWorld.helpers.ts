import { DHPP_KIND_PONG, encodeClockPacket } from '../../domain/dhpp';
import { DHWC_CODEC_ID, DHWC_FLAG, encodeDhwcChunk } from '../../domain/dhwc';
import { serialDistance } from '../../domain/serialNumber';
import {
    createFakeStage,
    createFakeStreamEnv,
    createFakeVideoFrame
} from '../../test/fakeStreamScope';
import type { StreamVideoDecoderLike, StreamVideoFrameLike } from '../types';
import { startWebCodecsDcSession } from '../webcodecsDcSession';
import { dcRequest, flush } from './webcodecsDcSession.helpers';

const CHUNK_BYTES = 16_000;
const MAX_CHUNKS = 255;
const REQUEST_TAKES_MS = 10;

export interface WorldOptions {
    /** How long the decoder takes for each frame. */
    readonly decodeMs: number;
    readonly deltaBytes: number;
    readonly fps: number;
    /**
     * Whether the sender keeps its duties: it encodes nothing while a frame
     * still waits to leave, and hears no request that its last keyframe answers.
     */
    readonly isDutiful: boolean;
    readonly keyBytes: number;
    /** What the link carries in a millisecond. */
    readonly linkBytesPerMs: number;
    /** Whether the channels take turns on the link, or share one queue. */
    readonly takesTurns: boolean;
}

export interface World {
    /** Let the decoder take frames and give none back from now on. */
    readonly hangDecoder: () => void;
    /** What the session said of its health so far. */
    readonly health: () => readonly string[];
    /** How many keyframes were encoded so far. */
    readonly keyframes: () => number;
    /** Lose the next delta. */
    readonly loseDelta: () => void;
    /** Let time pass, and tell how many frames waited in each millisecond. */
    readonly run: (ms: number) => Promise<readonly number[]>;
}

interface Message {
    readonly bytes: number;
    readonly frameId: number;
    readonly isKey: boolean;
    readonly part: readonly [number, number];
}

interface DecoderInit {
    readonly output: (frame: StreamVideoFrameLike) => void;
}

/**
 * A decoder that takes one frame after the other, each for as long.
 */
class SlowDecoder implements StreamVideoDecoderLike {
    private decodeMs: number;
    private freeAtMs = 0;
    private readonly init: DecoderInit;
    private needsKeyframe = true;
    private readonly nowMs: () => number;
    private readonly queue: {
        readonly sinceMs: number;
        readonly timestamp: number;
    }[] = [];

    public state = 'unconfigured';

    public constructor(
        init: DecoderInit,
        decodeMs: number,
        nowMs: () => number
    ) {
        this.decodeMs = decodeMs;
        this.init = init;
        this.nowMs = nowMs;
    }

    /**
     * Like a browser's, it leaves out the frame the codec works on.
     * @returns How many frames wait.
     */
    public get decodeQueueSize(): number {
        return Math.max(this.queue.length - 1, 0);
    }

    public close(): void {
        this.reset();
        this.state = 'closed';
    }

    public configure(): void {
        this.state = 'configured';
    }

    public decode(chunk: unknown): void {
        const isKey = Reflect.get(Object(chunk), 'type') === 'key';

        if (this.state !== 'configured' || (this.needsKeyframe && !isKey)) {
            throw new Error('a configuration and a keyframe come first');
        }

        this.needsKeyframe = false;
        this.queue.push({
            sinceMs: this.nowMs(),
            timestamp: Number(Reflect.get(Object(chunk), 'timestamp'))
        });
    }

    /**
     * Give nothing back from now on.
     */
    public hang(): void {
        this.decodeMs = Infinity;
    }

    public reset(): void {
        this.needsKeyframe = true;
        this.queue.length = 0;
        this.state = 'unconfigured';
    }

    /**
     * Hand out every picture that is done by now.
     */
    public work(): void {
        for (;;) {
            const [next] = this.queue;

            if (next === undefined) {
                return;
            }

            const doneAtMs =
                Math.max(this.freeAtMs, next.sinceMs) + this.decodeMs;

            if (doneAtMs > this.nowMs()) {
                return;
            }

            this.freeAtMs = doneAtMs;
            this.queue.shift();
            this.init.output(createFakeVideoFrame(next.timestamp));
        }
    }
}

/**
 * Create intervals that keep their time.
 * @param nowMs - The clock.
 * @returns The two functions of a browser, and one that fires what is due.
 */
function createTimers(nowMs: () => number): {
    readonly clearInterval: (id: number) => void;
    readonly fire: () => void;
    readonly setInterval: (handler: () => void, everyMs: number) => number;
} {
    const timers = new Map<
        number,
        { readonly everyMs: number; readonly handler: () => void; next: number }
    >();
    let lastId = 0;

    return {
        clearInterval: (id): void => {
            timers.delete(id);
        },
        fire: (): void => {
            for (const timer of timers.values()) {
                if (timer.next <= nowMs()) {
                    timer.next += timer.everyMs;
                    timer.handler();
                }
            }
        },
        setInterval: (handler, everyMs): number => {
            lastId += 1;
            timers.set(lastId, { everyMs, handler, next: nowMs() + everyMs });

            return lastId;
        }
    };
}

/**
 * Create a link that carries so much and no more.
 * @param options - What it is like.
 * @param nowMs - The clock.
 * @param deliver - Takes each message as it arrives.
 * @returns The link.
 */
function createLink(
    options: WorldOptions,
    nowMs: () => number,
    deliver: (message: Message) => void
): {
    readonly carry: () => void;
    readonly isEmpty: () => boolean;
    readonly send: (message: Message) => void;
} {
    const waiting: Message[] = [];
    let freeAtMs = 0;
    let wasKey = false;

    const takeNext = (): Message | undefined => {
        const other = waiting.findIndex(({ isKey }) => isKey !== wasKey);

        return waiting.splice(
            options.takesTurns ? Math.max(other, 0) : 0,
            1
        )[0];
    };

    return {
        carry: (): void => {
            while (freeAtMs <= nowMs()) {
                const next = takeNext();

                if (next === undefined) {
                    return;
                }

                wasKey = next.isKey;
                freeAtMs =
                    Math.max(freeAtMs, nowMs() - 1) +
                    next.bytes / options.linkBytesPerMs;
                deliver(next);
            }
        },
        isEmpty: () => waiting.length === 0,
        send: (message): void => {
            waiting.push(message);
        }
    };
}

/**
 * Start a session between a PC that shows a moving picture, a link that carries
 * so much and no more, and a decoder that takes its time. Everything happens in
 * steps of a millisecond.
 * @param options - What the sender, the link and the decoder are like.
 * @returns The world.
 */
export async function startWorld(options: WorldOptions): Promise<World> {
    const env = createFakeStreamEnv();
    const health: string[] = [];
    const nowMs = (): number => env.scope.performance.now();
    const requests: {
        readonly atMs: number;
        readonly frameId: number | null;
    }[] = [];
    const startMs = nowMs();
    const timers = createTimers(nowMs);
    let decoder: SlowDecoder | null = null;
    let frameId = 0;
    let isAsked = false;
    let isDeltaLost = false;
    let keyframes = 0;
    let lastKeyId = 0;
    let ticks = 0;
    let wantsKeyframe = true;

    /**
     * VideoDecoder constructor of this world.
     * @param init - Where its pictures go.
     * @returns The decoder.
     */
    function VideoDecoder(init: DecoderInit): StreamVideoDecoderLike {
        decoder = new SlowDecoder(init, options.decodeMs, nowMs);

        return decoder;
    }

    const link = createLink(options, nowMs, (message): void => {
        const label = message.isKey ? 'video' : 'video-u';

        if (isDeltaLost && !message.isKey) {
            isDeltaLost = false;

            return;
        }

        env.pcs[0]?.channels
            .find((channel) => channel.label === label)
            ?.emitMessage(
                encodeDhwcChunk(
                    {
                        chunkCount: message.part[1],
                        chunkIdx: message.part[0],
                        codec: DHWC_CODEC_ID.VP9,
                        flags: message.isKey ? DHWC_FLAG.KEY : 0,
                        frameId: message.frameId,
                        hostDrawMs: nowMs()
                    },
                    new Uint8Array(1)
                )
            );
    });

    await startWebCodecsDcSession(
        {
            ...env.scope,
            clearInterval: timers.clearInterval,
            setInterval: timers.setInterval,
            VideoDecoder: Object.assign(VideoDecoder, {
                isConfigSupported: async (): Promise<{
                    readonly supported: boolean;
                }> => {
                    isAsked = true;

                    return Promise.resolve({ supported: true });
                }
            })
        },
        createFakeStage().port,
        dcRequest({
            onHealth: (value): void => {
                health.push(value);
            },
            onKeyframeRequest: (request): void => {
                requests.push({
                    atMs: nowMs() + REQUEST_TAKES_MS,
                    frameId: request.frameId
                });
            },
            unorderedVideo: true
        })
    );

    const clock = env.pcs[0]?.channels.find(({ label }) => label === 'clock');

    clock?.emitOpen();

    const answerPings = (): void => {
        while (clock?.sent.shift() !== undefined) {
            clock.emitMessage(
                encodeClockPacket({
                    clientT0Ms: nowMs(),
                    hostNowMs: nowMs(),
                    kind: DHPP_KIND_PONG,
                    seq: 0
                })
            );
        }
    };

    const hear = (): void => {
        while ((requests[0]?.atMs ?? Infinity) <= nowMs()) {
            const lostId = requests.shift()?.frameId ?? null;

            wantsKeyframe ||=
                !options.isDutiful ||
                lostId === null ||
                serialDistance(lastKeyId, lostId) >= 0;
        }
    };

    const encode = (): void => {
        const isKey = wantsKeyframe;
        const bytes = isKey ? options.keyBytes : options.deltaBytes;
        const chunks = Math.min(Math.ceil(bytes / CHUNK_BYTES), MAX_CHUNKS);

        frameId += 1;

        if (isKey) {
            keyframes += 1;
            lastKeyId = frameId;
            wantsKeyframe = false;
        }

        for (let index = 0; index < chunks; index += 1) {
            link.send({
                bytes: bytes / chunks,
                frameId,
                isKey,
                part: [index, chunks]
            });
        }
    };

    return {
        hangDecoder: (): void => {
            decoder?.hang();
        },
        health: () => health,
        keyframes: () => keyframes,
        loseDelta: (): void => {
            isDeltaLost = true;
        },
        run: async (ms): Promise<readonly number[]> => {
            const waiting: number[] = [];

            for (let passed = 0; passed < ms; passed += 1) {
                answerPings();
                hear();

                if (nowMs() >= startMs + (ticks * 1000) / options.fps) {
                    ticks += 1;

                    if (!options.isDutiful || link.isEmpty()) {
                        encode();
                    }
                }

                link.carry();

                if (isAsked) {
                    isAsked = false;
                    await flush();
                }

                env.advanceTime(1);
                decoder?.work();
                timers.fire();
                waiting.push(decoder?.decodeQueueSize ?? 0);
            }

            return waiting;
        }
    };
}
