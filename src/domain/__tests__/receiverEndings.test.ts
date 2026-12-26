import { describe, expect, test } from 'vitest';
import type { StreamFailureReason } from '../protocol';
import type {
    ReceiverEffect,
    ReceiverEvent,
    ReceiverState
} from '../receiverState';
import {
    clockedMachine,
    liveState,
    readyState,
    received,
    stalledState,
    START_COMMAND,
    startingState
} from './receiverMachine.helpers';

const GRACE_MS = 30_000;

const START: ReceiverEvent = received('s1', START_COMMAND);
const STREAM_STOP: ReceiverEvent = received('s1', {
    requestId: 'stop-1',
    type: 'STREAM_STOP'
});
const STOP: ReceiverEvent = received('s1', {
    reason: null,
    requestId: null,
    type: 'STOP'
});
const STOP_APP_EXITED: ReceiverEvent = received('s1', {
    reason: 'appExited',
    requestId: null,
    type: 'STOP'
});
const STOP_CLOSED: ReceiverEvent = received('s1', {
    reason: 'closed',
    requestId: null,
    type: 'STOP'
});
const STOP_STOPPED: ReceiverEvent = received('s1', {
    reason: 'stopped',
    requestId: null,
    type: 'STOP'
});
const STOP_FAILED: ReceiverEvent = received('s1', {
    reason: 'failed',
    requestId: null,
    type: 'STOP'
});

/**
 * Build the departure of the owner while other senders stay.
 * @param reason - Whether it asked to leave.
 * @param remainingSenders - Senders still connected.
 * @returns SenderDisconnected event.
 */
function ownerLeaves(
    reason: 'other' | 'requested',
    remainingSenders: number
): ReceiverEvent {
    return {
        reason,
        remainingSenders,
        senderId: 's1',
        type: 'SenderDisconnected'
    };
}

/**
 * Build a failed start of the first stream.
 * @param unsupported - Whether the device cannot run the mode.
 * @returns StreamStartFailed event.
 */
function startFails(unsupported: boolean): ReceiverEvent {
    return {
        generation: 1,
        message: 'no decoder',
        requestId: 'start-1',
        type: 'StreamStartFailed',
        unsupported
    };
}

const FAILURES: readonly (readonly [
    StreamFailureReason,
    () => ReceiverState,
    ReceiverEvent
])[] = [
    [
        'connection-failed',
        liveState,
        {
            generation: 1,
            health: 'connection-failed',
            type: 'StreamHealthChanged'
        }
    ],
    ['connection-failed', liveState, ownerLeaves('other', 1)],
    [
        'decoder-failed',
        liveState,
        {
            generation: 1,
            health: 'decoder-failed',
            type: 'StreamHealthChanged'
        }
    ],
    ['sender-failed', liveState, STOP_FAILED],
    [
        'stall-timeout',
        stalledState,
        { generation: 1, type: 'StreamStallTimedOut' }
    ],
    ['start-failed', startingState, startFails(false)],
    ['start-timeout', startingState, { type: 'StreamStartTimedOut' }],
    ['unsupported', startingState, startFails(true)]
];

describe('receiver machine: a failure stays on the TV for thirty seconds', () => {
    test.each(FAILURES)(
        '%s closes the receiver thirty seconds later, with senders connected',
        (reason, open, failure) => {
            const machine = clockedMachine(open());

            machine.send(failure);
            machine.advance(GRACE_MS - 1);

            expect(machine.state().streamFailure?.reason).toBe(reason);
            expect(machine.closedAtMs()).toBeNull();

            machine.advance(1);

            expect(machine.closedAtMs()).toBe(GRACE_MS);
        }
    );

    test.each([
        ['another sender connects', { type: 'SenderConnected' }],
        ['the PC says it failed too', STOP_FAILED],
        ['the PC stops its stream', STREAM_STOP],
        [
            'another sender stops the stream',
            received('s2', { requestId: 'x', type: 'STREAM_STOP' })
        ],
        ['the PC leaves on purpose', ownerLeaves('requested', 0)],
        ['the PC vanishes', ownerLeaves('other', 0)],
        ['the PC leaves another sender behind', ownerLeaves('requested', 1)],
        ['Cast reports ready', { senders: 1, type: 'CastReady' }]
    ] as const)(
        'neither the line nor its thirty seconds change when %s',
        (_what, event) => {
            const machine = clockedMachine(liveState());

            machine.send({
                generation: 1,
                health: 'decoder-failed',
                type: 'StreamHealthChanged'
            });
            machine.advance(1000);
            machine.send(event);
            machine.advance(GRACE_MS - 1001);

            expect(machine.state().streamFailure?.reason).toBe(
                'decoder-failed'
            );
            expect(machine.closedAtMs()).toBeNull();

            machine.advance(1);

            expect(machine.closedAtMs()).toBe(GRACE_MS);
        }
    );

    test('a start takes the place of the line and forgets the close', () => {
        const machine = clockedMachine(liveState());

        machine.send(STOP_FAILED);
        machine.advance(GRACE_MS - 1);
        machine.send(received('s2', START_COMMAND));
        machine.send({ generation: 3, type: 'StreamRendering' });
        machine.advance(GRACE_MS * 10);

        expect(machine.state()).toMatchObject({
            session: { ownerId: 's2', stage: 'live' },
            streamFailure: null
        });
        expect(machine.closedAtMs()).toBeNull();
    });

    test('a plain STOP closes at once, also under the line', () => {
        const machine = clockedMachine(liveState());

        machine.send(STOP_FAILED);
        machine.advance(1000);
        machine.send(STOP);

        expect(machine.closedAtMs()).toBe(1000);
    });
});

