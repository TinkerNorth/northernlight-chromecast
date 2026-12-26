import { describe, expect, test } from 'vitest';
import { DHPP_KIND_PONG, encodeClockPacket } from '../../domain/dhpp';
import { DHWC_CODEC_ID, DHWC_FLAG, encodeDhwcChunk } from '../../domain/dhwc';
import {
    createFakeStage,
    createFakeStreamEnv,
    createFakeVideoFrame,
    createFakeWebGl2,
    createFakeWebGpu,
    type FakeStageBundle,
    type FakeStreamEnv,
    type FakeStreamEnvOptions
} from '../../test/fakeStreamScope';
import type { StreamStartRequest } from '../types';
import { startWebCodecsDcSession } from '../webcodecsDcSession';
import { dcRequest, flush } from './webcodecsDcSession.helpers';

interface Rig {
    readonly env: FakeStreamEnv;
    readonly events: string[];
    /** Send a frame that the decoder gives back at once. */
    readonly frame: () => void;
    readonly seconds: (count: number, eachSecond?: () => void) => void;
}

/**
 * Start a webcodecs-dc session that has taken a keyframe and records what it
 * reports.
 * @param stage - Stage to draw on.
 * @param overrides - Fields of the request to replace.
 * @param options - Browser environment options.
 * @returns The session's environment, its reports, and ways to feed it.
 */
async function startSession(
    stage: FakeStageBundle,
    overrides: Partial<StreamStartRequest> = {},
    options: FakeStreamEnvOptions = {}
): Promise<Rig> {
    const env = createFakeStreamEnv(options);
    const events: string[] = [];
    let frames = 0;

    await startWebCodecsDcSession(
        env.scope,
        stage.port,
        dcRequest({
            onHealth: (health): void => {
                events.push(health);
            },
            onRendering: (): void => {
                events.push('picture');
            },
            ...overrides
        })
    );
    env.pcs[0]?.channels.find((ch) => ch.label === 'clock')?.emitOpen();

    const send = (flags: number): void => {
        env.pcs[0]?.channels
            .find((ch) => ch.label === 'video')
            ?.emitMessage(
                encodeDhwcChunk(
                    {
                        chunkCount: 1,
                        chunkIdx: 0,
                        codec: DHWC_CODEC_ID.VP9,
                        flags,
                        frameId: frames,
                        hostDrawMs: frames
                    },
                    new Uint8Array(1)
                )
            );
    };

    send(DHWC_FLAG.KEY);
    await flush();

    return {
        env,
        events,
        frame: (): void => {
            frames += 1;
            send(0);
            env.decoders[env.decoders.length - 1]?.emitOutput(
                createFakeVideoFrame(frames, 1920, 1080)
            );
        },
        seconds: (count, eachSecond = (): void => undefined): void => {
            for (let second = 0; second < count; second += 1) {
                eachSecond();
                env.advanceTime(1000);
                env.fireIntervals();
            }
        }
    };
}

/**
 * Answer one clock ping, as a sender whose link is up does.
 * @param env - Fake browser environment.
 */
function pong(env: FakeStreamEnv): void {
    env.pcs[0]?.channels
        .find((ch) => ch.label === 'clock')
        ?.emitMessage(
            encodeClockPacket({
                clientT0Ms: 998,
                hostNowMs: 5000,
                kind: DHPP_KIND_PONG,
                seq: 1
            })
        );
}

/**
 * Create a stage whose 2D context draws until it is told to fail.
 * @returns The stage and the switch.
 */
function failingStage(): {
    readonly setFailing: (failing: boolean) => void;
    readonly stage: FakeStageBundle;
} {
    let isFailing = true;

    return {
        setFailing: (failing): void => {
            isFailing = failing;
        },
        stage: createFakeStage({
            canvasContext: () => ({
                drawImage: (): void => {
                    if (isFailing) {
                        throw new Error('context lost');
                    }
                }
            })
        })
    };
}

