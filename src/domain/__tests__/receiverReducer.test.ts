import { describe, expect, test } from 'vitest';
import type { IncomingCommand, StreamHealth } from '../protocol';
import { reduceReceiver } from '../receiverReducer';
import {
    INITIAL_RECEIVER_STATE,
    MAX_PROBE_WAITERS,
    STREAM_STALL_FAIL_AFTER_MS,
    STREAM_START_TIMEOUT_MS,
    type ReceiverEffect,
    type ReceiverEvent,
    type ReceiverState
} from '../receiverState';
import { SENDER_GRACE_MS } from '../senderPresence';
import {
    HEALTHY_REPORT,
    liveState,
    readyState,
    received,
    run,
    stalledState,
    START_COMMAND,
    startingState
} from './receiverMachine.helpers';

const ARM_LEAVE: ReceiverEffect = {
    delayMs: 30_000,
    event: { type: 'LeaveGraceElapsed' },
    timer: 'leave',
    type: 'ArmTimer'
};

const CLEAR_LEAVE: ReceiverEffect = { timer: 'leave', type: 'ClearTimer' };

const STOP_STREAM: readonly ReceiverEffect[] = [
    { type: 'StopOverlay' },
    { timer: 'stall', type: 'ClearTimer' },
    { timer: 'start', type: 'ClearTimer' },
    { type: 'StopStream' }
];

const HEALTHS: readonly StreamHealth[] = [
    'connection-failed',
    'decoder-failed',
    'live',
    'stalled',
    'start-failed',
    'unsupported'
];

const COMMANDS: readonly IncomingCommand[] = [
    { requestId: 'c1', type: 'PING' },
    { requestId: 'c2', type: 'PROBE' },
    { reason: null, requestId: null, type: 'STOP' },
    { reason: 'failed', requestId: null, type: 'STOP' },
    { requestId: 'c4', type: 'STREAM_STATS' },
    { requestId: 'c5', type: 'STREAM_STOP' },
    START_COMMAND,
    { requestId: 'c7', sdp: 'v=0', sessionId: 's-1', type: 'STREAM_ANSWER' },
    {
        candidate: null,
        requestId: 'c8',
        sdpMid: null,
        sdpMLineIndex: null,
        sessionId: 's-1',
        type: 'STREAM_ICE'
    },
    { requestId: 'c9', type: 'STREAM_SYNC_DELAY', videoSyncDelayMs: 40 }
];

const EVERY_EVENT: readonly ReceiverEvent[] = [
    { type: 'Started' },
    { senders: 0, type: 'CastReady' },
    { senders: 2, type: 'CastReady' },
    { type: 'SenderConnected' },
    {
        reason: 'requested',
        remainingSenders: 0,
        senderId: 's1',
        type: 'SenderDisconnected'
    },
    {
        reason: 'other',
        remainingSenders: 1,
        senderId: 's2',
        type: 'SenderDisconnected'
    },
    { type: 'LeaveGraceElapsed' },
    { type: 'ShutdownRequested' },
    ...COMMANDS.flatMap((command) => [
        received('s1', command),
        received('s2', command)
    ]),
    { error: 'bad', requestId: 'x', senderId: 's1', type: 'CommandRejected' },
    { report: HEALTHY_REPORT, type: 'ProbeSucceeded' },
    { message: 'probe crashed', type: 'ProbeFailed' },
    ...[1, 99].flatMap((generation): ReceiverEvent[] => [
        { generation, type: 'StreamRendering' },
        { type: 'StreamStartTimedOut' },
        { generation, type: 'StreamStallTimedOut' },
        {
            generation,
            message: 'no decoder',
            requestId: 'start-1',
            type: 'StreamStartFailed',
            unsupported: generation === 1
        },
        ...HEALTHS.map((health): ReceiverEvent => ({
            generation,
            health,
            type: 'StreamHealthChanged'
        }))
    ])
];

/**
 * Every reachable shape of state the machine distinguishes: each life cycle
 * step, each probe status and each stream stage.
 * @returns Named states.
 */
