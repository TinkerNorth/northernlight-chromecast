import { describe, expect, test } from 'vitest';
import { DHPP_KIND_PONG, encodeClockPacket } from '../../domain/dhpp';
import type { StreamHealth } from '../../domain/protocol';
import {
    createFakeStage,
    createFakeStreamEnv,
    createFakeVideoFrame,
    type FakeDataChannel,
    type FakeStreamEnv
} from '../../test/fakeStreamScope';
import type { StreamStartRequest } from '../types';
import { startWebCodecsDcSession } from '../webcodecsDcSession';
import { startWebRtcMediaSession } from '../webrtcMediaSession';
import { dcRequest } from './webcodecsDcSession.helpers';

/**
 * Advance the fake clock one second at a time, running the session's timers
 * each second as the browser would.
 * @param env - Fake browser environment.
 * @param seconds - Seconds to let pass.
 * @param eachSecond - Runs before each second's timers fire.
 */
function passSeconds(
    env: FakeStreamEnv,
    seconds: number,
    eachSecond: () => void = (): void => undefined
): void {
    for (let second = 0; second < seconds; second += 1) {
        eachSecond();
        env.advanceTime(1_000);
        env.fireIntervals();
    }
}

/**
 * Deliver one answered clock ping on a DHPP clock channel.
 * @param channel - Clock DataChannel.
 */
function clockPong(channel: FakeDataChannel | undefined): void {
    channel?.emitMessage(
        encodeClockPacket({
            clientT0Ms: 998,
            hostNowMs: 5_000,
            kind: DHPP_KIND_PONG,
            seq: 1
        })
    );
}

/**
 * Build a webrtc-media start request that records health reports.
 * @param reports - Collects reported health changes.
 * @param frameKeepalive - Whether the sender promises frames.
 * @returns Stream start request.
 */
function mediaRequest(
    reports: StreamHealth[],
    frameKeepalive = false
): StreamStartRequest {
    return {
        audio: false,
        audioRender: 'auto',
        dcAudio: false,
        frameKeepalive,
        hintMs: null,
        mode: 'webrtc-media',
        onHealth: (health): void => {
            reports.push(health);
        },
        onIceCandidate: () => undefined,
        onKeyframeRequest: () => undefined,
        onRendering: () => undefined,
        present: 'immediate',
        render: 'video',
        sessionId: 's-media',
        unorderedVideo: false,
        videoSyncDelayMs: 0
    };
}

describe('webcodecs-dc session health', () => {
    test('a static screen is not a stall while pings are answered, five silent seconds are, and the next pong ends it', async () => {
        const env = createFakeStreamEnv();
        const reports: StreamHealth[] = [];

        await startWebCodecsDcSession(
            env.scope,
            createFakeStage().port,
            dcRequest({
                onHealth: (health): void => {
                    reports.push(health);
                }
            })
        );

        const clock = env.pcs[0]?.channels.find((ch) => ch.label === 'clock');

        clock?.emitOpen();
        passSeconds(env, 30, () => {
            clockPong(clock);
        });
        expect(reports).toEqual([]);

        passSeconds(env, 4);
        expect(reports).toEqual([]);

        passSeconds(env, 3);
        expect(reports).toEqual(['stalled']);

        clockPong(clock);
        passSeconds(env, 1);
        expect(reports).toEqual(['stalled', 'live']);
    });

    test('decoded frames keep a stream alive without pongs, and a closed clock channel is not evidence of a stall', async () => {
        const env = createFakeStreamEnv();
        const reports: StreamHealth[] = [];

        await startWebCodecsDcSession(
            env.scope,
            createFakeStage().port,
            dcRequest({
                onHealth: (health): void => {
                    reports.push(health);
                }
            })
        );

        const clock = env.pcs[0]?.channels.find((ch) => ch.label === 'clock');

        clock?.emitOpen();
        clockPong(clock);
        passSeconds(env, 20, () => {
            env.decoders[0]?.emitOutput(createFakeVideoFrame(0, 1920, 1080));
        });
        expect(reports).toEqual([]);

        clock?.setReadyState('closed');
        passSeconds(env, 60);
        expect(reports).toEqual([]);
    });

    test('an interrupted connection is a stall, a failed one ends it, and a stopped session detaches from the connection', async () => {
        const env = createFakeStreamEnv();
        const reports: StreamHealth[] = [];
        const started = await startWebCodecsDcSession(
            env.scope,
            createFakeStage().port,
            dcRequest({
                onHealth: (health): void => {
                    reports.push(health);
                }
            })
        );
        const pc = env.pcs[0];

        pc?.setConnectionState('disconnected');
        pc?.onconnectionstatechange?.();
        pc?.setConnectionState('connected');
        pc?.onconnectionstatechange?.();
        pc?.setConnectionState('failed');
        pc?.oniceconnectionstatechange?.();
        expect(reports).toEqual(['stalled', 'live', 'connection-failed']);

        started.session.stop();
        expect(pc?.onconnectionstatechange).toBeNull();
        expect(pc?.oniceconnectionstatechange).toBeNull();
    });

    test('a decoder that keeps failing is reported as decoder-failed exactly once', async () => {
        const env = createFakeStreamEnv();
        const reports: StreamHealth[] = [];

        await startWebCodecsDcSession(
            env.scope,
            createFakeStage().port,
            dcRequest({
                onHealth: (health): void => {
                    reports.push(health);
                }
            })
        );

        for (let attempt = 0; attempt < 5; attempt += 1) {
            env.decoders[env.decoders.length - 1]?.emitError(
                new Error('decode failed')
            );
        }

        expect(reports).toEqual([]);

        env.decoders[env.decoders.length - 1]?.emitError(
            new Error('decode failed')
        );
        expect(reports).toEqual(['decoder-failed']);
    });
});

