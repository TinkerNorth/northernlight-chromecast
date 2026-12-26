import { describe, expect, test } from 'vitest';
import { DHWA_CODEC_ID, DHWA_FLAG, encodeDhwaPacket } from '../../domain/dhwa';
import {
    createFakeAudioData,
    createFakeDataChannel,
    createFakeStage,
    createFakeStreamEnv
} from '../../test/fakeStreamScope';
import { startWebRtcMediaSession } from '../webrtcMediaSession';

/**
 * Flush queued microtasks and one macrotask tick.
 * @returns Promise resolving on next tick.
 */
async function flush(): Promise<void> {
    await new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
}

describe('startWebRtcMediaSession', () => {
    test('rejects when RTCPeerConnection or MediaStream is unavailable', async () => {
        const noPc = createFakeStreamEnv({ noPeerConnection: true });
        const stage = createFakeStage();

        await expect(
            startWebRtcMediaSession(noPc.scope, stage.port, {
                audio: false,
                audioRender: 'auto',
                dcAudio: false,
                frameKeepalive: false,
                hintMs: null,
                mode: 'webrtc-media',
                onHealth: () => undefined,
                onIceCandidate: () => undefined,
                onKeyframeRequest: () => undefined,
                onRendering: () => undefined,
                present: 'immediate',
                render: 'video',
                sessionId: 's-1',
                unorderedVideo: false,
                videoSyncDelayMs: 0
            })
        ).rejects.toMatchObject({
            message: 'WebRTC is not supported on this device',
            name: 'NotSupportedError'
        });

        const noMs = createFakeStreamEnv({ noMediaStream: true });

        await expect(
            startWebRtcMediaSession(noMs.scope, stage.port, {
                audio: false,
                audioRender: 'auto',
                dcAudio: false,
                frameKeepalive: false,
                hintMs: null,
                mode: 'webrtc-media',
                onHealth: () => undefined,
                onIceCandidate: () => undefined,
                onKeyframeRequest: () => undefined,
                onRendering: () => undefined,
                present: 'immediate',
                render: 'video',
                sessionId: 's-2',
                unorderedVideo: false,
                videoSyncDelayMs: 0
            })
        ).rejects.toMatchObject({
            message: 'WebRTC is not supported on this device',
            name: 'NotSupportedError'
        });
    });

    test('runs full webrtc-media lifecycle with audio, hints, meta ping/pong, rVFC E2E matching, stats and teardown', async () => {
        const env = createFakeStreamEnv();
        const stage = createFakeStage();
        let renderingCalls = 0;
        const started = await startWebRtcMediaSession(env.scope, stage.port, {
            audio: true,
            audioRender: 'auto',
            dcAudio: false,
            frameKeepalive: false,
            hintMs: 10,
            mode: 'webrtc-media',
            onHealth: () => undefined,
            onIceCandidate: () => undefined,
            onKeyframeRequest: () => undefined,
            onRendering: () => {
                renderingCalls += 1;
            },
            present: 'immediate',
            render: 'video',
            sessionId: 's-1',
            unorderedVideo: false,
            videoSyncDelayMs: 0
        });
        const pc = env.pcs[0];

        expect(pc).toBeDefined();
        expect(started.offer).toEqual({
            sdp: 'v=0\r\n;fake-offer',
            sessionId: 's-1'
        });
        expect(pc?.transceivers.map((tr) => tr.kind)).toEqual([
            'video',
            'audio'
        ]);
        expect(pc?.transceivers[0]?.receiver.playoutDelayHint).toBe(0.01);
        expect(pc?.transceivers[0]?.receiver.jitterBufferTarget).toBe(10);
        // Audio receiver is always pinned to 0 ms floor regardless of video hintMs.
        expect(pc?.transceivers[1]?.receiver.playoutDelayHint).toBe(0);
        expect(pc?.transceivers[1]?.receiver.jitterBufferTarget).toBe(0);

        const metaChannel = pc?.channels[0];

        expect(metaChannel?.label).toBe('meta');
        metaChannel?.emitOpen();
        env.fireTimeouts();
        env.fireIntervals();
        expect(metaChannel?.sent.length).toBeGreaterThanOrEqual(6);

        metaChannel?.setSendThrows(true);
        env.fireIntervals();
        metaChannel?.setSendThrows(false);

        metaChannel?.setReadyState('closed');
        env.fireIntervals();
        metaChannel?.setReadyState('open');

        metaChannel?.emitMessage('not-json');
        metaChannel?.emitMessage(
            JSON.stringify({ senderNowMs: 5000, t: 'pong', t0: 998 })
        );
        metaChannel?.emitMessage(
            JSON.stringify({ drawMs: 5010, rtpTs: 90_000, t: 'frame' })
        );

        const incomingMeta = createFakeDataChannel('meta', 'open');
        const otherDc = createFakeDataChannel('other', 'open');

        pc?.emitDataChannel(otherDc);
        pc?.emitDataChannel(incomingMeta);
        incomingMeta.setCloseThrows(true);

        let trackStopped = 0;
        const explicitAudioReceiver: {
            jitterBufferTarget: number | null;
            playoutDelayHint: number | null;
        } = { jitterBufferTarget: null, playoutDelayHint: null };

        pc?.emitTrack({
            kind: 'video',
            stop: (): void => {
                trackStopped += 1;
            }
        });
        pc?.emitTrack(
            {
                kind: 'audio',
                stop: (): void => {
                    trackStopped += 1;
                }
            },
            explicitAudioReceiver
        );
        expect(explicitAudioReceiver.playoutDelayHint).toBe(0);
        expect(explicitAudioReceiver.jitterBufferTarget).toBe(0);

        // Audio track without explicit event.receiver falls back to audioTransceiver.receiver with 0 ms floor.
        if (pc?.transceivers[1] !== undefined) {
            pc.transceivers[1].receiver.playoutDelayHint = null;
            pc.transceivers[1].receiver.jitterBufferTarget = null;
        }

        pc?.emitTrack({ kind: 'audio' });
        expect(pc?.transceivers[1]?.receiver.playoutDelayHint).toBe(0);
        expect(pc?.transceivers[1]?.receiver.jitterBufferTarget).toBe(0);

        pc?.emitTrack(
            { kind: 'video' },
            { jitterBufferTarget: null, playoutDelayHint: null }
        );

        expect(renderingCalls).toBe(0);
        stage.emitFirstPicture();
        expect(renderingCalls).toBe(1);
        expect(stage.playCalls()).toBe(4);

        stage.emitRvfc(1020, {
            expectedDisplayTime: 1026,
            presentationTime: 1020,
            receiveTime: 1018,
            rtpTimestamp: 90_000
        });
        env.advanceTime(16);
        stage.emitRvfc(1036, {
            receiveTime: 0,
            rtpTimestamp: 90_000
        });
        expect(stage.rvfcCallbacks.length).toBeGreaterThanOrEqual(3);
        expect(new Set(stage.rvfcCallbacks).size).toBe(1);

        env.advanceTime(500);
        env.fireRaf();
        stage.setPlaybackQuality({
            droppedVideoFrames: 1,
            totalVideoFrames: 60
        });
        pc?.setConnectionState('connected');
        pc?.setStats(
            new Map<string, unknown>([
                ['c1', { mimeType: 'video/H264', type: 'codec' }],
                [
                    'v1',
                    {
                        codecId: 'c1',
                        frameHeight: 1080,
                        framesDecoded: 60,
                        framesDropped: 1,
                        framesPerSecond: 60,
                        framesReceived: 61,
                        frameWidth: 1920,
                        kind: 'video',
                        timestamp: 1500,
                        type: 'inbound-rtp'
                    }
                ],
                [
                    'a1',
                    {
                        concealedSamples: 10,
                        jitterBufferDelay: 0.1,
                        jitterBufferEmittedCount: 50,
                        jitterBufferMinimumDelay: 0.05,
                        kind: 'audio',
                        packetsLost: 0,
                        packetsReceived: 100,
                        type: 'inbound-rtp'
                    }
                ],
                [
                    'p1',
                    {
                        kind: 'audio',
                        totalPlayoutDelay: 480,
                        totalSamplesCount: 24_000,
                        type: 'media-playout'
                    }
                ]
            ])
        );

        // Verify applyAnswer re-applies latency hints to both video and audio receivers.
        if (pc?.transceivers[0] !== undefined) {
            pc.transceivers[0].receiver.playoutDelayHint = null;
            pc.transceivers[0].receiver.jitterBufferTarget = null;
        }

        if (pc?.transceivers[1] !== undefined) {
            pc.transceivers[1].receiver.playoutDelayHint = null;
            pc.transceivers[1].receiver.jitterBufferTarget = null;
        }

        await started.session.applyAnswer('v=0\r\n;answer');
        expect(pc?.transceivers[0]?.receiver.playoutDelayHint).toBe(0.01);
        expect(pc?.transceivers[0]?.receiver.jitterBufferTarget).toBe(10);
        expect(pc?.transceivers[1]?.receiver.playoutDelayHint).toBe(0);
        expect(pc?.transceivers[1]?.receiver.jitterBufferTarget).toBe(0);

        // Live setSyncDelay adjusts video receiver only while keeping audio at 0 ms floor.
        started.session.setSyncDelay(75);
        expect(pc?.transceivers[0]?.receiver.playoutDelayHint).toBe(0.075);
        expect(pc?.transceivers[0]?.receiver.jitterBufferTarget).toBe(75);
        expect(pc?.transceivers[1]?.receiver.playoutDelayHint).toBe(0);
        expect(pc?.transceivers[1]?.receiver.jitterBufferTarget).toBe(0);

        started.session.setSyncDelay(0);
        expect(pc?.transceivers[0]?.receiver.playoutDelayHint).toBe(0.01);
        expect(pc?.transceivers[0]?.receiver.jitterBufferTarget).toBe(10);

        await started.session.addIceCandidate({
            candidate: 'candidate:1 1 UDP 1 192.0.2.1 5000 typ host',
            sdpMid: '0',
            sdpMLineIndex: 0
        });

        const snapshot = await started.session.getMetrics();

        expect(Object.isFrozen(snapshot)).toBe(true);
        expect(snapshot.mode).toBe('webrtc-media');
        expect(snapshot.state).toBe('connected');
        expect(snapshot.metrics).toMatchObject({
            audioConcealedSamples: 10,
            audioJbDelayMs: null,
            audioJbMinDelayMs: null,
            audioPacketsLost: 0,
            audioPacketsReceived: 100,
            audioPlayoutDelayMs: null,
            codec: 'video/H264',
            e2eMinMs: 17,
            e2eP50Ms: 17,
            e2eP95Ms: 17,
            fps: 60,
            frameHeight: 1080,
            framesDecoded: 60,
            framesDropped: 1,
            framesReceived: 61,
            frameWidth: 1920,
            playbackDropped: 1,
            playbackTotal: 60,
            presE2eP50Ms: 11,
            rttMs: 2,
            rvfcFps: 62.5,
            rxInternalMs: 8
        });

        // Second stats poll computes audio JB, min JB and playout delay deltas.
        pc?.setStats(
            new Map<string, unknown>([
                ['c1', { mimeType: 'video/H264', type: 'codec' }],
                [
                    'v1',
                    {
                        codecId: 'c1',
                        frameHeight: 1080,
                        framesDecoded: 120,
                        framesDropped: 1,
                        framesPerSecond: 60,
                        framesReceived: 121,
                        frameWidth: 1920,
                        kind: 'video',
                        timestamp: 2500,
                        type: 'inbound-rtp'
                    }
                ],
                [
                    'a1',
                    {
                        concealedSamples: 12,
                        jitterBufferDelay: 0.35,
                        jitterBufferEmittedCount: 100,
                        jitterBufferMinimumDelay: 0.2,
                        kind: 'audio',
                        packetsLost: 1,
                        packetsReceived: 200,
                        type: 'inbound-rtp'
                    }
                ],
                [
                    'p1',
                    {
                        kind: 'audio',
                        totalPlayoutDelay: 1200,
                        totalSamplesCount: 48_000,
                        type: 'media-playout'
                    }
                ]
            ])
        );

        // After a long pause and steady 60 FPS rVFC frames, rolling rvfcFps reports 60.0.
        env.advanceTime(3000);

        for (let idx = 0; idx < 65; idx += 1) {
            const now = env.scope.performance.now();

            stage.emitRvfc(now, { presentationTime: now });
            env.advanceTime(1000 / 60);
        }

        const rolledSnapshot = await started.session.getMetrics();

        expect(rolledSnapshot.metrics).toMatchObject({
            audioConcealedSamples: 12,
            audioJbDelayMs: 5,
            audioJbMinDelayMs: 3,
            audioPacketsLost: 1,
            audioPacketsReceived: 200,
            audioPlayoutDelayMs: 30,
            rvfcFps: 60
        });

        started.session.stop();
        started.session.stop();
        started.session.setSyncDelay(50);
        expect(trackStopped).toBe(2);
        expect(pc?.closed()).toBe(true);
        expect(stage.surfaceUnmounts()).toBe(1);

        const afterStop = await started.session.getMetrics();

        expect(afterStop).toEqual({
            metrics: null,
            mode: 'webrtc-media',
            sessionId: 's-1',
            state: 'closed'
        });
    });

    test('tears down the peer connection, timers and audio sink when createDataChannel throws during setup', async () => {
        const env = createFakeStreamEnv({
            pcOptions: {
                createDataChannelThrows: new Error('too many channels')
            }
        });
        const stage = createFakeStage();

        await expect(
            startWebRtcMediaSession(env.scope, stage.port, {
                audio: true,
                audioRender: 'webaudio',
                dcAudio: true,
                frameKeepalive: false,
                hintMs: null,
                mode: 'webrtc-media',
                onHealth: () => undefined,
                onIceCandidate: () => undefined,
                onKeyframeRequest: () => undefined,
                onRendering: () => undefined,
                present: 'immediate',
                render: 'video',
                sessionId: 's-dc-throw',
                unorderedVideo: false,
                videoSyncDelayMs: 0
            })
        ).rejects.toThrow('too many channels');
        expect(env.pcs[0]?.closed()).toBe(true);
        expect(env.audioContexts[0]?.closeCalls()).toBe(1);
        expect(stage.surfaceUnmounts()).toBe(1);
    });

    test('cleans up on offer failure, handles no-rVFC devices and guards post-stop callbacks', async () => {
        const failEnv = createFakeStreamEnv({
            pcOptions: { offerThrows: new Error('offer failed') }
        });
        const failStage = createFakeStage({ hasRvfc: false });

        await expect(
            startWebRtcMediaSession(failEnv.scope, failStage.port, {
                audio: false,
                audioRender: 'auto',
                dcAudio: false,
                frameKeepalive: false,
                hintMs: null,
                mode: 'webrtc-media',
                onHealth: () => undefined,
                onIceCandidate: () => undefined,
                onKeyframeRequest: () => undefined,
                onRendering: () => undefined,
                present: 'immediate',
                render: 'video',
                sessionId: 's-fail',
                unorderedVideo: false,
                videoSyncDelayMs: 0
            })
        ).rejects.toThrow('offer failed');
        expect(failStage.surfaceUnmounts()).toBe(1);

        const env = createFakeStreamEnv();
        const stage = createFakeStage({ hasRvfc: true });
        const started = await startWebRtcMediaSession(env.scope, stage.port, {
            audio: false,
            audioRender: 'auto',
            dcAudio: false,
            frameKeepalive: false,
            hintMs: null,
            mode: 'webrtc-media',
            onHealth: () => undefined,
            onIceCandidate: () => undefined,
            onKeyframeRequest: () => undefined,
            onRendering: () => undefined,
            present: 'immediate',
            render: 'video',
            sessionId: 's-stop-guard',
            unorderedVideo: false,
            videoSyncDelayMs: 0
        });
        const pc = env.pcs[0];
        const metaChannel = pc?.channels[0];
        const savedOnOpen = metaChannel?.onopen;
        const savedOnMessage = metaChannel?.onmessage;
        const savedOnTrack = pc?.ontrack;
        const savedOnDc = pc?.ondatachannel;

        stage.emitRvfc(1000, {
            presentationTime: 1000,
            rtpTimestamp: 123
        });

        // Audio-disabled session safely handles unexpected audio track without receiver and applyAnswer().
        pc?.emitTrack({ kind: 'audio' });
        await started.session.applyAnswer('v=0\r\n;no-audio-answer');

        const preSyncMetrics = await started.session.getMetrics();

        expect(preSyncMetrics.metrics).toMatchObject({
            audioConcealedSamples: null,
            audioJbMinDelayMs: null,
            audioPacketsLost: null,
            audioPacketsReceived: null,
            audioPlayoutDelayMs: null,
            e2eMinMs: null,
            e2eP50Ms: null,
            e2eP95Ms: null,
            playbackDropped: null,
            playbackTotal: null,
            presE2eP50Ms: null,
            rvfcFps: null
        });

        const rvfcHolder: {
            onFrame: ((now: number, meta: object) => void) | null;
        } = { onFrame: null };
        const leakyStage = createFakeStage({ hasRvfc: true });
        const leakyMountVideo = leakyStage.port.mountVideo;
        const patchedStage = {
            ...leakyStage.port,
            mountVideo: (
                muted: boolean
            ): ReturnType<typeof leakyMountVideo> => {
                const handle = leakyMountVideo(muted);

                return {
                    ...handle,
                    cancelVideoFrameCallback: (): void => undefined,
                    requestVideoFrameCallback: (
                        onFrame: (now: number, meta: object) => void
                    ): number => {
                        rvfcHolder.onFrame = onFrame;

                        return 7;
                    }
                };
            }
        };
        const leakySession = await startWebRtcMediaSession(
            env.scope,
            patchedStage,
            {
                audio: false,
                audioRender: 'auto',
                dcAudio: false,
                frameKeepalive: false,
                hintMs: null,
                mode: 'webrtc-media',
                onHealth: () => undefined,
                onIceCandidate: () => undefined,
                onKeyframeRequest: () => undefined,
                onRendering: () => undefined,
                present: 'immediate',
                render: 'video',
                sessionId: 's-rvfc-guard',
                unorderedVideo: false,
                videoSyncDelayMs: 0
            }
        );
        const leakyPc = env.pcs[1];
        const leakyMeta = leakyPc?.channels[0];

        leakyMeta?.emitMessage(
            JSON.stringify({ drawMs: 500, rtpTs: null, t: 'frame' })
        );
        rvfcHolder.onFrame?.(1000, { presentationTime: 1000 });
        leakySession.session.stop();
        rvfcHolder.onFrame?.(1016, { presentationTime: 1016 });

        started.session.stop();
        savedOnOpen?.();
        savedOnMessage?.({ data: '{}' });
        savedOnTrack?.({ track: { kind: 'video' } });
        savedOnDc?.({ channel: createFakeDataChannel('meta') });
    });

    test('pings over one remote meta channel and ignores every further one', async () => {
        const env = createFakeStreamEnv();

        await startWebRtcMediaSession(env.scope, createFakeStage().port, {
            audio: false,
            audioRender: 'auto',
            dcAudio: false,
            frameKeepalive: false,
            hintMs: null,
            mode: 'webrtc-media',
            onHealth: () => undefined,
            onIceCandidate: () => undefined,
            onKeyframeRequest: () => undefined,
            onRendering: () => undefined,
            present: 'immediate',
            render: 'video',
            sessionId: 's-meta',
            unorderedVideo: false,
            videoSyncDelayMs: 0
        });

        const remotes = [0, 1, 2].map(() => createFakeDataChannel('meta'));

        for (const channel of remotes) {
            env.pcs[0]?.ondatachannel?.({ channel });
            channel.emitOpen();
        }

        env.fireTimeouts();
        env.fireIntervals();
        expect(remotes[0]?.sent.length).toBeGreaterThan(0);
        expect(remotes[1]?.sent).toEqual([]);
        expect(remotes[2]?.sent).toEqual([]);
        expect(remotes[2]?.onmessage).toBeNull();
    });

    test('supports hybrid dcAudio mode with unordered DHWA audio DataChannel, muted video and AudioDecoder fallback', async () => {
        const env = createFakeStreamEnv();
        const stage = createFakeStage();
        let mountVideoMuted: boolean | null = null;
        const wrappedStage = {
            ...stage.port,
            mountVideo: (
                muted: boolean
            ): ReturnType<typeof stage.port.mountVideo> => {
                mountVideoMuted = muted;

                return stage.port.mountVideo(muted);
            }
        };
        const started = await startWebRtcMediaSession(env.scope, wrappedStage, {
            audio: true,
            audioRender: 'auto',
            dcAudio: true,
            frameKeepalive: false,
            hintMs: 0,
            mode: 'webrtc-media',
            onHealth: () => undefined,
            onIceCandidate: () => undefined,
            onKeyframeRequest: () => undefined,
            onRendering: () => undefined,
            present: 'immediate',
            render: 'video',
            sessionId: 's-hybrid',
            unorderedVideo: false,
            videoSyncDelayMs: 60
        });
        const pc = env.pcs[0];
        const audioDc = pc?.channels.find((ch) => ch.label === 'audio');
        const audioDecoder = env.audioDecoders[0];

        expect(mountVideoMuted).toBe(true);
        expect(pc?.transceivers.map((tr) => tr.kind)).toEqual(['video']);
        expect(pc?.transceivers[0]?.receiver.jitterBufferTarget).toBe(60);
        expect(audioDc?.binaryType).toBe('arraybuffer');
        expect(audioDc?.init).toEqual({ maxRetransmits: 0, ordered: false });

        audioDc?.emitMessage('ignored-text');
        audioDc?.emitMessage(new Uint8Array([1, 2, 3]));
        audioDc?.emitMessage(
            encodeDhwaPacket(
                {
                    channels: 6,
                    codec: DHWA_CODEC_ID.OPUS,
                    flags: DHWA_FLAG.KEY,
                    frameId: 1,
                    hostCaptureMs: 5000,
                    sampleRate: 48_000
                },
                new Uint8Array([0xfc, 0x01])
            )
        );
        await flush();

        const remoteAudioDc = createFakeDataChannel('audio', 'open');

        pc?.emitDataChannel(remoteAudioDc);
        remoteAudioDc.emitMessage(
            encodeDhwaPacket(
                {
                    channels: 6,
                    codec: DHWA_CODEC_ID.OPUS,
                    flags: DHWA_FLAG.KEY,
                    frameId: 2,
                    hostCaptureMs: 5020,
                    sampleRate: 48_000
                },
                new Uint8Array([0xfc, 0x02])
            )
        );
        await flush();

        const audioFrame = createFakeAudioData(0, { numberOfChannels: 6 });

        audioDecoder?.emitOutput(audioFrame);
        expect(audioFrame.closedCount()).toBe(1);

        const metrics = await started.session.getMetrics();

        expect(metrics.metrics).toMatchObject({
            audioChannels: 6,
            audioCodec: 'opus',
            audioError: null,
            audioFramesDecoded: 1,
            audioFramesDropped: 0,
            audioRender: 'mstg'
        });

        const savedAudioOnMsg = audioDc?.onmessage;

        started.session.stop();
        expect(audioDecoder?.closedCount()).toBe(1);
        expect(stage.audioHandles[0]?.unmounted()).toBe(true);
        savedAudioOnMsg?.({ data: new Uint8Array(0) });

        // Degraded mode when AudioDecoder is unavailable preserves video session and reports audioError.
        const noAudioDecEnv = createFakeStreamEnv({ noAudioDecoder: true });
        const degradedStage = createFakeStage();
        const degraded = await startWebRtcMediaSession(
            noAudioDecEnv.scope,
            degradedStage.port,
            {
                audio: true,
                audioRender: 'auto',
                dcAudio: true,
                frameKeepalive: false,
                hintMs: 0,
                mode: 'webrtc-media',
                onHealth: () => undefined,
                onIceCandidate: () => undefined,
                onKeyframeRequest: () => undefined,
                onRendering: () => undefined,
                present: 'immediate',
                render: 'video',
                sessionId: 's-hybrid-degraded',
                unorderedVideo: false,
                videoSyncDelayMs: 0
            }
        );

        noAudioDecEnv.pcs[0]?.channels
            .find((ch) => ch.label === 'audio')
            ?.emitMessage(
                encodeDhwaPacket(
                    {
                        channels: 2,
                        codec: DHWA_CODEC_ID.OPUS,
                        flags: DHWA_FLAG.KEY,
                        frameId: 1,
                        hostCaptureMs: 5000,
                        sampleRate: 48_000
                    },
                    new Uint8Array([0xfc, 0x01])
                )
            );

        const degradedMetrics = await degraded.session.getMetrics();

        expect(degradedMetrics.metrics).toMatchObject({
            audioError: 'AudioDecoder is not supported on this device',
            audioFramesDecoded: 0,
            audioRender: null
        });
        degraded.session.stop();
    });

    test('reports start-failed or unsupported when video.play() rejects, and ignores rejections after stop', async () => {
        const autoplayReports: string[] = [];
        const autoplayEnv = createFakeStreamEnv();
        const autoplayStage = createFakeStage({
            play: async () =>
                Promise.reject(
                    Object.assign(new Error('autoplay blocked'), {
                        name: 'NotAllowedError'
                    })
                )
        });

        await startWebRtcMediaSession(autoplayEnv.scope, autoplayStage.port, {
            audio: true,
            audioRender: 'auto',
            dcAudio: false,
            frameKeepalive: false,
            hintMs: null,
            mode: 'webrtc-media',
            onHealth: (health) => {
                autoplayReports.push(health);
            },
            onIceCandidate: () => undefined,
            onKeyframeRequest: () => undefined,
            onRendering: () => undefined,
            present: 'immediate',
            render: 'video',
            sessionId: 's-play-fail',
            unorderedVideo: false,
            videoSyncDelayMs: 0
        });
        autoplayEnv.pcs[0]?.emitTrack({ kind: 'video' });
        await flush();
        expect(autoplayReports).toEqual(['start-failed']);

        const unsupportedReports: string[] = [];
        const unsupportedEnv = createFakeStreamEnv();
        const unsupportedStage = createFakeStage({
            play: async () =>
                Promise.reject(
                    Object.assign(new Error('format unsupported'), {
                        name: 'NotSupportedError'
                    })
                )
        });

        await startWebRtcMediaSession(
            unsupportedEnv.scope,
            unsupportedStage.port,
            {
                audio: false,
                audioRender: 'auto',
                dcAudio: false,
                frameKeepalive: false,
                hintMs: null,
                mode: 'webrtc-media',
                onHealth: (health) => {
                    unsupportedReports.push(health);
                },
                onIceCandidate: () => undefined,
                onKeyframeRequest: () => undefined,
                onRendering: () => undefined,
                present: 'immediate',
                render: 'video',
                sessionId: 's-play-unsup',
                unorderedVideo: false,
                videoSyncDelayMs: 0
            }
        );
        unsupportedEnv.pcs[0]?.emitTrack({ kind: 'video' });
        await flush();
        expect(unsupportedReports).toEqual(['unsupported']);

        const rejectHolder: { reject: ((reason: unknown) => void) | null } = {
            reject: null
        };
        const stoppedReports: string[] = [];
        const stoppedEnv = createFakeStreamEnv();
        const stoppedStage = createFakeStage({
            play: async () =>
                new Promise<void>((_resolve, reject) => {
                    rejectHolder.reject = reject;
                })
        });
        const stopped = await startWebRtcMediaSession(
            stoppedEnv.scope,
            stoppedStage.port,
            {
                audio: false,
                audioRender: 'auto',
                dcAudio: false,
                frameKeepalive: false,
                hintMs: null,
                mode: 'webrtc-media',
                onHealth: (health) => {
                    stoppedReports.push(health);
                },
                onIceCandidate: () => undefined,
                onKeyframeRequest: () => undefined,
                onRendering: () => undefined,
                present: 'immediate',
                render: 'video',
                sessionId: 's-play-stop',
                unorderedVideo: false,
                videoSyncDelayMs: 0
            }
        );

        stoppedEnv.pcs[0]?.emitTrack({ kind: 'video' });
        stopped.session.stop();
        rejectHolder.reject?.(new Error('late reject after stop'));
        await flush();
        expect(stoppedReports).toEqual([]);
    });
});