function everyState(): readonly (readonly [string, ReceiverState])[] {
    const probing = run(readyState(), [
        received('s1', { requestId: 'p', type: 'PROBE' })
    ]).state;

    return [
        ['created', INITIAL_RECEIVER_STATE],
        ['starting', run(INITIAL_RECEIVER_STATE, [{ type: 'Started' }]).state],
        ['ready', readyState()],
        ['probe running', probing],
        ['stream starting', startingState()],
        ['stream live', liveState()],
        ['stream stalled', stalledState()],
        [
            'stream failed',
            run(startingState(), [{ type: 'StreamStartTimedOut' }]).state
        ],
        ['stopped', run(liveState(), [{ type: 'ShutdownRequested' }]).state]
    ];
}

describe('receiver machine: the schedule', () => {
    test('the schedule constants are the documented ones', () => {
        expect(SENDER_GRACE_MS).toBe(30_000);
        expect(STREAM_START_TIMEOUT_MS).toBe(12_000);
        expect(STREAM_STALL_FAIL_AFTER_MS).toBe(15_000);
        expect(MAX_PROBE_WAITERS).toBe(16);
    });
});

describe('receiver machine: STOP because the sender failed', () => {
    const FAILED = received('s1', {
        reason: 'failed',
        requestId: null,
        type: 'STOP'
    });
    const failed = (): ReceiverState => run(liveState(), [FAILED]).state;

    test('ends the stream with a reason and closes thirty seconds later', () => {
        for (const state of [startingState(), liveState(), stalledState()]) {
            const result = reduceReceiver(state, FAILED);

            expect(result.state).toMatchObject({
                lifecycle: 'ready',
                session: null,
                streamFailure: {
                    message: null,
                    reason: 'sender-failed',
                    sessionId: 's-1'
                }
            });
            expect(result.effects).toEqual([...STOP_STREAM, ARM_LEAVE]);
        }

        expect(
            run(failed(), [{ type: 'LeaveGraceElapsed' }]).effects.slice(-1)
        ).toEqual([{ type: 'StopApplication' }]);
    });

    test.each([
        ['on purpose', 'requested', 0],
        ['without asking', 'other', 0],
        ['while another stays', 'requested', 1]
    ] as const)(
        'keeps the line and its thirty seconds when the sender then leaves %s',
        (_how, reason, remainingSenders) => {
            const state = failed();

            expect(
                reduceReceiver(state, {
                    reason,
                    remainingSenders,
                    senderId: 's1',
                    type: 'SenderDisconnected'
                })
            ).toEqual({ effects: [], state });
        }
    );

    test('does not close under a sender that starts meanwhile, and closes as ever after it', () => {
        const started = reduceReceiver(failed(), received('s2', START_COMMAND));

        expect(started.effects).toContainEqual(CLEAR_LEAVE);
        expect(started.state.session?.ownerId).toBe('s2');
        expect(
            reduceReceiver(started.state, {
                reason: 'requested',
                remainingSenders: 0,
                senderId: 's2',
                type: 'SenderDisconnected'
            }).state.lifecycle
        ).toBe('stopped');
    });

    test('closes at once like any STOP when there is no stream, and is refused to a sender that does not own it', () => {
        expect(reduceReceiver(readyState(), FAILED)).toEqual(
            reduceReceiver(
                readyState(),
                received('s1', { reason: null, requestId: null, type: 'STOP' })
            )
        );

        const live = liveState();
        const refused = reduceReceiver(
            live,
            received('s2', { reason: 'failed', requestId: 'x', type: 'STOP' })
        );

        expect(refused.state).toBe(live);
        expect(refused.effects).toMatchObject([
            { message: { code: 'not-owner' }, type: 'Send' }
        ]);
    });
});

