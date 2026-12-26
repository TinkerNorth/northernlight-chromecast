import { describe, expect, test } from 'vitest';
import { DHPP_KIND_PONG, encodeClockPacket } from '../../domain/dhpp';
import { DHWC_CODEC_ID, DHWC_FLAG, encodeDhwcChunk } from '../../domain/dhwc';
import {
    createFakeStage,
    createFakeStreamEnv,
    createFakeVideoFrame
} from '../../test/fakeStreamScope';
import { startWebCodecsDcSession } from '../webcodecsDcSession';
import { flush } from './webcodecsDcSession.helpers';

describe('startWebCodecsDcSession', () => {
    test('holds decoded frames in bounded delay FIFO when videoSyncDelayMs > 0, drains on rAF and flushes live on setSyncDelay(0)', async () => {
        const env = createFakeStreamEnv();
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
            sessionId: 's-delay',
            unorderedVideo: false,
            videoSyncDelayMs: 50
        });
        const pc = env.pcs[0];
        const videoDc = pc?.channels.find((ch) => ch.label === 'video');
        const clockDc = pc?.channels.find((ch) => ch.label === 'clock');
        const decoder = env.decoders[0];

        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: DHWC_FLAG.KEY,
                    frameId: 1,
                    hostDrawMs: 5000
                },
                new Uint8Array([1])
            )
        );
        await flush();

        // Without clockSync, targetPresentMs = decodeDoneMs (1000) + 50 = 1050.
        const f1 = createFakeVideoFrame(0, 1920, 1080);

        decoder?.emitOutput(f1);
        expect(stage.drawnFrames).toHaveLength(0);
        expect(f1.closedCount()).toBe(0);

        // rAF before targetPresentMs leaves frame queued.
        env.advanceTime(25);
        env.fireRaf();
        expect(stage.drawnFrames).toHaveLength(0);

        // rAF at targetPresentMs draws and closes frame.
        env.advanceTime(25);
        env.fireRaf();
        expect(stage.drawnFrames).toHaveLength(1);
        expect(f1.closedCount()).toBe(1);

        // Sync clock at now=1050 (clientMid=1049, offset=-4000 -> hostDrawMs 5000 maps to client 1000).
        clockDc?.emitMessage(
            encodeClockPacket({
                clientT0Ms: 1048,
                hostNowMs: 5049,
                kind: DHPP_KIND_PONG,
                seq: 1
            })
        );

        // Overdue frame (clientDrawMs 1000 + 50 = 1050 <= decodeDoneMs 1050) bypasses delay FIFO immediately.
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: 0,
                    frameId: 2,
                    hostDrawMs: 5000
                },
                new Uint8Array([2])
            )
        );

        const fOverdue = createFakeVideoFrame(1, 1920, 1080);

        decoder?.emitOutput(fOverdue);
        expect(stage.drawnFrames).toHaveLength(2);
        expect(fOverdue.closedCount()).toBe(1);

        // Queue 34 frames to exercise MAX_DELAYED_VIDEO_FRAMES (32) eviction (+2 drops) and multi-due rAF drain.
        const queued: ReturnType<typeof createFakeVideoFrame>[] = [];

        for (let idx = 0; idx < 34; idx += 1) {
            const frame = createFakeVideoFrame(900_000 + idx, 1920, 1080);

            queued.push(frame);
            decoder?.emitOutput(frame);
        }

        expect(queued[0]?.closedCount()).toBe(1);
        expect(queued[1]?.closedCount()).toBe(1);
        expect(queued[2]?.closedCount()).toBe(0);

        // Advance past targetPresentMs so all 32 queued frames are due: 31 superseded close, latest draws.
        env.advanceTime(60);
        env.fireRaf();
        expect(stage.drawnFrames).toHaveLength(3);
        expect(queued[2]?.closedCount()).toBe(1);
        expect(queued[33]?.closedCount()).toBe(1);

        // Queue 2 frames then dial setSyncDelay(0) live -> flushes immediately to latest and closes older.
        const fFlushOld = createFakeVideoFrame(800_000, 1920, 1080);
        const fFlushNew = createFakeVideoFrame(800_001, 1920, 1080);

        decoder?.emitOutput(fFlushOld);
        decoder?.emitOutput(fFlushNew);
        expect(stage.drawnFrames).toHaveLength(3);

        started.session.setSyncDelay(0);
        expect(stage.drawnFrames).toHaveLength(4);
        expect(fFlushOld.closedCount()).toBe(1);
        expect(fFlushNew.closedCount()).toBe(1);

        // Re-enable delay, queue a frame and verify stop() closes it cleanly.
        started.session.setSyncDelay(40);

        const fOnStop = createFakeVideoFrame(800_002, 1920, 1080);

        decoder?.emitOutput(fOnStop);
        expect(fOnStop.closedCount()).toBe(0);

        const metrics = await started.session.getMetrics();

        expect(metrics.metrics).toMatchObject({
            framesDropped: 34
        });

        started.session.stop();
        started.session.setSyncDelay(20);
        expect(fOnStop.closedCount()).toBe(1);
    });
});
