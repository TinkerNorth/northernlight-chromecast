import { describe, expect, test } from 'vitest';
import { DISH_NAMESPACE } from '../../domain/protocol';
import { createDeferredProbe, flush, REPORT, setup } from './receiver.helpers';

describe('createReceiver streaming', () => {
    test('coordinates STREAM_START, ICE trickle, ANSWER, rendering visibility, STATS and STREAM_STOP', async () => {
        const { cast, screen, stream } = setup({
            streamOptions: {
                onGetMetrics: async () =>
                    Promise.resolve(
                        Object.freeze({
                            metrics: {
                                audioArrivalE2eP50Ms: null,
                                audioChannels: null,
                                audioCodec: null,
                                audioConcealedSamples: null,
                                audioDecodeP50Ms: null,
                                audioError: null,
                                audioFramesDecoded: 0,
                                audioFramesDropped: 0,
                                audioJbDelayMs: null,
                                audioJbMinDelayMs: null,
                                audioOutputLatencyMs: null,
                                audioPacketsLost: null,
                                audioPacketsReceived: null,
                                audioPlayoutDelayMs: null,
                                audioRender: null,
                                channelsRefused: 0,
                                codec: 'video/H264',
                                decodeMs: 1.5,
                                e2eMinMs: 10.1,
                                e2eP50Ms: 12.3,
                                e2eP95Ms: 15.2,
                                fps: 60,
                                frameHeight: 1080,
                                framesDecoded: 120,
                                framesDropped: 0,
                                framesReceived: 120,
                                frameWidth: 1920,
                                jbDelayMs: 4.2,
                                playbackDropped: 0,
                                playbackTotal: 120,
                                presE2eP50Ms: 8.4,
                                processingDelayMs: 2.1,
                                rafFps: 60,
                                rttMs: 0.8,
                                rvfcFps: 60,
                                rxInternalMs: 6.1
                            },
                            mode: 'webrtc-media',
                            sessionId: 's-1',
                            state: 'connected'
                        })
                    )
            }
        });

        cast.emitReady(1);
        cast.deliver({
            data: {
                audio: true,
                audioRender: 'webaudio',
                hintMs: 0,
                mode: 'webrtc-media',
                requestId: 'start-1',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        await flush();

        expect(stream.starts).toHaveLength(1);
        expect(stream.starts[0]?.audioRender).toBe('webaudio');
        expect(cast.sent[0]?.message).toEqual({
            requestId: 'start-1',
            sdp: 'v=0\r\n;offer-s-1',
            sessionId: 's-1',
            type: 'STREAM_OFFER'
        });

        stream.starts[0]?.onIceCandidate({
            candidate: 'candidate:1 1 UDP 1 192.0.2.1 5000 typ host',
            sdpMid: '0',
            sdpMLineIndex: 0,
            sessionId: 's-1',
            type: 'STREAM_ICE'
        });
        stream.starts[0]?.onIceCandidate({
            candidate: null,
            sessionId: 's-1',
            type: 'STREAM_ICE'
        });
        stream.starts[0]?.onRendering();

        expect(screen.hiddenStates).toEqual([false, true]);
        expect(cast.sent[1]?.message).toEqual({
            candidate: 'candidate:1 1 UDP 1 192.0.2.1 5000 typ host',
            sdpMid: '0',
            sdpMLineIndex: 0,
            sessionId: 's-1',
            type: 'STREAM_ICE'
        });
        expect(cast.sent[2]?.message).toEqual({
            candidate: null,
            sessionId: 's-1',
            type: 'STREAM_ICE'
        });

        cast.deliver({
            data: { requestId: 'p1', type: 'PING' },
            senderId: 's1'
        });
        expect(cast.sent[3]?.message).toEqual({
            display: { height: 1080, width: 1920 },
            phase: 'streaming',
            protocol: 1,
            requestId: 'p1',
            stream: {
                captureStrategy: null,
                mode: 'webrtc-media',
                overlayMode: 'off',
                sessionId: 's-1',
                stage: 'live'
            },
            streamFailure: null,
            type: 'STATUS',
            version: '0.1.0'
        });

        cast.deliver({
            data: {
                requestId: 'ans-1',
                sdp: 'v=0\r\n;answer',
                sessionId: 's-1',
                type: 'STREAM_ANSWER'
            },
            senderId: 's1'
        });
        cast.deliver({
            data: {
                candidate: 'candidate:2 1 UDP 1 192.0.2.2 5001 typ host',
                requestId: 'ice-1',
                sdpMid: '0',
                sdpMLineIndex: 0,
                sessionId: 's-1',
                type: 'STREAM_ICE'
            },
            senderId: 's1'
        });
        cast.deliver({
            data: {
                candidate: null,
                sessionId: 's-1',
                type: 'STREAM_ICE'
            },
            senderId: 's1'
        });
        cast.deliver({
            data: { requestId: 'stats-1', type: 'STREAM_STATS' },
            senderId: 's1'
        });
        await flush();

        expect(stream.answers).toEqual([
            { sdp: 'v=0\r\n;answer', sessionId: 's-1' }
        ]);
        expect(stream.ice).toHaveLength(2);
        expect(cast.sent[4]?.message).toEqual({
            requestId: 'ans-1',
            sessionId: 's-1',
            type: 'STREAM_ACK'
        });
        expect(cast.sent[5]?.message).toEqual({
            requestId: 'ice-1',
            sessionId: 's-1',
            type: 'STREAM_ACK'
        });
        expect(cast.sent[6]?.message.type).toBe('STREAM_METRICS');
        expect(Object.isFrozen(cast.sent[6]?.message)).toBe(true);

        cast.deliver({
            data: { requestId: 'stop-1', type: 'STREAM_STOP' },
            senderId: 's1'
        });
        expect(stream.stopCalls()).toBe(1);
        expect(cast.stopCalls()).toBe(1);
        expect(cast.sent[7]?.message).toEqual({
            display: { height: 1080, width: 1920 },
            phase: 'ready',
            protocol: 1,
            requestId: 'stop-1',
            stream: null,
            streamFailure: null,
            type: 'STATUS',
            version: '0.1.0'
        });
    });

    test('enforces bound sender ownership, supports same-sender restart and tears down on bound sender disconnect', async () => {
        const { cast, screen, stream } = setup();

        cast.deliver({
            data: {
                mode: 'webcodecs-dc',
                render: '2d',
                requestId: 'start-a',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        await flush();

        cast.emitReady(2);
        expect(screen.statuses.slice(-1)).toEqual(['Starting…']);

        cast.deliver({
            data: {
                mode: 'webrtc-media',
                requestId: 'hijack-start',
                type: 'STREAM_START'
            },
            senderId: 's2'
        });
        cast.deliver({
            data: {
                requestId: 'hijack-ans',
                sdp: 'v=0',
                sessionId: 's-1',
                type: 'STREAM_ANSWER'
            },
            senderId: 's2'
        });
        cast.deliver({
            data: {
                candidate: null,
                requestId: 'hijack-ice',
                sessionId: 's-1',
                type: 'STREAM_ICE'
            },
            senderId: 's2'
        });
        cast.deliver({
            data: { requestId: 'hijack-stop', type: 'STREAM_STOP' },
            senderId: 's2'
        });
        await flush();

        expect(cast.sent.slice(1).map((entry) => entry.message)).toEqual([
            {
                code: 'not-owner',
                message: 'stream is owned by another sender',
                requestId: 'hijack-start',
                type: 'ERROR'
            },
            {
                code: 'not-owner',
                message: 'stream is owned by another sender',
                requestId: 'hijack-ans',
                type: 'ERROR'
            },
            {
                code: 'not-owner',
                message: 'stream is owned by another sender',
                requestId: 'hijack-ice',
                type: 'ERROR'
            },
            {
                code: 'not-owner',
                message: 'stream is owned by another sender',
                requestId: 'hijack-stop',
                type: 'ERROR'
            }
        ]);

        cast.deliver({
            data: {
                mode: 'webcodecs-dc',
                render: 'webgl2',
                requestId: 'restart-s1',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        await flush();

        expect(cast.sent.slice(-1)[0]?.message).toEqual({
            requestId: 'restart-s1',
            sdp: 'v=0\r\n;offer-s-2',
            sessionId: 's-2',
            type: 'STREAM_OFFER'
        });

        const deferredProbe = createDeferredProbe();
        const midProbeStop = setup({ runProbe: deferredProbe.runner });

        midProbeStop.cast.emitReady(1);
        midProbeStop.cast.deliver({
            data: {
                mode: 'webrtc-media',
                requestId: 'mp-start',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        await flush();
        midProbeStop.cast.deliver({
            data: { requestId: 'mp-probe', type: 'PROBE' },
            senderId: 's1'
        });
        await flush();
        midProbeStop.cast.deliver({
            data: { requestId: 'mp-stop', type: 'STREAM_STOP' },
            senderId: 's1'
        });
        expect(midProbeStop.cast.stopCalls()).toBe(1);

        const sentAtStop = midProbeStop.cast.sent.length;

        deferredProbe.resolve(REPORT);
        await flush();
        expect(midProbeStop.cast.sent).toHaveLength(sentAtStop);

        cast.deliver({
            data: { requestId: 'pr1', type: 'PROBE' },
            senderId: 's1'
        });
        await flush();
        expect(screen.statuses.slice(-1)).toEqual(['Starting…']);

        cast.emitSenderDisconnected({
            reason: 'other',
            remainingSenders: 1,
            senderId: 's2'
        });
        expect(stream.stopCalls()).toBe(0);

        cast.emitSenderDisconnected({
            reason: 'other',
            remainingSenders: 1,
            senderId: 's1'
        });
        expect(stream.stopCalls()).toBe(1);
        expect(screen.statuses.slice(-1)).toEqual(['Connection lost']);

        cast.deliver({
            data: {
                mode: 'webrtc-media',
                requestId: 's2-after-disconnect',
                type: 'STREAM_START'
            },
            senderId: 's2'
        });
        await flush();
        expect(cast.sent.slice(-1)[0]?.message).toEqual({
            requestId: 's2-after-disconnect',
            sdp: 'v=0\r\n;offer-s-4',
            sessionId: 's-4',
            type: 'STREAM_OFFER'
        });

        cast.emitSenderDisconnected({
            reason: 'other',
            remainingSenders: 0,
            senderId: null
        });
        expect(stream.stopCalls()).toBe(2);
    });

    test('handles inactive sessions, stream engine failures, throwing stop and pre-ready STREAM_STOP', async () => {
        const { cast, screen } = setup({
            streamOptions: {
                onAddIce: async () => Promise.reject(new Error('bad ice')),
                onApplyAnswer: async () =>
                    Promise.reject(new Error('bad answer')),
                onGetMetrics: async () =>
                    Promise.reject(new Error('stats crash')),
                onStop: () => {
                    throw new Error('stop crash');
                }
            }
        });

        cast.deliver({
            data: { requestId: 'stop-idle', type: 'STREAM_STOP' },
            senderId: 's1'
        });
        expect(cast.sent[0]?.message).toEqual({
            display: { height: 1080, width: 1920 },
            phase: 'starting',
            protocol: 1,
            requestId: 'stop-idle',
            stream: null,
            streamFailure: null,
            type: 'STATUS',
            version: '0.1.0'
        });

        cast.deliver({
            data: {
                requestId: 'ans-none',
                sdp: 'v=0',
                sessionId: 's-99',
                type: 'STREAM_ANSWER'
            },
            senderId: 's1'
        });
        cast.deliver({
            data: {
                candidate: null,
                requestId: 'ice-none',
                sessionId: 's-99',
                type: 'STREAM_ICE'
            },
            senderId: 's1'
        });
        cast.deliver({
            data: { requestId: 'stats-err', type: 'STREAM_STATS' },
            senderId: 's1'
        });
        await flush();

        expect(cast.sent.slice(1).map((entry) => entry.message)).toEqual([
            {
                code: 'inactive-session',
                message: 'unknown or inactive stream session',
                requestId: 'ans-none',
                type: 'ERROR'
            },
            {
                code: 'inactive-session',
                message: 'unknown or inactive stream session',
                requestId: 'ice-none',
                type: 'ERROR'
            },
            {
                code: 'engine-error',
                message: 'stats crash',
                requestId: 'stats-err',
                type: 'ERROR'
            }
        ]);

        cast.deliver({
            data: {
                mode: 'webrtc-media',
                requestId: 'start-ok',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        await flush();

        cast.deliver({
            data: {
                requestId: 'ans-fail',
                sdp: 'v=0',
                sessionId: 's-1',
                type: 'STREAM_ANSWER'
            },
            senderId: 's1'
        });
        cast.deliver({
            data: {
                candidate: null,
                requestId: 'ice-fail',
                sessionId: 's-1',
                type: 'STREAM_ICE'
            },
            senderId: 's1'
        });
        await flush();

        expect(cast.sent.slice(-2).map((entry) => entry.message)).toEqual([
            {
                code: 'engine-error',
                message: 'bad answer',
                requestId: 'ans-fail',
                type: 'ERROR'
            },
            {
                code: 'engine-error',
                message: 'bad ice',
                requestId: 'ice-fail',
                type: 'ERROR'
            }
        ]);

        const failingStart = setup({
            streamOptions: {
                onStart: async () => Promise.reject(new Error('no decoder'))
            }
        });

        failingStart.cast.emitReady(1);
        failingStart.cast.deliver({
            data: {
                mode: 'webcodecs-dc',
                requestId: 'start-fail',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        await flush();

        expect(failingStart.cast.sent).toEqual([
            {
                message: {
                    code: 'start-failed',
                    message: 'no decoder',
                    requestId: 'start-fail',
                    type: 'ERROR'
                },
                namespace: DISH_NAMESPACE,
                senderId: 's1'
            }
        ]);
        expect(failingStart.screen.statuses.slice(-1)).toEqual([
            "Couldn't show the screen"
        ]);
        expect(screen.statuses.length).toBeGreaterThan(0);
    });

    test('suppresses stale async callbacks and replies when stream is stopped or receiver shuts down mid-flight', async () => {
        const hooks: {
            rejectAnswer: ((error: unknown) => void) | null;
            rejectIce: ((error: unknown) => void) | null;
            rejectStart: ((error: unknown) => void) | null;
            rejectStats: ((error: unknown) => void) | null;
            resolveAnswer: (() => void) | null;
            resolveIce: (() => void) | null;
            resolveStart:
                ((value: { sdp: string; sessionId: string }) => void) | null;
            resolveStats: (() => void) | null;
        } = {
            rejectAnswer: null,
            rejectIce: null,
            rejectStart: null,
            rejectStats: null,
            resolveAnswer: null,
            resolveIce: null,
            resolveStart: null,
            resolveStats: null
        };

        const first = setup({
            streamOptions: {
                onStart: async () =>
                    new Promise((resolve) => {
                        hooks.resolveStart = resolve;
                    })
            }
        });

        first.cast.deliver({
            data: {
                mode: 'webrtc-media',
                requestId: 'r1',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        first.cast.deliver({
            data: { requestId: 'st1', type: 'STREAM_STOP' },
            senderId: 's1'
        });
        first.stream.starts[0]?.onIceCandidate({
            candidate: null,
            sessionId: 's-1',
            type: 'STREAM_ICE'
        });
        first.stream.starts[0]?.onRendering();
        hooks.resolveStart?.({ sdp: 'v=0', sessionId: 's-1' });
        await flush();

        expect(first.cast.sent).toHaveLength(1);
        expect(first.cast.sent[0]?.message.type).toBe('STATUS');

        const second = setup({
            streamOptions: {
                onStart: async () =>
                    new Promise((_resolve, reject) => {
                        hooks.rejectStart = reject;
                    })
            }
        });

        second.cast.deliver({
            data: {
                mode: 'webrtc-media',
                requestId: 'r2',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        second.receiver.shutdown();
        hooks.rejectStart?.(new Error('late start error'));
        await flush();
        expect(second.cast.sent).toEqual([]);

        const third = setup({
            streamOptions: {
                onAddIce: async () =>
                    new Promise((resolve) => {
                        hooks.resolveIce = resolve;
                    }),
                onApplyAnswer: async () =>
                    new Promise((resolve) => {
                        hooks.resolveAnswer = resolve;
                    }),
                onGetMetrics: async () =>
                    new Promise((resolve) => {
                        hooks.resolveStats = (): void => {
                            resolve({
                                metrics: null,
                                mode: null,
                                sessionId: null,
                                state: 'idle'
                            });
                        };
                    })
            }
        });

        third.cast.deliver({
            data: {
                mode: 'webrtc-media',
                requestId: 'r3',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        await flush();
        third.cast.deliver({
            data: {
                requestId: 'a3',
                sdp: 'v=0',
                sessionId: 's-1',
                type: 'STREAM_ANSWER'
            },
            senderId: 's1'
        });
        third.cast.deliver({
            data: {
                candidate: null,
                requestId: 'i3',
                sessionId: 's-1',
                type: 'STREAM_ICE'
            },
            senderId: 's1'
        });
        third.cast.deliver({
            data: { requestId: 'm3', type: 'STREAM_STATS' },
            senderId: 's1'
        });
        third.receiver.shutdown();
        hooks.resolveAnswer?.();
        hooks.resolveIce?.();
        hooks.resolveStats?.();
        await flush();
        expect(third.cast.sent).toHaveLength(1);

        const fourth = setup({
            streamOptions: {
                onAddIce: async () =>
                    new Promise((_resolve, reject) => {
                        hooks.rejectIce = reject;
                    }),
                onApplyAnswer: async () =>
                    new Promise((_resolve, reject) => {
                        hooks.rejectAnswer = reject;
                    }),
                onGetMetrics: async () =>
                    new Promise((_resolve, reject) => {
                        hooks.rejectStats = reject;
                    })
            }
        });

        fourth.cast.deliver({
            data: {
                mode: 'webrtc-media',
                requestId: 'r4',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        await flush();
        fourth.cast.deliver({
            data: {
                requestId: 'a4',
                sdp: 'v=0',
                sessionId: 's-1',
                type: 'STREAM_ANSWER'
            },
            senderId: 's1'
        });
        fourth.cast.deliver({
            data: {
                candidate: null,
                requestId: 'i4',
                sessionId: 's-1',
                type: 'STREAM_ICE'
            },
            senderId: 's1'
        });
        fourth.cast.deliver({
            data: { requestId: 'm4', type: 'STREAM_STATS' },
            senderId: 's1'
        });
        fourth.receiver.shutdown();
        hooks.rejectAnswer?.(new Error('late answer'));
        hooks.rejectIce?.(new Error('late ice'));
        hooks.rejectStats?.(new Error('late stats'));
        await flush();
        expect(fourth.cast.sent).toHaveLength(1);
    });

    test('forwards unorderedVideo and generation-guarded STREAM_KEYFRAME requests', async () => {
        const { cast, stream } = setup();

        cast.deliver({
            data: {
                mode: 'webcodecs-dc',
                render: 'auto',
                requestId: 's-kf-1',
                type: 'STREAM_START',
                unorderedVideo: true
            },
            senderId: 's1'
        });
        await flush();

        expect(stream.starts[0]?.unorderedVideo).toBe(true);
        expect(stream.starts[0]?.render).toBe('auto');

        stream.starts[0]?.onKeyframeRequest({
            frameId: 42,
            reason: 'reassembly-timeout',
            sessionId: 's-1',
            type: 'STREAM_KEYFRAME'
        });

        expect(cast.sent.slice(-1)[0]).toEqual({
            message: {
                frameId: 42,
                reason: 'reassembly-timeout',
                sessionId: 's-1',
                type: 'STREAM_KEYFRAME'
            },
            namespace: DISH_NAMESPACE,
            senderId: 's1'
        });

        // Restart stream -> stale generation keyframe request is suppressed.
        cast.deliver({
            data: {
                mode: 'webcodecs-dc',
                requestId: 's-kf-2',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        await flush();

        const sentBeforeStale = cast.sent.length;

        stream.starts[0]?.onKeyframeRequest({
            frameId: 99,
            reason: 'decoder-error',
            sessionId: 's-1',
            type: 'STREAM_KEYFRAME'
        });
        expect(cast.sent).toHaveLength(sentBeforeStale);
    });

    test('forwards dcAudio and videoSyncDelayMs on STREAM_START and handles STREAM_SYNC_DELAY with ownership and error guards', async () => {
        let shouldThrow = false;
        const { cast, stream } = setup({
            streamOptions: {
                onSetSyncDelay: (): void => {
                    if (shouldThrow) {
                        throw new Error('sync update failed');
                    }
                }
            }
        });

        cast.emitReady(1);

        // Idle STREAM_SYNC_DELAY returns inactive session error.
        cast.deliver({
            data: {
                requestId: 'sync-idle',
                type: 'STREAM_SYNC_DELAY',
                videoSyncDelayMs: 40
            },
            senderId: 's1'
        });
        expect(cast.sent.slice(-1)[0]?.message).toEqual({
            code: 'inactive-session',
            message: 'unknown or inactive stream session',
            requestId: 'sync-idle',
            type: 'ERROR'
        });

        cast.deliver({
            data: {
                audio: true,
                dcAudio: true,
                mode: 'webrtc-media',
                requestId: 'start-hybrid',
                type: 'STREAM_START',
                videoSyncDelayMs: 50
            },
            senderId: 's1'
        });
        await flush();

        expect(stream.starts[0]?.dcAudio).toBe(true);
        expect(stream.starts[0]?.videoSyncDelayMs).toBe(50);

        // Non-owner sender is refused.
        cast.deliver({
            data: {
                requestId: 'sync-hijack',
                type: 'STREAM_SYNC_DELAY',
                videoSyncDelayMs: 80
            },
            senderId: 's2'
        });
        expect(cast.sent.slice(-1)[0]?.message).toEqual({
            code: 'not-owner',
            message: 'stream is owned by another sender',
            requestId: 'sync-hijack',
            type: 'ERROR'
        });

        // Owner updates live sync delay and receives STREAM_ACK.
        cast.deliver({
            data: {
                requestId: 'sync-ok',
                type: 'STREAM_SYNC_DELAY',
                videoSyncDelayMs: 90
            },
            senderId: 's1'
        });
        expect(stream.syncDelays).toEqual([90]);
        expect(cast.sent.slice(-1)[0]?.message).toEqual({
            requestId: 'sync-ok',
            sessionId: 's-1',
            type: 'STREAM_ACK'
        });

        // Engine error replies with ERROR cleanly.
        shouldThrow = true;
        cast.deliver({
            data: {
                requestId: 'sync-err',
                type: 'STREAM_SYNC_DELAY',
                videoSyncDelayMs: 0
            },
            senderId: 's1'
        });
        expect(cast.sent.slice(-1)[0]?.message).toEqual({
            code: 'engine-error',
            message: 'sync update failed',
            requestId: 'sync-err',
            type: 'ERROR'
        });
    });
});
