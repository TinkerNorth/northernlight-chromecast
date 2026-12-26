import { describe, expect, test } from 'vitest';
import { DISH_NAMESPACE } from '../../domain/protocol';
import {
    STREAM_STALL_FAIL_AFTER_MS,
    STREAM_START_TIMEOUT_MS
} from '../../domain/receiverState';
import { createDeferredProbe, flush, REPORT, setup } from './receiver.helpers';

type Rig = ReturnType<typeof setup>;

/**
 * Deliver a webcodecs-dc STREAM_START from sender s1 and let it settle.
 * @param rig - Receiver wired to fakes.
 * @param requestId - Correlation id of the start.
 * @returns A promise that resolves once the offer was answered.
 */
async function startStream(rig: Rig, requestId = 'start-1'): Promise<void> {
    rig.cast.deliver({
        data: { mode: 'webcodecs-dc', requestId, type: 'STREAM_START' },
        senderId: 's1'
    });
    await flush();
}

/**
 * Read the status senders were last told.
 * @param rig - Receiver wired to fakes.
 * @returns The last broadcast message.
 */
function lastBroadcast(rig: Rig): unknown {
    return rig.cast.broadcasts.slice(-1)[0]?.message;
}

describe('createReceiver status broadcasts', () => {
    test('tells every sender the status once Cast is ready and on every change after, never twice for the same status', async () => {
        const rig = setup();
        const { cast, screen, stream } = rig;

        expect(cast.broadcasts).toEqual([]);
        expect(cast.applicationStates).toEqual([]);

        cast.emitReady(1);

        expect(cast.broadcasts).toEqual([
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
                namespace: DISH_NAMESPACE
            }
        ]);
        expect(cast.applicationStates).toEqual(['']);

        cast.deliver({
            data: { requestId: 'p', type: 'PING' },
            senderId: 's1'
        });
        expect(cast.broadcasts).toHaveLength(1);

        await startStream(rig);
        expect(lastBroadcast(rig)).toEqual({
            display: { height: 1080, width: 1920 },
            phase: 'streaming',
            protocol: 1,
            requestId: null,
            stream: {
                captureStrategy: null,
                mode: 'webcodecs-dc',
                overlayMode: 'off',
                sessionId: 's-1',
                stage: 'starting'
            },
            streamFailure: null,
            type: 'STATUS',
            version: '0.1.0'
        });

        stream.starts[0]?.onRendering();
        expect(lastBroadcast(rig)).toMatchObject({
            stream: { sessionId: 's-1', stage: 'live' }
        });
        expect(screen.hiddenStates.slice(-1)).toEqual([true]);

        stream.starts[0]?.onHealth('stalled');
        stream.starts[0]?.onHealth('stalled');
        expect(lastBroadcast(rig)).toMatchObject({
            phase: 'streaming',
            stream: { stage: 'stalled' }
        });
        expect(screen.hiddenStates.slice(-1)).toEqual([false]);
        expect(screen.statuses.slice(-1)).toEqual(['Connection lost']);

        stream.starts[0]?.onHealth('live');
        expect(lastBroadcast(rig)).toMatchObject({ stream: { stage: 'live' } });
        expect(screen.hiddenStates.slice(-1)).toEqual([true]);

        cast.deliver({
            data: { requestId: 'stop-1', type: 'STREAM_STOP' },
            senderId: 's1'
        });
        expect(cast.stopCalls()).toBe(1);
        expect(cast.sent.slice(-1)[0]?.message).toEqual({
            display: { height: 1080, width: 1920 },
            phase: 'ready',
            protocol: 1,
            requestId: 'stop-1',
            stream: null,
            streamFailure: null,
            type: 'STATUS',
            version: '0.1.0'
        });
        expect(cast.broadcasts.map((entry) => entry.message)).toHaveLength(5);
        expect(
            cast.broadcasts.every((entry) => Object.isFrozen(entry.message))
        ).toBe(true);
        expect(cast.applicationStates).toEqual([
            '',
            'Starting…',
            '',
            'Connection lost',
            ''
        ]);
    });

    test('says nothing before Cast is ready, then the current status, and nothing after it stops', async () => {
        const rig = setup();
        const { cast, receiver, stream } = rig;

        await startStream(rig);
        expect(cast.broadcasts).toEqual([]);
        expect(cast.applicationStates).toEqual([]);

        cast.emitReady(1);
        expect(cast.broadcasts).toHaveLength(1);
        expect(lastBroadcast(rig)).toMatchObject({
            phase: 'streaming',
            stream: { stage: 'starting' }
        });

        receiver.shutdown();
        stream.starts[0]?.onRendering();
        stream.starts[0]?.onHealth('stalled');
        cast.emitReady(1);
        expect(cast.broadcasts).toHaveLength(1);
        expect(cast.applicationStates).toEqual(['Starting…']);
    });

    test('a probe changes the status senders read to probing and back', async () => {
        const probe = createDeferredProbe();
        const rig = setup({ runProbe: probe.runner });

        rig.cast.emitReady(1);
        rig.cast.deliver({
            data: { requestId: 'p1', type: 'PROBE' },
            senderId: 's1'
        });
        expect(lastBroadcast(rig)).toMatchObject({ phase: 'probing' });

        await flush();
        probe.emitSection('screen', { ok: true, value: 'ok' });
        expect(rig.cast.broadcasts).toHaveLength(2);

        probe.resolve(REPORT);
        await flush();
        expect(lastBroadcast(rig)).toMatchObject({ phase: 'ready' });
        expect(rig.cast.broadcasts).toHaveLength(3);
        expect(rig.cast.applicationStates).toEqual(['']);
    });

    test('a Cast runtime that throws while publishing does not stop the receiver', () => {
        const rig = setup({
            castOptions: { publishThrows: new Error('system not ready') }
        });

        expect(() => {
            rig.cast.emitReady(1);
        }).not.toThrow();

        rig.cast.deliver({
            data: { requestId: 'p', type: 'PING' },
            senderId: 's1'
        });
        expect(rig.cast.sent.slice(-1)[0]?.message).toMatchObject({
            phase: 'ready',
            requestId: 'p'
        });
    });
});