describe('webrtc-media session health', () => {
    test('a quiet link stalls after five seconds once the sender has answered a ping, and playing frames or a pong end it', async () => {
        const env = createFakeStreamEnv();
        const stage = createFakeStage();
        const reports: StreamHealth[] = [];

        await startWebRtcMediaSession(
            env.scope,
            stage.port,
            mediaRequest(reports)
        );

        const meta = env.pcs[0]?.channels.find((ch) => ch.label === 'meta');
        const pong = (): void => {
            meta?.emitMessage(
                JSON.stringify({ senderNowMs: 5_000, t: 'pong', t0: 998 })
            );
        };

        meta?.emitOpen();
        passSeconds(env, 30);
        expect(reports).toEqual([]);

        pong();
        passSeconds(env, 4);
        expect(reports).toEqual([]);

        passSeconds(env, 2);
        expect(reports).toEqual(['stalled']);

        stage.setPlaybackQuality({
            droppedVideoFrames: 0,
            totalVideoFrames: 60
        });
        passSeconds(env, 1);
        expect(reports).toEqual(['stalled', 'live']);

        passSeconds(env, 6);
        pong();
        passSeconds(env, 1);
        expect(reports).toEqual(['stalled', 'live', 'stalled', 'live']);

        meta?.setReadyState('closed');
        passSeconds(env, 60);
        expect(reports).toHaveLength(4);
    });

    test('follows the ICE state on a browser without a connection state: interrupted is a stall, failed ends the stream', async () => {
        const env = createFakeStreamEnv();
        const reports: StreamHealth[] = [];
        const started = await startWebRtcMediaSession(
            env.scope,
            createFakeStage().port,
            mediaRequest(reports)
        );
        const pc = env.pcs[0];

        pc?.setConnectionState(undefined);
        pc?.setIceConnectionState('disconnected');
        pc?.oniceconnectionstatechange?.();
        pc?.setIceConnectionState('connected');
        pc?.oniceconnectionstatechange?.();
        pc?.setIceConnectionState('failed');
        pc?.onconnectionstatechange?.();
        expect(reports).toEqual(['stalled', 'live', 'connection-failed']);

        started.session.stop();
        expect(pc?.onconnectionstatechange).toBeNull();
    });
});

describe('a link that broke before the first picture', () => {
    test('webrtc-media: is reported again after the picture, in that order', async () => {
        const env = createFakeStreamEnv();
        const stage = createFakeStage();
        const events: string[] = [];

        await startWebRtcMediaSession(env.scope, stage.port, {
            ...mediaRequest([]),
            onHealth: (health): void => {
                events.push(health);
            },
            onRendering: (): void => {
                events.push('picture');
            }
        });
        env.pcs[0]?.setConnectionState('disconnected');
        env.pcs[0]?.onconnectionstatechange?.();
        stage.emitFirstPicture();
        expect(events).toEqual(['stalled', 'picture', 'stalled']);
    });

    test('webcodecs-dc: is reported again after the picture, in that order', async () => {
        const env = createFakeStreamEnv();
        const events: string[] = [];

        await startWebCodecsDcSession(
            env.scope,
            createFakeStage().port,
            dcRequest({
                onHealth: (health): void => {
                    events.push(health);
                },
                onRendering: (): void => {
                    events.push('picture');
                }
            })
        );
        env.pcs[0]?.setConnectionState('disconnected');
        env.pcs[0]?.onconnectionstatechange?.();
        env.decoders[0]?.emitOutput(createFakeVideoFrame(1));
        expect(events).toEqual(['stalled', 'picture', 'stalled']);
    });
});