describe('webcodecs-dc is live when a picture is drawn', () => {
    test.each([false, true])(
        'a renderer that fails every frame never shows a picture (frames promised: %s)',
        async (frameKeepalive) => {
            const rig = await startSession(failingStage().stage, {
                frameKeepalive
            });

            rig.seconds(30, () => {
                pong(rig.env);
                rig.frame();
            });

            expect(rig.events).not.toContain('picture');
        }
    );

    test.each([false, true])(
        'a renderer that starts to fail is a stall, answered pings or not, and the next picture ends it (frames promised: %s)',
        async (frameKeepalive) => {
            const { setFailing, stage } = failingStage();
            const rig = await startSession(stage, { frameKeepalive });
            const frameAndPong = (): void => {
                pong(rig.env);
                rig.frame();
            };

            setFailing(false);
            rig.seconds(10, frameAndPong);
            expect(rig.events).toEqual(['picture']);

            setFailing(true);
            rig.seconds(4, frameAndPong);
            expect(rig.events).toEqual(['picture']);

            rig.seconds(3, frameAndPong);
            expect(rig.events).toEqual(['picture', 'stalled']);

            setFailing(false);
            rig.seconds(1, frameAndPong);
            expect(rig.events).toEqual(['picture', 'stalled', 'live']);
        }
    );

    test('a still picture that sends no frames is no stall while pings are answered', async () => {
        const rig = await startSession(createFakeStage());

        rig.frame();
        rig.seconds(60, () => {
            pong(rig.env);
        });

        expect(rig.events).toEqual(['picture']);
    });

    test('with a sync delay the first picture is reported when it is drawn, not when it is decoded', async () => {
        const stage = createFakeStage();
        const rig = await startSession(stage, { videoSyncDelayMs: 500 });

        rig.frame();
        rig.env.advanceTime(499);
        rig.env.fireRaf();
        expect(stage.drawnFrames).toEqual([]);
        expect(rig.events).toEqual([]);

        rig.env.advanceTime(1);
        rig.env.fireRaf();
        expect(stage.drawnFrames).toHaveLength(1);
        expect(rig.events).toEqual(['picture']);
    });

    test('with raf presentation the first picture is reported from the frame that draws it', async () => {
        const rig = await startSession(createFakeStage(), { present: 'raf' });

        rig.frame();
        expect(rig.events).toEqual([]);

        rig.env.fireRaf();
        expect(rig.events).toEqual(['picture']);
    });

    test('a frame without a size draws nothing and is no picture', async () => {
        const rig = await startSession(createFakeStage());

        rig.env.decoders[0]?.emitOutput(createFakeVideoFrame(0, 0, 0));
        expect(rig.events).toEqual([]);
    });

    test('a WebGL2 context that is lost draws nothing', async () => {
        const webGl = createFakeWebGl2();
        const rig = await startSession(
            createFakeStage({ canvasContext: () => webGl.gl }),
            { render: 'webgl2' }
        );

        webGl.setLost(true);
        rig.frame();
        expect(rig.events).toEqual([]);

        webGl.setLost(false);
        rig.frame();
        expect(rig.events).toEqual(['picture']);
    });

    test('a WebGPU device that is lost draws nothing', async () => {
        const gpu = createFakeWebGpu();
        const rig = await startSession(
            createFakeStage({ canvasContext: () => gpu.context }),
            { frameKeepalive: true, render: 'webgpu' },
            {
                gpu: {
                    getPreferredCanvasFormat: () => 'bgra8unorm',
                    requestAdapter: async () => Promise.resolve(gpu.adapter)
                }
            }
        );

        rig.frame();
        expect(rig.events).toEqual(['picture']);

        gpu.loseDevice();
        await flush();
        rig.seconds(7, rig.frame);
        expect(rig.events).toEqual(['picture', 'stalled']);
    });

    test('a generated track shows a picture once its video element has one and its frames are taken', async () => {
        const stage = createFakeStage();
        const rig = await startSession(stage, { render: 'mstg' });

        rig.frame();
        await flush();
        rig.env.fireRaf();
        expect(rig.events).toEqual([]);

        stage.emitFirstPicture();
        rig.env.fireRaf();
        rig.env.fireRaf();
        expect(rig.events).toEqual(['picture']);
    });

    test('a generated track that refuses every frame never shows a picture', async () => {
        const stage = createFakeStage();
        const rig = await startSession(
            stage,
            { render: 'mstg' },
            { mstgWriteThrows: true }
        );

        stage.emitFirstPicture();
        rig.frame();
        await flush();
        rig.env.fireRaf();
        expect(rig.events).toEqual([]);
    });

    test('a generated track whose video element stops advancing totalVideoFrames stalls even while frames are written, and resumes once it moves', async () => {
        const stage = createFakeStage();
        const rig = await startSession(stage, {
            frameKeepalive: true,
            render: 'mstg'
        });

        stage.setPlaybackQuality({
            droppedVideoFrames: 0,
            totalVideoFrames: 1
        });
        stage.emitFirstPicture();
        rig.frame();
        await flush();
        rig.env.fireRaf();
        expect(rig.events).toEqual(['picture']);

        // Writer keeps accepting frames and pongs keep arriving, but <video> is frozen at 1 frame.
        for (let second = 0; second < 6; second += 1) {
            pong(rig.env);
            rig.frame();
            await flush();
            rig.env.advanceTime(1000);
            rig.env.fireIntervals();
        }

        expect(rig.events).toEqual(['picture', 'stalled']);

        stage.setPlaybackQuality({
            droppedVideoFrames: 0,
            totalVideoFrames: 2
        });
        rig.env.advanceTime(1000);
        rig.env.fireIntervals();
        expect(rig.events).toEqual(['picture', 'stalled', 'live']);
    });

    test('a generated track whose video element reports zero totalVideoFrames falls back to frames written', async () => {
        const stage = createFakeStage();
        const rig = await startSession(stage, {
            frameKeepalive: true,
            render: 'mstg'
        });

        stage.setPlaybackQuality({
            droppedVideoFrames: 0,
            totalVideoFrames: 0
        });
        stage.emitFirstPicture();

        for (let second = 0; second < 8; second += 1) {
            rig.frame();
            await flush();
            rig.env.fireRaf();
            rig.env.advanceTime(1000);
            rig.env.fireIntervals();
        }

        expect(rig.events).toEqual(['picture']);
    });
});