describe('createReceiver when the PC goes away', () => {
    test('a PC that vanished ends the stream with connection-failed, and the TV says so until the receiver closes', async () => {
        const rig = setup();

        rig.cast.emitReady(1);
        await startStream(rig);
        rig.stream.starts[0]?.onRendering();
        rig.cast.emitSenderDisconnected({
            reason: 'other',
            remainingSenders: 0,
            senderId: 's1'
        });

        expect(rig.stream.stopCalls()).toBe(1);
        expect(rig.screen.hiddenStates.slice(-1)).toEqual([false]);
        expect(rig.screen.statuses.slice(-1)).toEqual(['Connection lost']);
        expect(rig.cast.applicationStates.slice(-1)).toEqual([
            'Connection lost'
        ]);
        expect(lastBroadcast(rig)).toMatchObject({
            stream: null,
            streamFailure: { reason: 'connection-failed', sessionId: 's-1' }
        });

        rig.timers.fire(30_000);
        expect(rig.cast.stopCalls()).toBe(1);
        expect(rig.screen.statuses.slice(-1)).toEqual(['Connection lost']);
    });

    test('a PC that disconnected on purpose closes the receiver, also while another sender stays', async () => {
        const rig = setup();

        rig.cast.emitReady(2);
        await startStream(rig);
        rig.stream.starts[0]?.onRendering();
        rig.cast.emitSenderDisconnected({
            reason: 'requested',
            remainingSenders: 1,
            senderId: 's1'
        });

        expect(rig.stream.stopCalls()).toBe(1);
        expect(rig.cast.stopCalls()).toBe(1);
        expect(rig.timers.pending()).toBe(0);
        expect(rig.screen.statuses.slice(-1)).toEqual(['']);
    });
});

