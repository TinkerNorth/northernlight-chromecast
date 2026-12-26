// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { StreamMode, StreamRenderMode } from '../../domain/protocol';
import {
    createFakeStreamEnv,
    createFakeWebGpu,
    type FakeStreamEnv,
    type FakeStreamEnvOptions
} from '../../test/fakeStreamScope';
import { createDomStreamStage } from '../stage';
import { createStreamEngine } from '../streamEngine';
import type {
    StreamEnginePort,
    StreamScope,
    StreamStartRequest
} from '../types';

let stageElement: HTMLElement;

beforeEach(() => {
    stageElement = document.createElement('div');
    stageElement.hidden = true;
    document.body.replaceChildren(stageElement);
    vi.spyOn(HTMLMediaElement.prototype, 'srcObject', 'set').mockImplementation(
        () => undefined
    );
});

afterEach(() => {
    vi.restoreAllMocks();
});

/**
 * Create an engine on a real stage element.
 * @param options - Fake browser options.
 * @param scope - Browser scope to use instead of the fake browser's own.
 * @returns The engine and its fake browser.
 */
function setUp(
    options: FakeStreamEnvOptions = {},
    scope?: StreamScope
): {
    readonly engine: StreamEnginePort;
    readonly env: FakeStreamEnv;
} {
    const env = createFakeStreamEnv(options);

    return {
        engine: createStreamEngine(
            scope ?? env.scope,
            createDomStreamStage(document, stageElement)
        ),
        env
    };
}

/**
 * Build a start request.
 * @param sessionId - Session id.
 * @param mode - Stream mode.
 * @param render - Renderer.
 * @returns The request.
 */
function request(
    sessionId: string,
    mode: StreamMode,
    render: StreamRenderMode
): StreamStartRequest {
    return {
        audio: true,
        audioRender: 'auto',
        dcAudio: false,
        frameKeepalive: false,
        hintMs: null,
        mode,
        onHealth: () => undefined,
        onIceCandidate: () => undefined,
        onKeyframeRequest: () => undefined,
        onRendering: () => undefined,
        present: 'immediate',
        render,
        sessionId,
        unorderedVideo: false,
        videoSyncDelayMs: 0
    };
}

/**
 * Make a peer connection class whose first instance has an offer that stays
 * pending until the test fails it.
 * @param env - Fake browser.
 * @param onPending - Receives what fails the pending offer.
 * @returns The constructor.
 */
function firstOfferPending(
    env: FakeStreamEnv,
    onPending: (fail: (error: Error) => void) => void
): unknown {
    const { RTCPeerConnection: Peer } = env.scope;

    if (typeof Peer !== 'function') {
        throw new TypeError('the fake browser has no peer connection');
    }

    return function create(config: unknown): unknown {
        const pc: unknown = Reflect.construct(Peer, [config]);

        if (env.pcs.length === 1) {
            Reflect.set(
                Object(pc),
                'createOffer',
                async () =>
                    new Promise((_resolve, reject) => {
                        onPending(reject);
                    })
            );
        }

        return pc;
    };
}

/**
 * Read the picture elements on the stage.
 * @returns Every mounted video and canvas, in order.
 */
function surfaces(): readonly Element[] {
    return [...stageElement.querySelectorAll('.streamSurface')];
}

/**
 * Expect one picture on a visible stage, then an empty and hidden one after a
 * stop.
 * @param engine - Engine whose newest session is live.
 */
function expectOnlyNewest(engine: StreamEnginePort): void {
    expect(surfaces()).toHaveLength(1);
    expect(stageElement.hidden).toBe(false);
    engine.stop();
    expect(stageElement.childElementCount).toBe(0);
    expect(stageElement.hidden).toBe(true);
}

describe('the stage under overlapping starts', () => {
    test.each([
        ['webrtc-media', 'video'],
        ['webcodecs-dc', 'mstg']
    ] as const)(
        'keeps the newer %s session on screen when the superseded one ends',
        async (mode, render) => {
            const { engine, env } = setUp();
            const first = engine.start(request('s-1', mode, render));
            const second = engine.start(request('s-2', mode, render));

            await expect(first).rejects.toThrow('stream start superseded');
            await expect(second).resolves.toMatchObject({ sessionId: 's-2' });
            expect(env.pcs[0]?.closed()).toBe(true);
            expect(env.pcs[1]?.closed()).toBe(false);
            expectOnlyNewest(engine);
        }
    );

    test.each([
        ['webrtc-media', 'video'],
        ['webcodecs-dc', 'mstg']
    ] as const)(
        'keeps the newer %s session on screen when the one before it was stopped mid-start',
        async (mode, render) => {
            const { engine } = setUp();
            const first = engine.start(request('s-1', mode, render));

            engine.stop();

            const second = engine.start(request('s-2', mode, render));

            await expect(first).rejects.toThrow('stream start superseded');
            await expect(second).resolves.toMatchObject({ sessionId: 's-2' });
            expectOnlyNewest(engine);
        }
    );

    test.each([
        ['webrtc-media', 'video'],
        ['webcodecs-dc', 'mstg']
    ] as const)(
        'keeps the newer %s session on screen when an older start fails late',
        async (mode, render) => {
            const holder: { fail: ((error: Error) => void) | null } = {
                fail: null
            };
            const env = createFakeStreamEnv();
            const { engine } = setUp(
                {},
                {
                    ...env.scope,
                    RTCPeerConnection: firstOfferPending(env, (fail) => {
                        holder.fail = fail;
                    })
                }
            );
            const first = engine.start(request('s-1', mode, render));

            await vi.waitFor(() => {
                expect(holder.fail).not.toBeNull();
            });
            await expect(
                engine.start(request('s-2', mode, render))
            ).resolves.toMatchObject({ sessionId: 's-2' });

            holder.fail?.(new Error('offer failed'));
            await expect(first).rejects.toThrow('offer failed');
            expectOnlyNewest(engine);
        }
    );

    test('keeps the newer session on screen when a superseded start mounts after it', async () => {
        const gpu = createFakeWebGpu();
        const holder: { grant: ((adapter: unknown) => void) | null } = {
            grant: null
        };
        const { engine } = setUp({
            gpu: {
                getPreferredCanvasFormat: () => 'bgra8unorm',
                requestAdapter: async () =>
                    new Promise((resolve) => {
                        holder.grant = resolve;
                    })
            }
        });

        Reflect.set(
            HTMLCanvasElement.prototype,
            'getContext',
            () => gpu.context
        );

        const first = engine.start(request('s-1', 'webcodecs-dc', 'webgpu'));

        await expect(
            engine.start(request('s-2', 'webrtc-media', 'video'))
        ).resolves.toMatchObject({ sessionId: 's-2' });

        const [picture] = surfaces();

        holder.grant?.(gpu.adapter);
        await expect(first).rejects.toThrow('stream start superseded');
        expect(surfaces()).toEqual([picture]);
        expectOnlyNewest(engine);
    });
});
