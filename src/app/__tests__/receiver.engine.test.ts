import { describe, expect, test } from 'vitest';
import { DHWC_FLAG, encodeDhwcChunk } from '../../domain/dhwc';
import { chooseScreenWords } from '../../domain/words';
import { createStreamEngine } from '../../stream/streamEngine';
import {
    createFakeCastRuntime,
    createFakeOverlayRenderer,
    createFakeRenderer,
    createFakeTimers
} from '../../test/fakes';
import {
    createFakeStage,
    createFakeStreamEnv,
    type FakePeerConnection,
    type FakeStreamEnv
} from '../../test/fakeStreamScope';
import { createLazyStreamEngine } from '../lazyStreamEngine';
import { createReceiver } from '../receiver';
import { createStreamHud } from '../streamHud';
import { flush, REPORT } from './receiver.helpers';

interface Running {
    readonly cast: ReturnType<typeof createFakeCastRuntime>;
    readonly env: FakeStreamEnv;
    readonly pc: FakePeerConnection;
}

/**
 * Start a webcodecs-dc stream on a receiver with the real stream engine.
 * @returns The Cast runtime, the browser and the stream's connection.
 */
async function startStream(): Promise<Running> {
    const cast = createFakeCastRuntime();
    const env = createFakeStreamEnv();
    const timers = createFakeTimers();
    const streamEngine = createLazyStreamEngine(async () =>
        Promise.resolve(createStreamEngine(env.scope, createFakeStage().port))
    );

    createReceiver({
        castRuntime: cast.port,
        display: null,
        hud: createStreamHud({
            now: () => 0,
            overlay: createFakeOverlayRenderer().overlay,
            streamEngine,
            timers: timers.port
        }),
        renderer: createFakeRenderer().renderer,
        runProbe: async () => Promise.resolve(REPORT),
        streamEngine,
        timers: timers.port,
        version: '0.1.0',
        words: chooseScreenWords(['en'])
    }).start();
    cast.emitReady(1);
    cast.deliver({
        data: { mode: 'webcodecs-dc', type: 'STREAM_START' },
        senderId: 'pc'
    });
    await flush();

    const [pc] = env.pcs;

    if (pc === undefined) {
        throw new Error('The stream has no connection');
    }

    return { cast, env, pc };
}

describe('a failure that ends a stream', () => {
    const FAILURES: readonly (readonly [string, (stream: Running) => void])[] =
        [
            [
                'unsupported',
                ({ pc }): void => {
                    pc.channels[0]?.emitMessage(
                        encodeDhwcChunk(
                            {
                                chunkCount: 1,
                                chunkIdx: 0,
                                codec: 99,
                                flags: DHWC_FLAG.KEY,
                                frameId: 1,
                                hostDrawMs: 0
                            },
                            Uint8Array.of(1)
                        )
                    );
                }
            ],
            [
                'decoder-failed',
                ({ env }): void => {
                    for (let index = 0; index < 6; index += 1) {
                        env.decoders[index]?.emitError(new Error('broken'));
                    }
                }
            ],
            [
                'connection-failed',
                ({ pc }): void => {
                    pc.setConnectionState('failed');
                    pc.onconnectionstatechange?.();
                }
            ]
        ];

    test.each(FAILURES)(
        'has taken the session down when what caused it returns: %s',
        async (reason, fail) => {
            const stream = await startStream();

            expect(stream.pc.closed()).toBe(false);
            fail(stream);
            expect(stream.pc.closed()).toBe(true);
            expect(stream.cast.broadcasts.slice(-1)).toMatchObject([
                { message: { stream: null, streamFailure: { reason } } }
            ]);
        }
    );
});