describe('receiver machine: a clean ending closes at once', () => {
    test.each([
        ['STREAM_STOP', STREAM_STOP],
        ['STOP', STOP],
        ['STOP appExited', STOP_APP_EXITED],
        ['STOP closed', STOP_CLOSED],
        ['STOP stopped', STOP_STOPPED],
        ['a disconnect on purpose', ownerLeaves('requested', 1)]
    ] as const)(
        '%s of the owner closes the receiver, whoever else is connected',
        (_what, event) => {
            for (const state of [startingState(), liveState()]) {
                const machine = clockedMachine(state);

                machine.send(event);

                expect(machine.closedAtMs()).toBe(0);
                expect(machine.state()).toMatchObject({
                    lifecycle: 'stopped',
                    session: null,
                    streamFailure: null
                });
            }
        }
    );

    test('STREAM_STOP is answered before the receiver closes, and without a stream it closes nothing', () => {
        const reply: ReceiverEffect = {
            requestId: 'stop-1',
            senderId: 's1',
            type: 'ReplyStatus'
        };
        const types = clockedMachine(liveState())
            .send(STREAM_STOP)
            .map(({ type }) => type);
        const idle = clockedMachine(readyState());

        expect(types.indexOf('ReplyStatus')).toBeGreaterThan(-1);
        expect(types.indexOf('ReplyStatus')).toBeLessThan(
            types.indexOf('ReleaseListeners')
        );
        expect(idle.send(STREAM_STOP)).toEqual([reply]);
        expect(idle.closedAtMs()).toBeNull();
    });
});

describe('receiver machine: the bound of a start', () => {
    const START_MS = 12_000;

    test.each([
        ['11 s', 11_000],
        ['12.5 s', 12_500],
        ['17 s', 17_000]
    ])(
        'a start that failed early and is tried again %s after the first gets its full twelve seconds',
        (_name, againAtMs) => {
            const machine = clockedMachine(readyState());

            machine.send(START);
            machine.advance(100);
            machine.send(startFails(false));
            machine.advance(againAtMs - 100);

            expect(machine.state().streamFailure?.reason).toBe('start-failed');

            machine.send(START);
            machine.advance(START_MS - 1);

            expect(machine.state().session?.stage).toBe('starting');

            machine.advance(1);

            expect(machine.state()).toMatchObject({
                session: null,
                streamFailure: { reason: 'start-timeout' }
            });
        }
    );

    test('starting again while a start waits does not move its bound', () => {
        const machine = clockedMachine(readyState());

        machine.send(START);

        for (let second = 0; second < 11; second += 1) {
            machine.advance(1000);
            machine.send(START);
        }

        machine.advance(999);

        expect(machine.state().session?.stage).toBe('starting');

        machine.advance(1);

        expect(machine.state().streamFailure?.reason).toBe('start-timeout');
    });

    test.each([
        ['the same sender', 's1'],
        ['another sender', 's2']
    ])(
        'a start of %s right after the bound passed is taken, with a bound of its own',
        (_name, senderId) => {
            const machine = clockedMachine(readyState());

            machine.send(START);
            machine.advance(START_MS);
            machine.send(received(senderId, START_COMMAND));

            expect(machine.state()).toMatchObject({
                session: { ownerId: senderId, stage: 'starting' },
                streamFailure: null
            });

            machine.advance(START_MS - 1);

            expect(machine.state().session?.stage).toBe('starting');

            machine.advance(1);

            expect(machine.state().streamFailure?.reason).toBe('start-timeout');
        }
    );

    test('ends with a picture, and a start in its place has a bound of its own', () => {
        const machine = clockedMachine(readyState());

        machine.send(START);
        machine.advance(START_MS - 1);
        machine.send({ generation: 1, type: 'StreamRendering' });
        machine.advance(START_MS * 10);

        expect(machine.state().session?.stage).toBe('live');

        machine.send(START);
        machine.advance(START_MS - 1);

        expect(machine.state().session?.stage).toBe('starting');

        machine.advance(1);

        expect(machine.state().streamFailure?.reason).toBe('start-timeout');
    });

    test('an elapsed bound nobody waits for changes nothing', () => {
        const machine = clockedMachine(liveState());
        const before = machine.state();

        expect(machine.send({ type: 'StreamStartTimedOut' })).toEqual([]);
        expect(machine.state()).toBe(before);
    });
});
