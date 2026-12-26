import { describe, expect, test } from 'vitest';
import type {
    StreamEnginePort,
    StreamIceInput,
    StreamMetricsSnapshot,
    StreamOfferResult,
    StreamStartRequest
} from '../../stream/types';
import { createLazyStreamEngine } from '../lazyStreamEngine';
import { flush } from './receiver.helpers';

const REQUEST: StreamStartRequest = {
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
};

const LIVE_METRICS: StreamMetricsSnapshot = Object.freeze({
    metrics: null,
    mode: 'webrtc-media',
    sessionId: 's-1',
    state: 'connected'
});

const ICE: StreamIceInput = {
    candidate: 'candidate:1',
    sdpMid: '0',
    sdpMLineIndex: 0
};

/**
 * Create a stream engine fake that logs every call.
 * @returns Engine port and its ordered call log.
 */
function recordingEngine(): {
    readonly calls: string[];
    readonly engine: StreamEnginePort;
} {
    const calls: string[] = [];

    return {
        calls,
        engine: {
            addIceCandidate: async (sessionId, candidate): Promise<void> => {
                calls.push(`ice:${sessionId}:${String(candidate.candidate)}`);

                return Promise.resolve();
            },
            applyAnswer: async (sessionId, sdp): Promise<void> => {
                calls.push(`answer:${sessionId}:${sdp}`);

                return Promise.resolve();
            },
            getMetrics: async (): Promise<StreamMetricsSnapshot> => {
                calls.push('metrics');

                return Promise.resolve(LIVE_METRICS);
            },
            setSyncDelay: (videoSyncDelayMs): void => {
                calls.push(`sync:${videoSyncDelayMs}`);
            },
            start: async (request): Promise<StreamOfferResult> => {
                calls.push(`start:${request.sessionId}`);

                return Promise.resolve({
                    sdp: 'offer',
                    sessionId: request.sessionId
                });
            },
            stop: (): void => {
                calls.push('stop');
            }
        }
    };
}

/**
 * Create a manually settled engine load.
 * @returns Loader, resolve/reject controls and the load count.
 */
function controlledLoad(): {
    readonly load: () => Promise<StreamEnginePort>;
    readonly loads: () => number;
    readonly reject: (error: Error) => void;
    readonly resolve: (engine: StreamEnginePort) => void;
} {
    const pending: {
        reject: (error: Error) => void;
        resolve: (engine: StreamEnginePort) => void;
    }[] = [];

    return {
        load: async () =>
            new Promise<StreamEnginePort>((resolve, reject) => {
                pending.push({ reject, resolve });
            }),
        loads: () => pending.length,
        reject: (error): void => {
            pending[pending.length - 1]?.reject(error);
        },
        resolve: (engine): void => {
            pending[pending.length - 1]?.resolve(engine);
        }
    };
}

describe('createLazyStreamEngine', () => {
    test('reports idle metrics, refuses session calls and ignores a stop before any engine loads', async () => {
        const control = controlledLoad();
        const lazy = createLazyStreamEngine(control.load);
        const idle = await lazy.getMetrics();

        expect(idle).toEqual({
            metrics: null,
            mode: null,
            sessionId: null,
            state: 'idle'
        });
        expect(Object.isFrozen(idle)).toBe(true);
        await expect(lazy.addIceCandidate('s-1', ICE)).rejects.toThrow(
            'unknown or inactive stream session'
        );
        await expect(lazy.applyAnswer('s-1', 'answer')).rejects.toThrow(
            'unknown or inactive stream session'
        );
        expect(() => {
            lazy.setSyncDelay(40);
        }).toThrow('unknown or inactive stream session');
        lazy.stop();
        expect(control.loads()).toBe(0);
    });

    test('loads the engine on the first start and then delegates every call to it', async () => {
        const control = controlledLoad();
        const { calls, engine } = recordingEngine();
        const lazy = createLazyStreamEngine(control.load);
        const started = lazy.start(REQUEST);

        await expect(lazy.getMetrics()).resolves.toMatchObject({
            state: 'idle'
        });
        control.resolve(engine);
        await expect(started).resolves.toEqual({
            sdp: 'offer',
            sessionId: 's-1'
        });
        await flush();
        await expect(
            lazy.start({ ...REQUEST, sessionId: 's-2' })
        ).resolves.toEqual({ sdp: 'offer', sessionId: 's-2' });
        await lazy.addIceCandidate('s-2', ICE);
        await lazy.applyAnswer('s-2', 'answer');
        lazy.setSyncDelay(25);
        await expect(lazy.getMetrics()).resolves.toBe(LIVE_METRICS);
        lazy.stop();
        expect(calls).toEqual([
            'start:s-1',
            'start:s-2',
            'ice:s-2:candidate:1',
            'answer:s-2:answer',
            'sync:25',
            'metrics',
            'stop'
        ]);
        expect(control.loads()).toBe(1);
    });

    test('rejects a start superseded by a newer start or a stop while the engine loads', async () => {
        const control = controlledLoad();
        const { calls, engine } = recordingEngine();
        const lazy = createLazyStreamEngine(control.load);
        const first = lazy.start(REQUEST);
        const second = lazy.start({ ...REQUEST, sessionId: 's-2' });

        control.resolve(engine);
        await expect(first).rejects.toThrow('stream start superseded');
        await expect(second).resolves.toEqual({
            sdp: 'offer',
            sessionId: 's-2'
        });
        expect(control.loads()).toBe(1);

        const control2 = controlledLoad();
        const lazy2 = createLazyStreamEngine(control2.load);
        const stopped = lazy2.start(REQUEST);

        lazy2.stop();
        control2.resolve(recordingEngine().engine);
        await expect(stopped).rejects.toThrow('stream start superseded');
        expect(calls).toEqual(['start:s-2']);
    });

    test('retries the engine load after a failed load', async () => {
        const control = controlledLoad();
        const { engine } = recordingEngine();
        const lazy = createLazyStreamEngine(control.load);
        const failed = lazy.start(REQUEST);

        control.reject(new Error('chunk load failed'));
        await expect(failed).rejects.toThrow('chunk load failed');
        await flush();

        const retried = lazy.start(REQUEST);

        expect(control.loads()).toBe(2);
        control.resolve(engine);
        await expect(retried).resolves.toEqual({
            sdp: 'offer',
            sessionId: 's-1'
        });
    });
});
