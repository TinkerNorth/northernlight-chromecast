import { describe, expect, test } from 'vitest';
import { DHWA_CODEC_ID, DHWA_FLAG, encodeDhwaPacket } from '../../domain/dhwa';
import { DHWC_CODEC_ID, DHWC_FLAG, encodeDhwcChunk } from '../../domain/dhwc';
import { chooseScreenWords } from '../../domain/words';
import { createStreamEngine } from '../../stream/streamEngine';
import {
    createFakeCastRuntime,
    createFakeOverlayRenderer,
    createFakeRenderer,
    createFakeTimers
} from '../../test/fakes';
import {
    createFakeAudioData,
    createFakeStage,
    createFakeStreamEnv,
    createFakeVideoFrame
} from '../../test/fakeStreamScope';
import { createReceiver } from '../receiver';
import { createStreamHud } from '../streamHud';
import { flush, REPORT } from './receiver.helpers';

const HOT_PATH_FRAMES = 600;

/**
 * Encode one single-chunk H.264 AVCC DHWC message.
 * @param frameId - Monotonic frame id.
 * @param flags - DHWC frame flags.
 * @param payload - Payload bytes.
 * @returns Encoded DHWC bytes.
 */
function encodeVideo(
    frameId: number,
    flags: number,
    payload: Uint8Array
): Uint8Array {
    return encodeDhwcChunk(
        {
            chunkCount: 1,
            chunkIdx: 0,
            codec: DHWC_CODEC_ID.H264_AVCC,
            flags,
            frameId,
            hostDrawMs: 10_000 + frameId * 16
        },
        payload
    );
}

/**
 * Encode one stereo Opus DHWA packet.
 * @param frameId - Monotonic audio frame id.
 * @returns Encoded DHWA bytes.
 */
function encodeAudio(frameId: number): Uint8Array {
    return encodeDhwaPacket(
        {
            channels: 2,
            codec: DHWA_CODEC_ID.OPUS,
            flags: DHWA_FLAG.KEY,
            frameId,
            hostCaptureMs: 10_000 + frameId * 20,
            sampleRate: 48_000
        },
        new Uint8Array([0xfc, 0x01])
    );
}

describe('createReceiver end-to-end hot-path law', () => {
    test('sustains 600 live frames plus packet-loss STREAM_KEYFRAME with zero STATUS broadcasts, zero DOM writes and zero receiver timers', async () => {
        const env = createFakeStreamEnv();
        const stage = createFakeStage();
        const cast = createFakeCastRuntime();
        const screen = createFakeRenderer();
        const overlay = createFakeOverlayRenderer();
        const timers = createFakeTimers();
        const streamEngine = createStreamEngine(env.scope, stage.port);
        const receiver = createReceiver({
            castRuntime: cast.port,
            display: { height: 1080, width: 1920 },
            hud: createStreamHud({
                now: (): number => env.scope.performance.now(),
                overlay: overlay.overlay,
                streamEngine,
                timers: timers.port
            }),
            renderer: screen.renderer,
            runProbe: async () => Promise.resolve(REPORT),
            streamEngine,
            timers: timers.port,
            version: '0.1.0',
            words: chooseScreenWords(['en'])
        });

        receiver.start();
        cast.emitReady(1);
        cast.deliver({
            data: {
                audio: true,
                audioRender: 'webaudio',
                mode: 'webcodecs-dc',
                present: 'immediate',
                render: '2d',
                requestId: 'start-hot',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        await flush();

        const video = env.pcs[0]?.channels.find((ch) => ch.label === 'video');
        const audio = env.pcs[0]?.channels.find((ch) => ch.label === 'audio');
        const decoder = env.decoders[0];
        const audioDecoder = env.audioDecoders[0];

        video?.emitMessage(
            encodeVideo(
                0,
                DHWC_FLAG.DESC,
                new Uint8Array([0x01, 0x64, 0, 0x2a])
            )
        );
        video?.emitMessage(encodeVideo(1, DHWC_FLAG.KEY, new Uint8Array([1])));
        audio?.emitMessage(encodeAudio(1));
        await flush();
        decoder?.emitOutput(createFakeVideoFrame(0, 1920, 1080));
        audioDecoder?.emitOutput(createFakeAudioData(0));
        env.fireRaf();

        expect(screen.hiddenStates.slice(-1)).toEqual([true]);
        expect(overlay.rendered).toEqual([]);
        expect(timers.pending()).toBe(0);

        const broadcastsBefore = cast.broadcasts.length;
        const appStatesBefore = cast.applicationStates.length;
        const statusesBefore = screen.statuses.length;
        const hiddenBefore = screen.hiddenStates.length;
        const drawnBefore = stage.drawnFrames.length;
        let frameId = 2;

        for (let idx = 0; idx < HOT_PATH_FRAMES; idx += 1) {
            env.advanceTime(16);

            // Inject a real mid-stream frame gap at frame 300 to trigger STREAM_KEYFRAME, then recover with a keyframe.
            if (idx === 300) {
                frameId += 1;
                video?.emitMessage(
                    encodeVideo(frameId, 0, new Uint8Array([frameId & 0xff]))
                );
                frameId += 1;
                video?.emitMessage(
                    encodeVideo(
                        frameId,
                        DHWC_FLAG.KEY,
                        new Uint8Array([frameId & 0xff])
                    )
                );
            } else {
                video?.emitMessage(
                    encodeVideo(frameId, 0, new Uint8Array([frameId & 0xff]))
                );
            }

            audio?.emitMessage(encodeAudio(idx + 2));
            decoder?.emitOutput(
                createFakeVideoFrame(frameId * 16_667, 1920, 1080)
            );
            audioDecoder?.emitOutput(createFakeAudioData((idx + 2) * 20_000));
            env.fireRaf();
            frameId += 1;
        }

        const keyframeMessages = cast.sent.filter(
            (entry) => entry.message.type === 'STREAM_KEYFRAME'
        );

        expect(keyframeMessages).toHaveLength(1);
        expect(keyframeMessages[0]).toEqual({
            message: {
                frameId: 303,
                reason: 'missing-keyframe',
                sessionId: 's-1',
                type: 'STREAM_KEYFRAME'
            },
            namespace: 'urn:x-cast:com.tinkernorth.dish',
            senderId: 's1'
        });
        expect(stage.drawnFrames.length - drawnBefore).toBe(HOT_PATH_FRAMES);
        expect(cast.broadcasts).toHaveLength(broadcastsBefore);
        expect(cast.applicationStates).toHaveLength(appStatesBefore);
        expect(screen.statuses).toHaveLength(statusesBefore);
        expect(screen.hiddenStates).toHaveLength(hiddenBefore);
        expect(overlay.rendered).toEqual([]);
        expect(timers.pending()).toBe(0);

        receiver.shutdown();
    });
});