describe('webcodecs-dc decoder recoveries', () => {
    /**
     * Let the decoder in use fail once.
     * @param rig - Running session.
     */
    function failDecoder(rig: Rig): void {
        rig.env.decoders[rig.env.decoders.length - 1]?.emitError(
            new Error('decode failed')
        );
    }

    test('one recoverable error an hour never ends the stream', async () => {
        const rig = await startSession(createFakeStage());

        for (let hour = 0; hour < 24; hour += 1) {
            failDecoder(rig);

            for (let minute = 0; minute < 60; minute += 1) {
                rig.frame();
                rig.env.advanceTime(60_000);
            }
        }

        expect(rig.events).toEqual(['picture']);
    });

    test('six errors in a row end it, also with frames decoded between them for less than ten seconds', async () => {
        const inARow = await startSession(createFakeStage());

        for (let error = 0; error < 6; error += 1) {
            failDecoder(inARow);
        }

        expect(inARow.events).toEqual(['decoder-failed']);

        const between = await startSession(createFakeStage());

        for (let error = 0; error < 6; error += 1) {
            expect(between.events).not.toContain('decoder-failed');
            failDecoder(between);
            between.frame();
            between.env.advanceTime(9999);
            between.frame();
        }

        expect(between.events.slice(-1)).toEqual(['decoder-failed']);
    });
});
