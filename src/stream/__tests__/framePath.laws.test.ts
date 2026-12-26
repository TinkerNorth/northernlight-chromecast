import { describe, expect, test } from 'vitest';
import { DHWA_CODEC_ID, DHWA_FLAG, encodeDhwaPacket } from '../../domain/dhwa';
import { DHWC_CODEC_ID, DHWC_FLAG, encodeDhwcChunk } from '../../domain/dhwc';
import {
    createFakeAudioData,
    createFakeStage,
    createFakeStreamEnv,
    createFakeVideoFrame,
    type FakeDataChannel,
    type FakeStreamEnv
} from '../../test/fakeStreamScope';
import type { StreamScope, StreamStartRequest } from '../types';
import { startWebCodecsDcSession } from '../webcodecsDcSession';
import { startWebRtcMediaSession } from '../webrtcMediaSession';
import { dcRequest, flush } from './webcodecsDcSession.helpers';

const FRAMES = 600;

interface Counters {
    health: number;
    ice: number;
    keyframe: number;
    rendering: number;
    timersArmed: number;
    timersCleared: number;
}

/**
 * Wrap a fake browser scope so every timer the session arms or clears is
 * counted, and build request callbacks that count every call back into the
 * receiver.
 * @param env - Fake browser environment.
 * @returns The counting scope, the counting callbacks and the counters.
 */
function instrument(env: FakeStreamEnv): {
    readonly callbacks: Pick<
        StreamStartRequest,
        'onHealth' | 'onIceCandidate' | 'onKeyframeRequest' | 'onRendering'
    >;
    readonly counters: Counters;
    readonly scope: StreamScope;
} {
    const counters: Counters = {
        health: 0,
        ice: 0,
        keyframe: 0,
        rendering: 0,
        timersArmed: 0,
        timersCleared: 0
    };

    return {
        callbacks: {
            onHealth: (): void => {
                counters.health += 1;
            },
            onIceCandidate: (): void => {
                counters.ice += 1;
            },
            onKeyframeRequest: (): void => {
                counters.keyframe += 1;
            },
            onRendering: (): void => {
                counters.rendering += 1;
            }
        },
        counters,
        scope: {
            ...env.scope,
            clearInterval: (id: number): void => {
                counters.timersCleared += 1;
                env.scope.clearInterval(id);
            },
            clearTimeout: (id: number): void => {
                counters.timersCleared += 1;
                env.scope.clearTimeout(id);
            },
            setInterval: (handler: () => void, timeout: number): number => {
                counters.timersArmed += 1;

                return env.scope.setInterval(handler, timeout);
            },
            setTimeout: (handler: () => void, timeout: number): number => {
                counters.timersArmed += 1;

                return env.scope.setTimeout(handler, timeout);
            }
        }
    };
}

/**
 * Encode a single-chunk DHWC video frame.
 * @param frameId - Frame id.
 * @param flags - DHWC flags.
 * @param payload - Frame payload.
 * @returns Encoded chunk.
 */
function videoChunk(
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
            hostDrawMs: 5_000 + frameId
        },
        payload
    );
}

/**
 * Encode one Opus packet of the audio channel.
 * @param frameId - Frame id.
 * @returns Encoded packet.
 */
function audioPacket(frameId: number): Uint8Array {
    return encodeDhwaPacket(
        {
            channels: 2,
            codec: DHWA_CODEC_ID.OPUS,
            flags: DHWA_FLAG.KEY,
            frameId,
            hostCaptureMs: 5_000 + frameId * 20,
            sampleRate: 48_000
        },
        new Uint8Array([0xfc, 0x01])
    );
}

/** Every way webcodecs-dc shows a frame and plays a packet. */
const DC_CASES = (['immediate', 'raf'] as const).flatMap((present) =>
    [0, 40].flatMap((videoSyncDelayMs) =>
        (['mstg', 'webaudio'] as const).flatMap((audioRender) =>
            [false, true].map((frameKeepalive) => ({
                audioRender,
                frameKeepalive,
                present,
                videoSyncDelayMs
            }))
        )
    )
);

