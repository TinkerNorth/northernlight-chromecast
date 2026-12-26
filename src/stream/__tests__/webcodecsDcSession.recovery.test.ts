import { describe, expect, test } from 'vitest';
import { DHWC_CODEC_ID, DHWC_FLAG, encodeDhwcChunk } from '../../domain/dhwc';
import type { StreamKeyframeOutgoing } from '../../domain/protocol';
import {
    createFakeDataChannel,
    createFakeStage,
    createFakeStreamEnv,
    createFakeVideoFrame,
    createFakeWebGl2
} from '../../test/fakeStreamScope';
import { startWebCodecsDcSession } from '../webcodecsDcSession';
import { flush } from './webcodecsDcSession.helpers';

describe('startWebCodecsDcSession', () => {
    test('creates a video-u DC that resends for 80 ms, emits rate-limited STREAM_KEYFRAME on timeout/error, resolves auto render to mstg and handles DESC switches cleanly', async () => {
        const stage = createFakeStage();
        const keyframeRequests: StreamKeyframeOutgoing[] = [];
        const env = createFakeStreamEnv();
        const started = await startWebCodecsDcSession(env.scope, stage.port, {
            audio: false,
            audioRender: 'auto',
            dcAudio: false,
            frameKeepalive: false,
            hintMs: null,
            mode: 'webcodecs-dc',
            onHealth: () => undefined,
            onIceCandidate: () => undefined,
            onKeyframeRequest: (req) => {
                keyframeRequests.push(req);
            },
            onRendering: () => undefined,
            present: 'raf',
            render: 'auto',
            sessionId: 's-unordered',
            unorderedVideo: true,
            videoSyncDelayMs: 0
        });
        const pc = env.pcs[0];
        const videoDc = pc?.channels.find((ch) => ch.label === 'video');
        const videoUDc = pc?.channels.find((ch) => ch.label === 'video-u');

        expect(videoDc?.init).toEqual({ ordered: true });
        expect(videoUDc?.init).toEqual({
            maxPacketLifeTime: 80,
            ordered: true
        });

        // Accept remote 'video-u' channel as well.
        const remoteVideoUDc = createFakeDataChannel('video-u', 'open');

        pc?.emitDataChannel(remoteVideoUDc);

        // Send incomplete 2-chunk frame on 'video-u', advance >= 80 ms, sweep -> STREAM_KEYFRAME.
        videoUDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 2,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: 0,
                    frameId: 7,
                    hostDrawMs: 100
                },
                new Uint8Array([1, 2])
            )
        );
        env.advanceTime(90);
        env.fireIntervals();

        expect(keyframeRequests).toEqual([
            {
                frameId: 7,
                reason: 'reassembly-timeout',
                sessionId: 's-unordered',
                type: 'STREAM_KEYFRAME'
            }
        ]);

        // Initial avcC DESC (1080p L4.2) + keyframe -> configures decoder with exact codec string.
        const desc1080 = new Uint8Array([0x01, 0x64, 0x00, 0x2a]);

        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: DHWC_FLAG.DESC,
                    frameId: 0,
                    hostDrawMs: 101
                },
                desc1080
            )
        );
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: DHWC_FLAG.KEY,
                    frameId: 10,
                    hostDrawMs: 102
                },
                new Uint8Array([0x65, 0x01])
            )
        );
        await flush();

        const firstDecoder = env.decoders[0];

        expect(firstDecoder?.configs[0]?.codec).toBe('avc1.64002a');
        expect(firstDecoder?.resetCount()).toBe(0);

        // Identical repeated DESC is a zero-stall no-op.
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: DHWC_FLAG.DESC,
                    frameId: 11,
                    hostDrawMs: 103
                },
                new Uint8Array([0x01, 0x64, 0x00, 0x2a])
            )
        );
        expect(firstDecoder?.resetCount()).toBe(0);

        // Queue a pending rAF frame and send a changed 4K DESC -> closes pending frame & calls reset().
        const pendingFrame = createFakeVideoFrame(10 * 16_667, 1920, 1080);

        firstDecoder?.emitOutput(pendingFrame);
        expect(pendingFrame.closedCount()).toBe(0);

        firstDecoder?.setResetThrows(true);
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: DHWC_FLAG.DESC,
                    frameId: 12,
                    hostDrawMs: 104
                },
                new Uint8Array([0x01, 0x64, 0x00, 0x34])
            )
        );
        expect(pendingFrame.closedCount()).toBe(1);
        expect(firstDecoder?.resetCount()).toBe(1);

        // New keyframe reconfigures at 4K60 Level 5.2 (avc1.640034) with reset timestamp anchor = 0.
        remoteVideoUDc.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: DHWC_FLAG.KEY,
                    frameId: 13,
                    hostDrawMs: 105
                },
                new Uint8Array([0x65, 0x02])
            )
        );
        await flush();
        expect(firstDecoder?.configs[1]?.codec).toBe('avc1.640034');
        expect(env.encodedVideoChunks[1]?.timestamp).toBe(0);

        // Self-healing recovery: first decoder error spawns decoder #2, closes old decoder and emits STREAM_KEYFRAME.
        env.advanceTime(300);
        firstDecoder?.emitError(new Error('corrupt unordered packet'));
        expect(firstDecoder?.closedCount()).toBe(1);
        expect(env.decoders).toHaveLength(2);
        expect(keyframeRequests.slice(-1)[0]).toEqual({
            frameId: null,
            reason: 'decoder-error',
            sessionId: 's-unordered',
            type: 'STREAM_KEYFRAME'
        });

        // Stale output/error from replaced decoder #1 is safely closed/ignored.
        const staleFrame = createFakeVideoFrame(0, 3840, 2160);

        firstDecoder?.emitOutput(staleFrame);
        firstDecoder?.emitError(new Error('stale error'));
        expect(staleFrame.closedCount()).toBe(1);
        expect(env.decoders).toHaveLength(2);

        // Recovered decoder #2 configures with reset timestamp anchor = 0 and renders a 4K frame.
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: DHWC_FLAG.KEY,
                    frameId: 14,
                    hostDrawMs: 106
                },
                new Uint8Array([0x65, 0x03])
            )
        );
        await flush();
        expect(env.encodedVideoChunks[2]?.timestamp).toBe(0);

        const recoveredFrame = createFakeVideoFrame(0, 3840, 2160);

        stage.setPlaybackQuality({
            droppedVideoFrames: 2,
            totalVideoFrames: 60
        });
        env.decoders[1]?.emitOutput(recoveredFrame);
        env.fireRaf();
        expect(recoveredFrame.closedCount()).toBe(1);

        // Saturated MSTG writer drop is rolled into WebCodecsDcMetrics.framesDropped.
        env.mstgGenerators[0]?.setDesiredSize(0);

        const droppedMstgFrame = createFakeVideoFrame(16_667, 3840, 2160);

        env.decoders[1]?.emitOutput(droppedMstgFrame);
        env.fireRaf();
        expect(droppedMstgFrame.closedCount()).toBe(1);

        const metrics = await started.session.getMetrics();

        expect(metrics.state).not.toBe('failed');
        expect(metrics.metrics).toMatchObject({
            frameHeight: 2160,
            framesDropped: 2,
            frameWidth: 3840,
            keyframeRequests: 2,
            render: 'mstg',
            unorderedVideo: true,
            videoPlaybackDropped: 2,
            videoPlaybackTotal: 60
        });
        expect(env.mstgGenerators[0]?.written).toHaveLength(1);

        // Verify stop closes any remaining pending rAF frame on stop.
        const stopPendingFrame = createFakeVideoFrame(15 * 16_667, 3840, 2160);

        env.decoders[1]?.emitOutput(stopPendingFrame);
        started.session.stop();
        expect(stopPendingFrame.closedCount()).toBe(1);
    });

    test('aborts stale in-flight isConfigSupported when a newer DESC supersedes it', async () => {
        const resolvers: ((v: { supported: boolean }) => void)[] = [];
        const env = createFakeStreamEnv({
            isConfigSupported: async () =>
                new Promise((resolve) => {
                    resolvers.push(resolve);
                })
        });
        const stage = createFakeStage();
        const started = await startWebCodecsDcSession(env.scope, stage.port, {
            audio: false,
            audioRender: 'auto',
            dcAudio: false,
            frameKeepalive: false,
            hintMs: null,
            mode: 'webcodecs-dc',
            onHealth: () => undefined,
            onIceCandidate: () => undefined,
            onKeyframeRequest: () => undefined,
            onRendering: () => undefined,
            present: 'immediate',
            render: '2d',
            sessionId: 's-gen',
            unorderedVideo: false,
            videoSyncDelayMs: 0
        });
        const videoDc = env.pcs[0]?.channels.find((ch) => ch.label === 'video');

        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: DHWC_FLAG.DESC,
                    frameId: 0,
                    hostDrawMs: 1
                },
                new Uint8Array([0x01, 0x64, 0x00, 0x2a])
            )
        );
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: DHWC_FLAG.KEY,
                    frameId: 1,
                    hostDrawMs: 2
                },
                new Uint8Array([1])
            )
        );
        // Newer DESC arrives while gen 1 isConfigSupported is still pending.
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: DHWC_FLAG.DESC,
                    frameId: 2,
                    hostDrawMs: 3
                },
                new Uint8Array([0x01, 0x64, 0x00, 0x34])
            )
        );
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: DHWC_FLAG.KEY,
                    frameId: 3,
                    hostDrawMs: 4
                },
                new Uint8Array([2])
            )
        );

        // Resolve stale gen 1 first, then gen 2.
        resolvers[0]?.({ supported: true });
        await flush();
        expect(env.decoders[0]?.configs).toHaveLength(0);

        resolvers[1]?.({ supported: true });
        await flush();
        expect(env.decoders[0]?.configs).toHaveLength(1);
        expect(env.decoders[0]?.configs[0]?.codec).toBe('avc1.640034');

        started.session.stop();
    });

    test('drops deltas once three frames have waited for a whole second, requests a decoder-backlog keyframe and recovers on the next keyframe', async () => {
        const glBundle = createFakeWebGl2();
        const stage = createFakeStage({
            canvasContext: (id) => (id === 'webgl2' ? glBundle.gl : null)
        });
        const keyframeRequests: StreamKeyframeOutgoing[] = [];
        const env = createFakeStreamEnv();
        const started = await startWebCodecsDcSession(env.scope, stage.port, {
            audio: false,
            audioRender: 'auto',
            dcAudio: false,
            frameKeepalive: false,
            hintMs: null,
            mode: 'webcodecs-dc',
            onHealth: () => undefined,
            onIceCandidate: () => undefined,
            onKeyframeRequest: (req) => {
                keyframeRequests.push(req);
            },
            onRendering: () => undefined,
            present: 'immediate',
            render: 'webgl2',
            sessionId: 's-backlog',
            unorderedVideo: false,
            videoSyncDelayMs: 0
        });
        const pc = env.pcs[0];
        const decoder = env.decoders[0];
        const videoDc = pc?.channels.find((ch) => ch.label === 'video');

        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: DHWC_FLAG.KEY,
                    frameId: 1,
                    hostDrawMs: 100
                },
                new Uint8Array([1])
            )
        );
        await flush();
        expect(decoder?.decodedChunks).toHaveLength(1);

        // Two that wait are no lag.
        decoder?.setDecodeQueueSize(2);
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: 0,
                    frameId: 2,
                    hostDrawMs: 116
                },
                new Uint8Array([2])
            )
        );
        expect(decoder?.decodedChunks).toHaveLength(2);
        expect(keyframeRequests).toHaveLength(0);

        // Three are one only after a second: until then a delta is decoded, and a late one drops silently.
        decoder?.setDecodeQueueSize(3);

        for (const frameId of [2, 3]) {
            videoDc?.emitMessage(
                encodeDhwcChunk(
                    {
                        chunkCount: 1,
                        chunkIdx: 0,
                        codec: DHWC_CODEC_ID.VP9,
                        flags: 0,
                        frameId,
                        hostDrawMs: 120
                    },
                    new Uint8Array([frameId])
                )
            );
        }

        expect(decoder?.decodedChunks).toHaveLength(3);
        expect(keyframeRequests).toHaveLength(0);

        // A second later the next one drops, breaks the chain and emits a decoder-backlog keyframe request.
        env.advanceTime(1000);
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: 0,
                    frameId: 4,
                    hostDrawMs: 133
                },
                new Uint8Array([4])
            )
        );
        expect(decoder?.decodedChunks).toHaveLength(3);
        expect(keyframeRequests).toEqual([
            {
                frameId: 4,
                reason: 'decoder-backlog',
                sessionId: 's-backlog',
                type: 'STREAM_KEYFRAME'
            }
        ]);

        // Also with fewer that wait, the next delta is dropped until a keyframe comes.
        decoder?.setDecodeQueueSize(1);
        env.advanceTime(300);
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: 0,
                    frameId: 5,
                    hostDrawMs: 150
                },
                new Uint8Array([5])
            )
        );
        expect(decoder?.decodedChunks).toHaveLength(3);
        expect(keyframeRequests).toHaveLength(2);
        expect(keyframeRequests[1]).toEqual({
            frameId: 5,
            reason: 'decoder-backlog',
            sessionId: 's-backlog',
            type: 'STREAM_KEYFRAME'
        });

        // A failing keyframe leaves the chain broken so dependent deltas stay dropped.
        decoder?.setDecodeThrows(true);
        env.advanceTime(300);
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: DHWC_FLAG.KEY,
                    frameId: 6,
                    hostDrawMs: 166
                },
                new Uint8Array([6])
            )
        );
        decoder?.setDecodeThrows(false);
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: 0,
                    frameId: 7,
                    hostDrawMs: 183
                },
                new Uint8Array([7])
            )
        );
        expect(decoder?.decodedChunks).toHaveLength(3);

        // A keyframe is decoded however many frames wait, and mends the chain.
        decoder?.setDecodeQueueSize(3);
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: DHWC_FLAG.KEY,
                    frameId: 8,
                    hostDrawMs: 200
                },
                new Uint8Array([8])
            )
        );
        expect(decoder?.decodedChunks).toHaveLength(4);

        // So is the delta after it.
        decoder?.setDecodeQueueSize(1);
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: 0,
                    frameId: 9,
                    hostDrawMs: 216
                },
                new Uint8Array([9])
            )
        );
        expect(decoder?.decodedChunks).toHaveLength(5);

        const metrics = await started.session.getMetrics();

        // The late 2, 4, 5, the one that waited when keyframe 6 came, 6 and 7.
        expect(metrics.metrics).toMatchObject({
            framesDropped: 6,
            keyframeRequests: 3,
            qMax: 3,
            render: 'webgl2'
        });

        started.session.stop();
    });

    test('replaces pendingDuringConfig on newer keyframe, preserves real monotonic timestamps and computes rolling 1s FPS', async () => {
        const supportHolder: {
            resolve: ((v: { supported: boolean }) => void) | null;
        } = { resolve: null };
        const env = createFakeStreamEnv({
            isConfigSupported: async () =>
                new Promise((resolve) => {
                    supportHolder.resolve = resolve;
                })
        });
        const stage = createFakeStage();
        const started = await startWebCodecsDcSession(env.scope, stage.port, {
            audio: false,
            audioRender: 'auto',
            dcAudio: false,
            frameKeepalive: false,
            hintMs: null,
            mode: 'webcodecs-dc',
            onHealth: () => undefined,
            onIceCandidate: () => undefined,
            onKeyframeRequest: () => undefined,
            onRendering: () => undefined,
            present: 'immediate',
            render: '2d',
            sessionId: 's-pacing',
            unorderedVideo: false,
            videoSyncDelayMs: 0
        });
        const videoDc = env.pcs[0]?.channels.find((ch) => ch.label === 'video');
        const decoder = env.decoders[0];

        // Queue keyframe 1 + deltas 2, 3 while configuring.
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: DHWC_FLAG.KEY,
                    frameId: 1,
                    hostDrawMs: 1000
                },
                new Uint8Array([1])
            )
        );
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: 0,
                    frameId: 2,
                    hostDrawMs: 1016
                },
                new Uint8Array([2])
            )
        );
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: 0,
                    frameId: 3,
                    hostDrawMs: 1033
                },
                new Uint8Array([3])
            )
        );

        // Newer keyframe 4 replaces all 3 queued frames (framesDropped += 3).
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: DHWC_FLAG.KEY,
                    frameId: 4,
                    hostDrawMs: 1050
                },
                new Uint8Array([4])
            )
        );

        // Deltas 5 to 8 wait behind keyframe 4.
        for (let idx = 5; idx <= 8; idx += 1) {
            videoDc?.emitMessage(
                encodeDhwcChunk(
                    {
                        chunkCount: 1,
                        chunkIdx: 0,
                        codec: DHWC_CODEC_ID.VP9,
                        flags: 0,
                        frameId: idx,
                        hostDrawMs: 1050 + (idx - 4) * 16.667
                    },
                    new Uint8Array([idx])
                )
            );
        }

        supportHolder.resolve?.({ supported: true });
        await flush();

        expect(
            env.encodedVideoChunks.map(({ data, timestamp }) => [
                data[0],
                timestamp
            ])
        ).toEqual([
            [4, 0],
            [5, 16_667],
            [6, 33_334],
            [7, 50_001],
            [8, 66_668]
        ]);

        // 500 ms loading pause preserves real inter-frame interval, and invalid negative hostDrawMs falls back.
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: DHWC_FLAG.KEY,
                    frameId: 9,
                    hostDrawMs: 1600
                },
                new Uint8Array([9])
            )
        );
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: 0,
                    frameId: 10,
                    hostDrawMs: -1
                },
                new Uint8Array([10])
            )
        );
        expect(env.encodedVideoChunks[5]?.timestamp).toBe(550_000);
        expect(env.encodedVideoChunks[6]?.timestamp).toBe(566_667);

        // Slow startup (10 FPS for 500 ms) followed by steady 60 FPS rolls cleanly to 60.0.
        for (let idx = 0; idx < 5; idx += 1) {
            env.advanceTime(100);
            decoder?.emitOutput(
                createFakeVideoFrame(idx * 100_000, 1920, 1080)
            );
        }

        for (let idx = 0; idx < 90; idx += 1) {
            env.advanceTime(1000 / 60);
            decoder?.emitOutput(
                createFakeVideoFrame(500_000 + idx * 16_667, 1920, 1080)
            );
        }

        const metrics = await started.session.getMetrics();

        expect(metrics.metrics).toMatchObject({
            fps: 60,
            framesDropped: 3
        });

        started.session.stop();
    });

    test('resetVideoPipeline clears and counts pendingDuringConfig and resets waitingSinceMs on DESC change, decoder error and stop', async () => {
        const resolvers: ((v: { supported: boolean }) => void)[] = [];
        const env = createFakeStreamEnv({
            isConfigSupported: async () =>
                new Promise((resolve) => {
                    resolvers.push(resolve);
                })
        });
        const stage = createFakeStage();
        const keyframeRequests: StreamKeyframeOutgoing[] = [];
        const started = await startWebCodecsDcSession(env.scope, stage.port, {
            audio: false,
            audioRender: 'auto',
            dcAudio: false,
            frameKeepalive: false,
            hintMs: null,
            mode: 'webcodecs-dc',
            onHealth: () => undefined,
            onIceCandidate: () => undefined,
            onKeyframeRequest: (req) => {
                keyframeRequests.push(req);
            },
            onRendering: () => undefined,
            present: 'immediate',
            render: '2d',
            sessionId: 's-reset-pending',
            unorderedVideo: false,
            videoSyncDelayMs: 0
        });
        const videoDc = env.pcs[0]?.channels.find((ch) => ch.label === 'video');

        // Send initial DESC + keyframe + 4 deltas while configuring so waitingSinceMs is armed.
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: DHWC_FLAG.DESC,
                    frameId: 0,
                    hostDrawMs: 100
                },
                new Uint8Array([0x01, 0x64, 0x00, 0x2a])
            )
        );
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: DHWC_FLAG.KEY,
                    frameId: 1,
                    hostDrawMs: 116
                },
                new Uint8Array([1])
            )
        );

        for (let frameId = 2; frameId <= 5; frameId += 1) {
            videoDc?.emitMessage(
                encodeDhwcChunk(
                    {
                        chunkCount: 1,
                        chunkIdx: 0,
                        codec: DHWC_CODEC_ID.H264_AVCC,
                        flags: 0,
                        frameId,
                        hostDrawMs: 100 + frameId * 16
                    },
                    new Uint8Array([frameId])
                )
            );
        }

        // Changed DESC triggers resetVideoPipeline: all 5 pending frames must be dropped and counted, and waitingSinceMs cleared.
        env.advanceTime(1200);
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: DHWC_FLAG.DESC,
                    frameId: 6,
                    hostDrawMs: 200
                },
                new Uint8Array([0x01, 0x64, 0x00, 0x34])
            )
        );

        const afterDescReset = await started.session.getMetrics();

        expect(afterDescReset.metrics).toMatchObject({ framesDropped: 5 });

        // Next keyframe + 4 deltas must NOT falsely trigger lags() from stale waitingSinceMs.
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: DHWC_FLAG.KEY,
                    frameId: 7,
                    hostDrawMs: 216
                },
                new Uint8Array([7])
            )
        );

        for (let frameId = 8; frameId <= 11; frameId += 1) {
            videoDc?.emitMessage(
                encodeDhwcChunk(
                    {
                        chunkCount: 1,
                        chunkIdx: 0,
                        codec: DHWC_CODEC_ID.H264_AVCC,
                        flags: 0,
                        frameId,
                        hostDrawMs: 216 + (frameId - 7) * 16
                    },
                    new Uint8Array([frameId])
                )
            );
        }

        expect(keyframeRequests).toEqual([]);

        // Decoder error while configuring also drops and counts the 5 pending frames.
        env.decoders[0]?.emitError(new Error('mid-config error'));
        expect((await started.session.getMetrics()).metrics).toMatchObject({
            framesDropped: 10
        });

        // Stop while configuring drops pending references cleanly without throwing.
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: DHWC_FLAG.KEY,
                    frameId: 12,
                    hostDrawMs: 300
                },
                new Uint8Array([12])
            )
        );
        started.session.stop();
        resolvers.forEach((resolve) => {
            resolve({ supported: true });
        });
        await flush();
        expect(env.decoders[1]?.configs).toEqual([]);
    });
});
