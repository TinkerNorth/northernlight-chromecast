import { describe, expect, test } from 'vitest';
import type {
    CastCustomMessage,
    CastRuntimePort,
    CastSystemCallbacks
} from '../../cast/types';
import { DISH_NAMESPACE } from '../../domain/protocol';
import { chooseScreenWords } from '../../domain/words';
import {
    createFakeOverlayRenderer,
    createFakeRenderer,
    createFakeStreamEngine,
    createFakeTimers
} from '../../test/fakes';
import { createReceiver } from '../receiver';
import { createStreamHud } from '../streamHud';
import { REPORT, setup } from './receiver.helpers';

describe('createReceiver lifecycle', () => {
    test('returns a frozen receiver, registers listeners before start() and is idempotent on double start', () => {
        const { cast, receiver, screen } = setup({ autoStart: false });

        expect(Object.isFrozen(receiver)).toBe(true);

        receiver.start();
        receiver.start();

        expect(cast.calls).toEqual([
            'subscribeSystemEvents',
            'addCustomMessageListener',
            'start'
        ]);
        expect(cast.startedWith).toEqual([DISH_NAMESPACE]);
        expect(screen.statuses).toEqual(['']);

        cast.deliver(
            { data: { type: 'PING' }, senderId: 's1' },
            'urn:x-cast:other'
        );
        expect(cast.sent).toEqual([]);
    });

    test('does not start after shutdown and rolls back listeners when start fails', () => {
        const stoppedFirst = setup({ autoStart: false });

        stoppedFirst.receiver.shutdown();
        stoppedFirst.receiver.start();
        expect(stoppedFirst.cast.calls).toEqual([]);
        expect(stoppedFirst.cast.listenerCount()).toBe(0);

        const failing = setup({
            autoStart: false,
            castOptions: {
                onStart: (): never => {
                    throw new Error('caf start failed');
                }
            }
        });

        expect(() => {
            failing.receiver.start();
        }).toThrow('caf start failed');
        expect(failing.cast.listenerCount()).toBe(0);
        expect(failing.cast.stopCalls()).toBe(0);
    });

    test('answers PING and malformed messages with frozen outgoing payloads', () => {
        const { cast } = setup();

        cast.deliver({
            data: { requestId: 'p1', type: 'PING' },
            senderId: 's1'
        });
        cast.emitReady(1);
        cast.deliver({ data: { type: 'PING' }, senderId: 's1' });
        cast.deliver({
            data: { requestId: 'r9', type: 'PLAY' },
            senderId: 's2'
        });

        expect(cast.sent).toEqual([
            {
                message: {
                    display: { height: 1080, width: 1920 },
                    phase: 'starting',
                    protocol: 1,
                    requestId: 'p1',
                    stream: null,
                    streamFailure: null,
                    type: 'STATUS',
                    version: '0.1.0'
                },
                namespace: DISH_NAMESPACE,
                senderId: 's1'
            },
            {
                message: {
                    display: { height: 1080, width: 1920 },
                    phase: 'ready',
                    protocol: 1,
                    requestId: null,
                    stream: null,
                    streamFailure: null,
                    type: 'STATUS',
                    version: '0.1.0'
                },
                namespace: DISH_NAMESPACE,
                senderId: 's1'
            },
            {
                message: {
                    code: 'invalid-command',
                    message: 'unknown message type',
                    requestId: 'r9',
                    type: 'ERROR'
                },
                namespace: DISH_NAMESPACE,
                senderId: 's2'
            }
        ]);
        expect(cast.sent.every((entry) => Object.isFrozen(entry.message))).toBe(
            true
        );
    });

    test('isolates failing cleanups across shutdown, stopApplication and start errors and ignores late callbacks after stop', () => {
        const buildFailingCleanupCase = (
            onStart?: () => void
        ): {
            readonly callbacks: () => CastSystemCallbacks | null;
            readonly messageListener: () =>
                ((message: CastCustomMessage) => void) | null;
            readonly receiver: ReturnType<typeof createReceiver>;
            readonly screen: ReturnType<typeof createFakeRenderer>;
            readonly sent: unknown[];
            readonly stopCalls: () => number;
            readonly systemCleaned: () => number;
            readonly timers: ReturnType<typeof createFakeTimers>;
        } => {
            const screen = createFakeRenderer();
            const timers = createFakeTimers();
            const sent: unknown[] = [];
            let messageListener: ((message: CastCustomMessage) => void) | null =
                null;
            let stopCalls = 0;
            let systemCallbacks: CastSystemCallbacks | null = null;
            let systemCleaned = 0;
            const castRuntime: CastRuntimePort = {
                addCustomMessageListener: (_namespace, listener) => {
                    messageListener = listener;

                    return (): void => {
                        throw new Error('remove custom failed');
                    };
                },
                broadcastCustomMessage: (): void => undefined,
                sendCustomMessage: (_namespace, _senderId, message): void => {
                    sent.push(message);
                },
                setApplicationState: (): void => undefined,
                start: (): void => {
                    onStart?.();
                },
                stopApplication: (): void => {
                    stopCalls += 1;
                },
                subscribeSystemEvents: (callbacks) => {
                    systemCallbacks = callbacks;

                    return (): void => {
                        systemCleaned += 1;
                    };
                }
            };
            const stream = createFakeStreamEngine();
            const overlay = createFakeOverlayRenderer();
            const receiver = createReceiver({
                castRuntime,
                display: null,
                hud: createStreamHud({
                    now: () => 1000,
                    overlay: overlay.overlay,
                    streamEngine: stream.port,
                    timers: timers.port
                }),
                renderer: screen.renderer,
                runProbe: async () => Promise.resolve(REPORT),
                streamEngine: stream.port,
                timers: timers.port,
                version: '0.1.0',
                words: chooseScreenWords(['en'])
            });

            return {
                callbacks: () => systemCallbacks,
                messageListener: () => messageListener,
                receiver,
                screen,
                sent,
                stopCalls: () => stopCalls,
                systemCleaned: () => systemCleaned,
                timers
            };
        };

        const stopCase = buildFailingCleanupCase();

        stopCase.receiver.start();
        expect(() => {
            stopCase.messageListener()?.({
                data: { type: 'STOP' },
                senderId: 's1'
            });
        }).not.toThrow();
        expect(stopCase.systemCleaned()).toBe(1);
        expect(stopCase.stopCalls()).toBe(1);

        stopCase.messageListener()?.({
            data: { requestId: 'late-ping', type: 'PING' },
            senderId: 's1'
        });
        stopCase.callbacks()?.onReady(0);
        stopCase.callbacks()?.onSenderConnected();
        stopCase.callbacks()?.onSenderDisconnected({
            reason: 'requested',
            remainingSenders: 0,
            senderId: 's1'
        });

        expect(stopCase.sent).toEqual([]);
        expect(stopCase.screen.statuses).toEqual(['']);
        expect(stopCase.timers.pending()).toBe(0);
        expect(stopCase.stopCalls()).toBe(1);

        const startFailure = buildFailingCleanupCase((): never => {
            throw new Error('caf start failed');
        });

        expect(() => {
            startFailure.receiver.start();
        }).toThrow('caf start failed');
        expect(startFailure.systemCleaned()).toBe(1);
        expect(startFailure.stopCalls()).toBe(0);

        const shutdownCase = buildFailingCleanupCase();

        shutdownCase.receiver.start();
        expect(() => {
            shutdownCase.receiver.shutdown();
        }).not.toThrow();
        expect(shutdownCase.systemCleaned()).toBe(1);
        expect(shutdownCase.stopCalls()).toBe(0);
    });
});