describe('frame path laws', () => {
    test.each(DC_CASES)(
        'a webcodecs-dc frame or audio packet never calls back into the receiver after the first picture, and arms or clears no timer (present $present, sync delay $videoSyncDelayMs ms, audio $audioRender, frames promised: $frameKeepalive)',
        async (options) => {
            const env = createFakeStreamEnv();
            const stage = createFakeStage();
            const { callbacks, counters, scope } = instrument(env);

            await startWebCodecsDcSession(
                scope,
                stage.port,
                dcRequest({ ...callbacks, ...options, audio: true })
            );

            const channel = (label: string): FakeDataChannel | undefined =>
                env.pcs[0]?.channels.find((ch) => ch.label === label);
            const video = channel('video');
            const audio = channel('audio');
            const decoder = env.decoders[0];
            const audioDecoder = env.audioDecoders[0];

            video?.emitMessage(
                videoChunk(
                    0,
                    DHWC_FLAG.DESC,
                    new Uint8Array([0x01, 0x64, 0, 0x2a])
                )
            );
            video?.emitMessage(
                videoChunk(1, DHWC_FLAG.KEY, new Uint8Array([1]))
            );
            audio?.emitMessage(audioPacket(1));
            await flush();
            decoder?.emitOutput(createFakeVideoFrame(0, 1920, 1080));
            audioDecoder?.emitOutput(createFakeAudioData(0));
            env.advanceTime(options.videoSyncDelayMs);
            env.fireRaf();

            expect(decoder?.configs).toHaveLength(1);
            expect(audioDecoder?.configs).toHaveLength(1);
            expect(counters.rendering).toBe(1);

            const before = { ...counters };
            const drawnBefore = stage.drawnFrames.length;

            for (let frame = 2; frame < FRAMES + 2; frame += 1) {
                env.advanceTime(16);
                video?.emitMessage(
                    videoChunk(frame, 0, new Uint8Array([frame]))
                );
                audio?.emitMessage(audioPacket(frame));
                decoder?.emitOutput(
                    createFakeVideoFrame(frame * 16_667, 1920, 1080)
                );
                audioDecoder?.emitOutput(createFakeAudioData(frame * 20_000));
                env.fireRaf();
            }

            expect(decoder?.decodedChunks.length).toBeGreaterThanOrEqual(
                FRAMES
            );
            expect(audioDecoder?.decodedChunks.length).toBeGreaterThanOrEqual(
                FRAMES
            );
            expect(stage.drawnFrames.length - drawnBefore).toBeGreaterThan(
                FRAMES - 32
            );
            expect(counters).toEqual(before);
        }
    );

    test.each([false, true])(
        'a webrtc-media frame never calls back into the receiver after the first one, and arms or clears no timer (frames promised: %s)',
        async (frameKeepalive) => {
            const env = createFakeStreamEnv();
            const stage = createFakeStage();
            const { callbacks, counters, scope } = instrument(env);

            await startWebRtcMediaSession(scope, stage.port, {
                ...dcRequest({ ...callbacks, frameKeepalive }),
                mode: 'webrtc-media',
                render: 'video'
            });

            const meta = env.pcs[0]?.channels.find((ch) => ch.label === 'meta');

            meta?.emitOpen();
            stage.emitRvfc(1_000, { presentationTime: 1_000, rtpTimestamp: 1 });
            expect(counters.rendering).toBe(1);

            const before = { ...counters };

            for (let frame = 2; frame < FRAMES + 2; frame += 1) {
                const now = 1_000 + frame * 16;

                env.advanceTime(16);
                meta?.emitMessage(
                    JSON.stringify({ drawMs: now, rtpTs: frame, t: 'frame' })
                );
                stage.emitRvfc(now, {
                    expectedDisplayTime: now + 8,
                    presentationTime: now,
                    receiveTime: now - 4,
                    rtpTimestamp: frame
                });
                env.fireRaf();
            }

            expect(counters).toEqual(before);
        }
    );
});