describe('session health of a sender that promised frames', () => {
    test('webrtc-media: one frame a second without a meta channel is alive, five seconds without one are a stall, and the next frame ends it', async () => {
        const env = createFakeStreamEnv();
        const stage = createFakeStage();
        const reports: StreamHealth[] = [];
        let totalVideoFrames = 0;
        const frame = (): void => {
            totalVideoFrames += 1;
            stage.setPlaybackQuality({
                droppedVideoFrames: 0,
                totalVideoFrames
            });
        };

        await startWebRtcMediaSession(
            env.scope,
            stage.port,
            mediaRequest(reports, true)
        );
        passSeconds(env, 11);
        expect(reports).toEqual([]);

        frame();
        stage.emitFirstPicture();
        passSeconds(env, 30, frame);
        expect(reports).toEqual([]);

        passSeconds(env, 4);
        expect(reports).toEqual([]);

        passSeconds(env, 2);
        expect(reports).toEqual(['stalled']);

        passSeconds(env, 1, frame);
        expect(reports).toEqual(['stalled', 'live']);
    });

    test('webrtc-media: answered pings do not excuse missing frames', async () => {
        const env = createFakeStreamEnv();
        const stage = createFakeStage();
        const reports: StreamHealth[] = [];

        await startWebRtcMediaSession(
            env.scope,
            stage.port,
            mediaRequest(reports, true)
        );

        const meta = env.pcs[0]?.channels.find((ch) => ch.label === 'meta');

        stage.setPlaybackQuality({
            droppedVideoFrames: 0,
            totalVideoFrames: 1
        });
        stage.emitFirstPicture();
        meta?.emitOpen();
        passSeconds(env, 7, () => {
            meta?.emitMessage(
                JSON.stringify({ senderNowMs: 5_000, t: 'pong', t0: 998 })
            );
        });
        expect(reports).toEqual(['stalled']);
    });

    test('webrtc-media: a count that stays at zero counts nothing, and counts once it moves', async () => {
        const env = createFakeStreamEnv();
        const stage = createFakeStage();
        const reports: StreamHealth[] = [];

        stage.setPlaybackQuality({
            droppedVideoFrames: 0,
            totalVideoFrames: 0
        });
        await startWebRtcMediaSession(
            env.scope,
            stage.port,
            mediaRequest(reports, true)
        );
        stage.emitFirstPicture();
        passSeconds(env, 60);
        expect(reports).toEqual([]);

        stage.setPlaybackQuality({
            droppedVideoFrames: 0,
            totalVideoFrames: 9
        });
        passSeconds(env, 7);
        expect(reports).toEqual(['stalled']);
    });

    test('webrtc-media: a browser that counts no frames never calls the link lost, and a stopped session checks no more', async () => {
        const env = createFakeStreamEnv();
        const stage = createFakeStage();
        const reports: StreamHealth[] = [];
        const started = await startWebRtcMediaSession(
            env.scope,
            stage.port,
            mediaRequest(reports, true)
        );

        stage.emitFirstPicture();
        passSeconds(env, 60);
        expect(reports).toEqual([]);

        stage.setPlaybackQuality({
            droppedVideoFrames: 0,
            totalVideoFrames: 1
        });
        started.session.stop();
        passSeconds(env, 60);
        expect(reports).toEqual([]);
    });

    test.each([
        ['with answered pings', true],
        ['without a clock channel', false]
    ])(
        'webcodecs-dc: only a decoded frame counts as life, %s',
        async (_name, answered) => {
            const env = createFakeStreamEnv();
            const reports: StreamHealth[] = [];

            await startWebCodecsDcSession(
                env.scope,
                createFakeStage().port,
                dcRequest({
                    frameKeepalive: true,
                    onHealth: (health): void => {
                        reports.push(health);
                    }
                })
            );

            const clock = env.pcs[0]?.channels.find(
                (ch) => ch.label === 'clock'
            );
            const pong = (): void => {
                if (answered) {
                    clockPong(clock);
                }
            };
            const frame = (): void => {
                pong();
                env.decoders[0]?.emitOutput(
                    createFakeVideoFrame(0, 1920, 1080)
                );
            };

            if (answered) {
                clock?.emitOpen();
            }

            passSeconds(env, 11, pong);
            expect(reports).toEqual([]);

            passSeconds(env, 20, frame);
            expect(reports).toEqual([]);

            passSeconds(env, 7, pong);
            expect(reports).toEqual(['stalled']);

            passSeconds(env, 1, frame);
            expect(reports).toEqual(['stalled', 'live']);
        }
    );
});