describe('createReceiver stream bounds', () => {
    test('bounds a starting stream at twelve seconds and names the timeout on the TV and to senders', async () => {
        const rig = setup();
        const { cast, screen, stream, timers } = rig;

        cast.emitReady(1);
        await startStream(rig);

        expect(STREAM_START_TIMEOUT_MS).toBe(12_000);
        expect(timers.pendingDelays()).toEqual([12_000]);

        timers.fire(12_000);

        expect(stream.stopCalls()).toBe(1);
        expect(timers.pendingDelays()).toEqual([30_000]);
        expect(screen.statuses.slice(-1)).toEqual(["Couldn't show the screen"]);
        expect(lastBroadcast(rig)).toEqual({
            display: { height: 1080, width: 1920 },
            phase: 'ready',
            protocol: 1,
            requestId: null,
            stream: null,
            streamFailure: {
                message: null,
                reason: 'start-timeout',
                sessionId: 's-1'
            },
            type: 'STATUS',
            version: '0.1.0'
        });

        cast.deliver({
            data: { requestId: 'p', type: 'PING' },
            senderId: 's2'
        });
        expect(cast.sent.slice(-1)[0]?.message).toMatchObject({
            requestId: 'p',
            streamFailure: { reason: 'start-timeout' }
        });

        cast.deliver({
            data: { requestId: 'ack', type: 'STREAM_STOP' },
            senderId: 's1'
        });
        expect(screen.statuses.slice(-1)).toEqual(["Couldn't show the screen"]);
        expect(cast.sent.slice(-1)[0]?.message).toMatchObject({
            requestId: 'ack',
            streamFailure: { reason: 'start-timeout' }
        });

        timers.fire(30_000);
        expect(cast.stopCalls()).toBe(1);
        expect(timers.pending()).toBe(0);
    });

    test('the first frame lifts the start bound, and a late start timer changes nothing', async () => {
        const rig = setup();

        rig.cast.emitReady(1);
        await startStream(rig);
        rig.stream.starts[0]?.onRendering();

        expect(rig.timers.pendingDelays()).toEqual([]);

        rig.timers.fireAll();
        expect(rig.stream.stopCalls()).toBe(0);
        expect(rig.screen.statuses.slice(-1)).toEqual(['']);
    });

    test('bounds a stall at fifteen seconds: resuming lifts the bound, exceeding it ends the stream', async () => {
        const rig = setup();
        const { screen, stream, timers } = rig;

        rig.cast.emitReady(1);
        await startStream(rig);
        stream.starts[0]?.onRendering();
        stream.starts[0]?.onHealth('stalled');

        expect(STREAM_STALL_FAIL_AFTER_MS).toBe(15_000);
        expect(timers.pendingDelays()).toEqual([15_000]);

        stream.starts[0]?.onHealth('live');
        expect(timers.pendingDelays()).toEqual([]);
        expect(stream.stopCalls()).toBe(0);

        stream.starts[0]?.onHealth('stalled');
        timers.fire(15_000);

        expect(stream.stopCalls()).toBe(1);
        expect(screen.statuses.slice(-1)).toEqual(['Connection lost']);
        expect(lastBroadcast(rig)).toMatchObject({
            phase: 'ready',
            stream: null,
            streamFailure: { reason: 'stall-timeout', sessionId: 's-1' }
        });
    });

    test('a failed connection or decoder ends the stream at once with its reason', async () => {
        const lost = setup();

        lost.cast.emitReady(1);
        await startStream(lost);
        lost.stream.starts[0]?.onRendering();
        lost.stream.starts[0]?.onHealth('connection-failed');

        expect(lost.stream.stopCalls()).toBe(1);
        expect(lost.screen.hiddenStates.slice(-1)).toEqual([false]);
        expect(lost.screen.statuses.slice(-1)).toEqual(['Connection lost']);
        expect(lastBroadcast(lost)).toMatchObject({
            streamFailure: { reason: 'connection-failed' }
        });

        const decoder = setup();

        decoder.cast.emitReady(1);
        await startStream(decoder);
        decoder.stream.starts[0]?.onHealth('decoder-failed');

        expect(decoder.stream.stopCalls()).toBe(1);
        expect(decoder.timers.pendingDelays()).toEqual([30_000]);
        expect(decoder.screen.statuses.slice(-1)).toEqual([
            "Couldn't show the screen"
        ]);
    });

    test('a codec this device cannot play ends the stream: the sender is told and the TV says its line', async () => {
        const rig = setup();

        rig.cast.emitReady(1);
        await startStream(rig);
        rig.stream.starts[0]?.onHealth('unsupported');

        expect(rig.stream.stopCalls()).toBe(1);
        expect(lastBroadcast(rig)).toMatchObject({
            stream: null,
            streamFailure: { reason: 'unsupported', sessionId: 's-1' }
        });
        expect(rig.screen.statuses.slice(-1)).toEqual([
            "Couldn't show the screen"
        ]);
    });

    test('a start this device cannot run is answered with code unsupported and named on the TV', async () => {
        const unsupported = new Error(
            'VideoDecoder is not supported on this device'
        );

        unsupported.name = 'NotSupportedError';

        const rig = setup({
            streamOptions: { onStart: async () => Promise.reject(unsupported) }
        });

        rig.cast.emitReady(1);
        await startStream(rig);

        expect(rig.cast.sent.map((entry) => entry.message)).toEqual([
            {
                code: 'unsupported',
                message: 'VideoDecoder is not supported on this device',
                requestId: 'start-1',
                type: 'ERROR'
            }
        ]);
        expect(rig.timers.pendingDelays()).toEqual([30_000]);
        expect(rig.screen.statuses.slice(-1)).toEqual([
            "Couldn't show the screen"
        ]);
        expect(lastBroadcast(rig)).toMatchObject({
            phase: 'ready',
            streamFailure: { reason: 'unsupported', sessionId: 's-1' }
        });
    });

    test('health reports and timers of a retired session are ignored', async () => {
        const rig = setup();

        rig.cast.emitReady(1);
        await startStream(rig, 'first');
        await startStream(rig, 'second');
        rig.stream.starts[1]?.onRendering();

        rig.stream.starts[0]?.onHealth('connection-failed');
        rig.stream.starts[0]?.onHealth('stalled');
        rig.stream.starts[0]?.onRendering();

        expect(rig.stream.stopCalls()).toBe(0);
        expect(rig.timers.pending()).toBe(0);
        expect(lastBroadcast(rig)).toMatchObject({
            stream: { sessionId: 's-2', stage: 'live' }
        });
    });
});