describe('receiver machine: life cycle and senders', () => {
    test('starts once: Started moves created to starting and a second Started changes nothing', () => {
        const first = reduceReceiver(INITIAL_RECEIVER_STATE, {
            type: 'Started'
        });
        const second = reduceReceiver(first.state, { type: 'Started' });

        expect(INITIAL_RECEIVER_STATE.lifecycle).toBe('created');
        expect(first.state.lifecycle).toBe('starting');
        expect(first.effects).toEqual([]);
        expect(second.state).toBe(first.state);
        expect(Object.isFrozen(first)).toBe(true);
        expect(Object.isFrozen(first.state)).toBe(true);
        expect(Object.isFrozen(first.effects)).toBe(true);
    });

    test('Cast ready with a sender stays, and with none arms the thirty-second grace close', () => {
        const started = run(INITIAL_RECEIVER_STATE, [{ type: 'Started' }]);
        const withSender = reduceReceiver(started.state, {
            senders: 1,
            type: 'CastReady'
        });
        const alone = reduceReceiver(started.state, {
            senders: 0,
            type: 'CastReady'
        });

        expect(withSender.state.lifecycle).toBe('ready');
        expect(withSender.effects).toEqual([CLEAR_LEAVE]);
        expect(alone.state.lifecycle).toBe('ready');
        expect(alone.effects).toEqual([ARM_LEAVE]);
    });

    test('a sender connecting forgets the grace close', () => {
        const state = readyState();
        const result = reduceReceiver(state, { type: 'SenderConnected' });

        expect(result.state).toBe(state);
        expect(result.effects).toEqual([CLEAR_LEAVE]);
    });

    test('the last sender leaving on purpose closes at once, vanishing arms the grace close, and others staying clears it', () => {
        const onPurpose = reduceReceiver(readyState(), {
            reason: 'requested',
            remainingSenders: 0,
            senderId: 's1',
            type: 'SenderDisconnected'
        });
        const vanished = reduceReceiver(readyState(), {
            reason: 'other',
            remainingSenders: 0,
            senderId: 's1',
            type: 'SenderDisconnected'
        });
        const othersStay = reduceReceiver(readyState(), {
            reason: 'requested',
            remainingSenders: 1,
            senderId: 's1',
            type: 'SenderDisconnected'
        });

        expect(onPurpose.state.lifecycle).toBe('stopped');
        expect(onPurpose.effects).toEqual([
            CLEAR_LEAVE,
            ...STOP_STREAM,
            { type: 'ReleaseListeners' },
            { type: 'StopApplication' }
        ]);
        expect(vanished.state.lifecycle).toBe('ready');
        expect(vanished.effects).toEqual([ARM_LEAVE]);
        expect(othersStay.state.lifecycle).toBe('ready');
        expect(othersStay.effects).toEqual([CLEAR_LEAVE]);
    });

    test('the stream ends when its owner leaves or no sender remains, and not when another sender leaves', () => {
        const ownerLeft = reduceReceiver(liveState(), {
            reason: 'other',
            remainingSenders: 1,
            senderId: 's1',
            type: 'SenderDisconnected'
        });
        const lastLeft = reduceReceiver(liveState(), {
            reason: 'other',
            remainingSenders: 0,
            senderId: null,
            type: 'SenderDisconnected'
        });
        const otherLeft = reduceReceiver(liveState(), {
            reason: 'other',
            remainingSenders: 1,
            senderId: 's2',
            type: 'SenderDisconnected'
        });

        expect(ownerLeft.state.session).toBeNull();
        expect(ownerLeft.state.generation).toBe(2);
        expect(ownerLeft.effects).toEqual([...STOP_STREAM, ARM_LEAVE]);
        expect(lastLeft.state.session).toBeNull();
        expect(lastLeft.effects).toEqual([...STOP_STREAM, ARM_LEAVE]);
        expect(otherLeft.state.session?.sessionId).toBe('s-1');
        expect(otherLeft.effects).toEqual([CLEAR_LEAVE]);
    });

    test('an owner that vanished leaves connection-failed behind, and one that left on purpose leaves nothing', () => {
        const left = (
            reason: 'other' | 'requested',
            remainingSenders: number
        ): ReturnType<typeof reduceReceiver> =>
            reduceReceiver(liveState(), {
                reason,
                remainingSenders,
                senderId: 's1',
                type: 'SenderDisconnected'
            });
        const lost = {
            message: null,
            reason: 'connection-failed',
            sessionId: 's-1'
        };

        expect(left('other', 0).state.streamFailure).toEqual(lost);
        expect(left('other', 1).state.streamFailure).toEqual(lost);
        expect(left('requested', 0).state.streamFailure).toBeNull();
        expect(left('requested', 1).state.streamFailure).toBeNull();
        expect(left('requested', 1).state.session).toBeNull();
        expect(left('requested', 1).effects.slice(-1)).toEqual([
            { type: 'StopApplication' }
        ]);
    });

    test('a sender that does not own the stream, or that leaves without a stream, leaves no reason behind', () => {
        const other = reduceReceiver(liveState(), {
            reason: 'other',
            remainingSenders: 1,
            senderId: 's2',
            type: 'SenderDisconnected'
        });
        const idle = reduceReceiver(readyState(), {
            reason: 'other',
            remainingSenders: 0,
            senderId: 's1',
            type: 'SenderDisconnected'
        });

        expect(other.state.streamFailure).toBeNull();
        expect(idle.state.streamFailure).toBeNull();
    });

    test('the grace close elapsing closes the application', () => {
        const result = reduceReceiver(readyState(), {
            type: 'LeaveGraceElapsed'
        });

        expect(result.state.lifecycle).toBe('stopped');
        expect(result.effects.slice(-1)).toEqual([{ type: 'StopApplication' }]);
    });

    test('shutdown stops everything in order and leaves the application to Cast', () => {
        const idle = reduceReceiver(readyState(), {
            type: 'ShutdownRequested'
        });
        const busy = run(liveState(), [
            received('s1', { requestId: 'p1', type: 'PROBE' }),
            { type: 'ShutdownRequested' }
        ]);

        expect(idle.state.lifecycle).toBe('stopped');
        expect(idle.effects).toEqual([
            CLEAR_LEAVE,
            ...STOP_STREAM,
            { type: 'ReleaseListeners' }
        ]);
        expect(busy.state).toMatchObject({
            cachedReport: null,
            lifecycle: 'stopped',
            probe: 'idle',
            probeWaiters: [],
            session: null
        });
        expect(busy.effects.slice(1)).toEqual([
            CLEAR_LEAVE,
            ...STOP_STREAM,
            { type: 'CancelProbe' },
            { type: 'ReleaseListeners' }
        ]);
    });

    test('shutdown forgets the cached report', () => {
        const cached = run(readyState(), [
            received('s1', { requestId: 'p1', type: 'PROBE' }),
            { report: HEALTHY_REPORT, type: 'ProbeSucceeded' }
        ]).state;

        expect(cached.cachedReport).toBe(HEALTHY_REPORT);
        expect(
            reduceReceiver(cached, { type: 'ShutdownRequested' }).state
                .cachedReport
        ).toBeNull();
    });

    test('a stopped receiver ignores every event', () => {
        const stopped = run(liveState(), [{ type: 'ShutdownRequested' }]).state;

        for (const event of EVERY_EVENT) {
            const result = reduceReceiver(stopped, event);

            expect(result.state, event.type).toBe(stopped);
            expect(result.effects, event.type).toEqual([]);
        }
    });
});

