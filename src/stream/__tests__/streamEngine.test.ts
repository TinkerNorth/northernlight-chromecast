import { describe, expect, test } from 'vitest';
import {
    createFakeStage,
    createFakeStreamEnv,
    createFakeWebGpu
} from '../../test/fakeStreamScope';
import { createStreamEngine } from '../streamEngine';

describe('createStreamEngine', () => {
    test('returns idle metrics before start, rejects stale sessions and runs both webrtc-media and webcodecs-dc', async () => {
        const env = createFakeStreamEnv();
        const stage = createFakeStage();
        const engine = createStreamEngine(env.scope, stage.port);

        expect(Object.isFrozen(engine)).toBe(true);
        expect(await engine.getMetrics()).toEqual({
            metrics: null,
            mode: null,
            sessionId: null,
            state: 'idle'
        });
        await expect(engine.applyAnswer('s-1', 'v=0')).rejects.toThrow(
            'unknown or inactive stream session'
        );
        await expect(
            engine.addIceCandidate('s-1', {
                candidate: null,
                sdpMid: null,
                sdpMLineIndex: null
            })
        ).rejects.toThrow('unknown or inactive stream session');
        expect(() => {
            engine.setSyncDelay(40);
        }).toThrow('unknown or inactive stream session');

        const offer1 = await engine.start({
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
        });

        expect(offer1.sessionId).toBe('s-1');
        engine.setSyncDelay(60);
        expect(env.pcs[0]?.transceivers[0]?.receiver.jitterBufferTarget).toBe(
            60
        );
        await engine.applyAnswer('s-1', 'v=0\r\n;answer');
        await engine.addIceCandidate('s-1', {
            candidate: null,
            sdpMid: null,
            sdpMLineIndex: null
        });
        await expect(engine.applyAnswer('s-other', 'v=0')).rejects.toThrow(
            'unknown or inactive stream session'
        );
        await expect(
            engine.addIceCandidate('s-other', {
                candidate: null,
                sdpMid: null,
                sdpMLineIndex: null
            })
        ).rejects.toThrow('unknown or inactive stream session');
        expect((await engine.getMetrics()).mode).toBe('webrtc-media');

        const offer2 = await engine.start({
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
            sessionId: 's-2',
            unorderedVideo: false,
            videoSyncDelayMs: 0
        });

        expect(offer2.sessionId).toBe('s-2');
        engine.setSyncDelay(25);
        expect(env.pcs[0]?.closed()).toBe(true);
        expect((await engine.getMetrics()).mode).toBe('webcodecs-dc');

        engine.stop();
        expect(env.pcs[1]?.closed()).toBe(true);
        expect(await engine.getMetrics()).toEqual({
            metrics: null,
            mode: null,
            sessionId: null,
            state: 'idle'
        });
    });

    test('stops newly constructed session when stop() supersedes an in-flight start()', async () => {
        const gpuBundle = createFakeWebGpu();
        const holder: {
            resolveAdapter:
                ((adapter: typeof gpuBundle.adapter) => void) | null;
        } = { resolveAdapter: null };
        const env = createFakeStreamEnv({
            gpu: {
                getPreferredCanvasFormat: () => 'bgra8unorm',
                requestAdapter: async () =>
                    new Promise((resolve) => {
                        holder.resolveAdapter = resolve;
                    })
            }
        });
        const stage = createFakeStage({
            canvasContext: () => gpuBundle.context
        });
        const engine = createStreamEngine(env.scope, stage.port);
        const startPromise = engine.start({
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
            render: 'webgpu',
            sessionId: 's-race',
            unorderedVideo: false,
            videoSyncDelayMs: 0
        });

        engine.stop();
        holder.resolveAdapter?.(gpuBundle.adapter);

        await expect(startPromise).rejects.toThrow('stream start superseded');
        expect(gpuBundle.destroyedCount()).toBe(1);
    });
});