describe('createReceiver stale work', () => {
    test('the offer of a superseded start is dropped while its successor is active', async () => {
        const resolvers: (() => void)[] = [];
        const rig = setup({
            streamOptions: {
                onStart: async (request) =>
                    new Promise((resolve) => {
                        resolvers.push((): void => {
                            resolve({
                                sdp: `offer-${request.sessionId}`,
                                sessionId: request.sessionId
                            });
                        });
                    })
            }
        });

        rig.cast.emitReady(1);
        await startStream(rig, 'first');
        await startStream(rig, 'second');
        resolvers[1]?.();
        await flush();
        resolvers[0]?.();
        await flush();

        expect(rig.cast.sent.map((entry) => entry.message)).toEqual([
            {
                requestId: 'second',
                sdp: 'offer-s-2',
                sessionId: 's-2',
                type: 'STREAM_OFFER'
            }
        ]);
    });
});

describe('createReceiver and the frame path', () => {
    test('an event raised while a transition is running waits its turn: a first frame reported inside the engine start leaves no start bound armed', async () => {
        const rig = setup({
            streamOptions: {
                onStart: async (request) => {
                    request.onRendering();

                    return Promise.resolve({
                        sdp: 'v=0',
                        sessionId: request.sessionId
                    });
                }
            }
        });

        rig.cast.emitReady(1);
        await startStream(rig);

        expect(rig.timers.scheduledDelays).toEqual([12_000]);
        expect(rig.timers.pendingDelays()).toEqual([]);
        expect(rig.screen.hiddenStates.slice(-1)).toEqual([true]);
        expect(rig.cast.sent.map((entry) => entry.message.type)).toEqual([
            'STREAM_OFFER'
        ]);
    });

    test('ICE and keyframe relays reach the owner without moving the state machine', async () => {
        const rig = setup();
        const { cast, screen, stream, timers } = rig;

        cast.emitReady(1);
        await startStream(rig);
        stream.starts[0]?.onRendering();

        const before = {
            applicationStates: cast.applicationStates.length,
            broadcasts: cast.broadcasts.length,
            hidden: screen.hiddenStates.length,
            scheduled: timers.scheduledDelays.length,
            sent: cast.sent.length,
            statuses: screen.statuses.length
        };

        for (let frameId = 0; frameId < 200; frameId += 1) {
            stream.starts[0]?.onKeyframeRequest({
                frameId,
                reason: 'decoder-backlog',
                sessionId: 's-1',
                type: 'STREAM_KEYFRAME'
            });
        }

        stream.starts[0]?.onIceCandidate({
            candidate: null,
            sessionId: 's-1',
            type: 'STREAM_ICE'
        });

        expect(cast.sent).toHaveLength(before.sent + 201);
        expect(cast.sent.slice(-1)[0]?.senderId).toBe('s1');
        expect({
            applicationStates: cast.applicationStates.length,
            broadcasts: cast.broadcasts.length,
            hidden: screen.hiddenStates.length,
            scheduled: timers.scheduledDelays.length,
            sent: before.sent,
            statuses: screen.statuses.length
        }).toEqual(before);
    });
});