describe('receiver machine: commands', () => {
    test('PING is answered with the status for any sender, also while a stream is live', () => {
        const state = liveState();

        expect(
            reduceReceiver(
                state,
                received('s2', { requestId: 'p1', type: 'PING' })
            )
        ).toEqual({
            effects: [{ requestId: 'p1', senderId: 's2', type: 'ReplyStatus' }],
            state
        });
    });

    test.each([
        ['starting', startingState()],
        ['live', liveState()],
        ['stalled', stalledState()]
    ])(
        'only the owner of a %s stream may STOP, STREAM_STATS or PROBE',
        (_stage, state) => {
            const commands: readonly IncomingCommand[] = [
                { reason: null, requestId: 'r2', type: 'STOP' },
                { requestId: 'r2', type: 'STREAM_STATS' },
                { requestId: 'r2', type: 'PROBE' }
            ];

            for (const command of commands) {
                expect(
                    reduceReceiver(state, received('s2', command)),
                    command.type
                ).toEqual({
                    effects: [
                        {
                            message: {
                                code: 'not-owner',
                                message: 'stream is owned by another sender',
                                requestId: 'r2',
                                type: 'ERROR'
                            },
                            senderId: 's2',
                            type: 'Send'
                        }
                    ],
                    state
                });
            }

            expect(
                reduceReceiver(
                    state,
                    received('s1', {
                        reason: null,
                        requestId: null,
                        type: 'STOP'
                    })
                ).effects.slice(-1)
            ).toEqual([{ type: 'StopApplication' }]);
            expect(
                reduceReceiver(
                    state,
                    received('s1', { requestId: 'm1', type: 'STREAM_STATS' })
                ).effects
            ).toEqual([
                { requestId: 'm1', senderId: 's1', type: 'ReplyMetrics' }
            ]);
            expect(
                reduceReceiver(
                    state,
                    received('s1', { requestId: 'p1', type: 'PROBE' })
                ).effects
            ).toEqual([{ type: 'StartProbe' }]);
        }
    );

    test('a second sender gets no cached report while a stream is live', () => {
        const cached = run(readyState(), [
            received('s1', { requestId: 'p1', type: 'PROBE' }),
            { report: HEALTHY_REPORT, type: 'ProbeSucceeded' },
            received('s1', START_COMMAND)
        ]).state;

        expect(
            reduceReceiver(
                cached,
                received('s2', { requestId: 'p2', type: 'PROBE' })
            ).effects
        ).toMatchObject([{ message: { code: 'not-owner' }, senderId: 's2' }]);
    });

    test('with no stream, any sender may STOP, STREAM_STATS or PROBE', () => {
        const state = readyState();

        expect(
            reduceReceiver(
                state,
                received('s2', { reason: null, requestId: null, type: 'STOP' })
            ).state.lifecycle
        ).toBe('stopped');
        expect(
            reduceReceiver(
                state,
                received('s2', { requestId: 'm1', type: 'STREAM_STATS' })
            ).effects
        ).toEqual([{ requestId: 'm1', senderId: 's2', type: 'ReplyMetrics' }]);
        expect(
            reduceReceiver(
                state,
                received('s2', { requestId: 'p1', type: 'PROBE' })
            ).effects
        ).toEqual([{ type: 'StartProbe' }]);
    });

    test('a message that did not parse is answered with an invalid-command ERROR', () => {
        const state = readyState();

        expect(
            reduceReceiver(state, {
                error: 'unknown message type',
                requestId: 'r9',
                senderId: 's2',
                type: 'CommandRejected'
            })
        ).toEqual({
            effects: [
                {
                    message: {
                        code: 'invalid-command',
                        message: 'unknown message type',
                        requestId: 'r9',
                        type: 'ERROR'
                    },
                    senderId: 's2',
                    type: 'Send'
                }
            ],
            state
        });
    });

    test('STOP closes the application without a reply, cancelling a probe in flight', () => {
        const probing = run(readyState(), [
            received('s1', { requestId: 'p1', type: 'PROBE' })
        ]).state;
        const result = reduceReceiver(
            probing,
            received('s1', { reason: null, requestId: null, type: 'STOP' })
        );

        expect(result.state.lifecycle).toBe('stopped');
        expect(result.effects).toEqual([
            CLEAR_LEAVE,
            ...STOP_STREAM,
            { type: 'CancelProbe' },
            { type: 'ReleaseListeners' },
            { type: 'StopApplication' }
        ]);
    });
});

describe('receiver machine: totality', () => {
    test('every state-event pair is total: a frozen reduction always comes back', () => {
        const lifecycles = ['created', 'ready', 'starting', 'stopped'];
        const probes = ['idle', 'running'];
        const stages = ['live', 'stalled', 'starting'];

        for (const [name, state] of everyState()) {
            for (const event of EVERY_EVENT) {
                const label = `${name} x ${event.type}`;
                const result = reduceReceiver(state, event);

                expect(Object.isFrozen(result), label).toBe(true);
                expect(Object.isFrozen(result.state), label).toBe(true);
                expect(Object.isFrozen(result.effects), label).toBe(true);
                expect(lifecycles, label).toContain(result.state.lifecycle);
                expect(probes, label).toContain(result.state.probe);
                expect(result.state.generation, label).toBeGreaterThanOrEqual(
                    state.generation
                );

                if (result.state.session !== null) {
                    expect(stages, label).toContain(result.state.session.stage);
                    expect(result.state.streamFailure, label).toBeNull();
                }
            }
        }
    });
});
