import { describe, expect, test } from 'vitest';
import type { IncomingCommand } from '../protocol';
import { reduceReceiver } from '../receiverReducer';
import type { ReceiverEffect, ReceiverEvent } from '../receiverState';
import {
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

const STOP_STREAM: readonly ReceiverEffect[] = [
    { type: 'StopOverlay' },
    { timer: 'stall', type: 'ClearTimer' },
    { timer: 'start', type: 'ClearTimer' },
    { type: 'StopStream' }
];

const ANSWER: IncomingCommand = {
    requestId: 'ans-1',
    sdp: 'v=0',
    sessionId: 's-1',
    type: 'STREAM_ANSWER'
};

const ICE: IncomingCommand = {
    candidate: 'candidate:1 1 UDP 1 192.0.2.1 5000 typ host',
    requestId: 'ice-1',
    sdpMid: '0',
    sdpMLineIndex: 0,
    sessionId: 's-1',
    type: 'STREAM_ICE'
};

const SYNC: IncomingCommand = {
    requestId: 'sync-1',
    type: 'STREAM_SYNC_DELAY',
    videoSyncDelayMs: 90
};

const STOP: IncomingCommand = { requestId: 'stop-1', type: 'STREAM_STOP' };

/**
 * Build the ERROR Send effect a refusal produces.
 * @param senderId - Recipient sender id.
 * @param requestId - Correlation id.
 * @param message - Error text.
 * @param code - Error code.
 * @returns Send effect.
 */
function refusal(
    senderId: string,
    requestId: string,
    message: string,
    code: 'inactive-session' | 'not-owner'
): ReceiverEffect {
    return {
        message: { code, message, requestId, type: 'ERROR' },
        senderId,
        type: 'Send'
    };
}

describe('receiver machine: starting a stream', () => {
    test('STREAM_START opens a generation-scoped session owned by the sender and bounds its start at twelve seconds', () => {
        const result = reduceReceiver(
            readyState(),
            received('s1', START_COMMAND)
        );

        expect(result.state.generation).toBe(1);
        expect(result.state.session).toEqual({
            captureStrategy: null,
            generation: 1,
            mode: 'webcodecs-dc',
            overlay: 'off',
            ownerId: 's1',
            sessionId: 's-1',
            stage: 'starting'
        });
        expect(Object.isFrozen(result.state.session)).toBe(true);
        expect(result.effects).toEqual([
            { type: 'StopOverlay' },
            { timer: 'stall', type: 'ClearTimer' },
            { timer: 'leave', type: 'ClearTimer' },
            {
                command: START_COMMAND,
                generation: 1,
                senderId: 's1',
                sessionId: 's-1',
                type: 'StartStream'
            },
            {
                delayMs: 12_000,
                event: { type: 'StreamStartTimedOut' },
                timer: 'start',
                type: 'ArmTimer'
            }
        ]);
    });

    test('the owner can restart: a new generation, the old one retired, and no engine stop', () => {
        const result = reduceReceiver(
            liveState(),
            received('s1', {
                ...START_COMMAND,
                mode: 'webrtc-media',
                requestId: 'start-2'
            })
        );

        expect(result.state.session).toMatchObject({
            generation: 2,
            mode: 'webrtc-media',
            sessionId: 's-2',
            stage: 'starting'
        });
        expect(result.effects.map((effect) => effect.type)).toEqual([
            'StopOverlay',
            'ClearTimer',
            'ClearTimer',
            'StartStream',
            'ArmTimer'
        ]);
    });

    test('a second sender is refused with not-owner on every stream command and nothing changes', () => {
        const state = liveState();

        for (const command of [START_COMMAND, ANSWER, ICE, SYNC, STOP]) {
            const result = reduceReceiver(state, received('s2', command));

            expect(result.state, command.type).toBe(state);
            expect(result.effects, command.type).toEqual([
                refusal(
                    's2',
                    command.requestId ?? '',
                    'stream is owned by another sender',
                    'not-owner'
                )
            ]);
        }
    });

    test('starting a stream forgets the last failure', () => {
        const failed = run(startingState(), [
            { type: 'StreamStartTimedOut' }
        ]).state;

        expect(failed.streamFailure?.reason).toBe('start-timeout');
        expect(
            reduceReceiver(failed, received('s2', START_COMMAND)).state
                .streamFailure
        ).toBeNull();
    });

    test('a failed start ends the session and answers the STREAM_START, saying whether another mode could work', () => {
        const state = startingState();
        const unsupported = reduceReceiver(state, {
            generation: 1,
            message: 'VideoDecoder is not supported on this device',
            requestId: 'start-1',
            type: 'StreamStartFailed',
            unsupported: true
        });
        const failed = reduceReceiver(state, {
            generation: 1,
            message: 'failed to create SDP offer',
            requestId: 'start-1',
            type: 'StreamStartFailed',
            unsupported: false
        });

        expect(unsupported.state.session).toBeNull();
        expect(unsupported.state.generation).toBe(2);
        expect(unsupported.state.streamFailure).toEqual({
            message: 'VideoDecoder is not supported on this device',
            reason: 'unsupported',
            sessionId: 's-1'
        });
        expect(unsupported.effects).toEqual([
            ...STOP_STREAM,
            ARM_LEAVE,
            {
                message: {
                    code: 'unsupported',
                    message: 'VideoDecoder is not supported on this device',
                    requestId: 'start-1',
                    type: 'ERROR'
                },
                senderId: 's1',
                type: 'Send'
            }
        ]);
        expect(failed.state.streamFailure?.reason).toBe('start-failed');
        expect(failed.effects.slice(-1)).toEqual([
            {
                message: {
                    code: 'start-failed',
                    message: 'failed to create SDP offer',
                    requestId: 'start-1',
                    type: 'ERROR'
                },
                senderId: 's1',
                type: 'Send'
            }
        ]);
    });

    test('a failed start of a retired generation changes nothing', () => {
        const state = liveState();
        const result = reduceReceiver(state, {
            generation: 7,
            message: 'late',
            requestId: 'old',
            type: 'StreamStartFailed',
            unsupported: false
        });

        expect(result.state).toBe(state);
        expect(result.effects).toEqual([]);
    });
});

describe('receiver machine: the start bound', () => {
    const TIMED_OUT: ReceiverEvent = { type: 'StreamStartTimedOut' };
    const isBound = (effect: ReceiverEffect): boolean =>
        'timer' in effect && effect.timer === 'start';

    test('runs from the first start: starting again before a picture neither moves nor lifts it', () => {
        const again = run(startingState(), [
            received('s1', START_COMMAND),
            received('s1', START_COMMAND)
        ]);

        expect(again.state.session).toMatchObject({
            sessionId: 's-3',
            stage: 'starting'
        });
        expect(again.effects.filter(isBound)).toEqual([]);
    });

    test('ends an owner that keeps starting, and the next sender is taken', () => {
        const ended = run(startingState(), [
            received('s1', START_COMMAND),
            TIMED_OUT
        ]);

        expect(ended.state.session).toBeNull();
        expect(ended.state.streamFailure).toEqual({
            message: null,
            reason: 'start-timeout',
            sessionId: 's-2'
        });

        const next = reduceReceiver(ended.state, received('s2', START_COMMAND));

        expect(next.state.session?.ownerId).toBe('s2');
        expect(next.effects.filter(isBound)).toHaveLength(1);
    });

    test('runs anew for a start that follows a picture', () => {
        for (const state of [liveState(), stalledState()]) {
            expect(
                reduceReceiver(
                    state,
                    received('s1', START_COMMAND)
                ).effects.filter(isBound)
            ).toHaveLength(1);
        }
    });
});

describe('receiver machine: a stream and a probe', () => {
    test('a start that is taken cancels a probe and tells everyone who waited for it', () => {
        const probing = run(readyState(), [
            received('s2', { requestId: 'p1', type: 'PROBE' }),
            received('s3', { requestId: 'p2', type: 'PROBE' })
        ]).state;

        const result = reduceReceiver(probing, received('s1', START_COMMAND));

        expect(result.state).toMatchObject({
            probe: 'idle',
            probeWaiters: [],
            session: { ownerId: 's1', stage: 'starting' }
        });
        expect(result.effects.slice(0, 3)).toEqual([
            ...[
                ['s2', 'p1'],
                ['s3', 'p2']
            ].map(([senderId, requestId]) => ({
                message: {
                    code: 'probe-failed',
                    message: 'probe cancelled by a stream',
                    requestId,
                    type: 'ERROR'
                },
                senderId,
                type: 'Send'
            })),
            { type: 'CancelProbe' }
        ]);
    });

    test('a start that is refused leaves the probe of the owner running', () => {
        const probing = run(liveState(), [
            received('s1', { requestId: 'p1', type: 'PROBE' })
        ]).state;
        const refused = reduceReceiver(probing, received('s2', START_COMMAND));

        expect(refused.state).toBe(probing);
    });
});

describe('receiver machine: session commands', () => {
    test('ANSWER, ICE and SYNC_DELAY from the owner become engine effects stamped with the session', () => {
        const state = startingState();

        expect(reduceReceiver(state, received('s1', ANSWER))).toEqual({
            effects: [
                {
                    generation: 1,
                    requestId: 'ans-1',
                    sdp: 'v=0',
                    senderId: 's1',
                    sessionId: 's-1',
                    type: 'ApplyAnswer'
                }
            ],
            state
        });
        expect(reduceReceiver(state, received('s1', ICE))).toEqual({
            effects: [
                {
                    candidate: 'candidate:1 1 UDP 1 192.0.2.1 5000 typ host',
                    generation: 1,
                    requestId: 'ice-1',
                    sdpMid: '0',
                    sdpMLineIndex: 0,
                    senderId: 's1',
                    sessionId: 's-1',
                    type: 'AddIceCandidate'
                }
            ],
            state
        });
        expect(reduceReceiver(state, received('s1', SYNC))).toEqual({
            effects: [
                {
                    requestId: 'sync-1',
                    senderId: 's1',
                    sessionId: 's-1',
                    type: 'SetSyncDelay',
                    videoSyncDelayMs: 90
                }
            ],
            state
        });
    });

    test('ANSWER and ICE for another session, and any session command with no session, are refused as inactive', () => {
        const state = startingState();
        const idle = readyState();
        const inactive = 'unknown or inactive stream session';

        expect(
            reduceReceiver(
                state,
                received('s1', { ...ANSWER, sessionId: 's-9' })
            ).effects
        ).toEqual([refusal('s1', 'ans-1', inactive, 'inactive-session')]);
        expect(
            reduceReceiver(state, received('s1', { ...ICE, sessionId: 's-9' }))
                .effects
        ).toEqual([refusal('s1', 'ice-1', inactive, 'inactive-session')]);

        for (const command of [ANSWER, ICE, SYNC]) {
            const result = reduceReceiver(idle, received('s1', command));

            expect(result.state, command.type).toBe(idle);
            expect(result.effects, command.type).toEqual([
                refusal(
                    's1',
                    command.requestId ?? '',
                    inactive,
                    'inactive-session'
                )
            ]);
        }
    });

    test('STREAM_STOP answers with the status, ends the stream and closes the receiver', () => {
        const stopped = reduceReceiver(liveState(), received('s1', STOP));

        expect(stopped.state.session).toBeNull();
        expect(stopped.state.generation).toBe(2);
        expect(stopped.effects).toEqual([
            { requestId: 'stop-1', senderId: 's1', type: 'ReplyStatus' },
            { timer: 'leave', type: 'ClearTimer' },
            ...STOP_STREAM,
            { type: 'ReleaseListeners' },
            { type: 'StopApplication' }
        ]);
    });

    test('every start and every failure retires a generation, so session ids never repeat', () => {
        const failed: IncomingCommand = {
            reason: 'failed',
            requestId: null,
            type: 'STOP'
        };
        const result = run(readyState(), [
            received('s1', START_COMMAND),
            received('s1', failed),
            received('s2', START_COMMAND)
        ]);

        expect(result.state.generation).toBe(3);
        expect(result.state.session?.sessionId).toBe('s-3');
        expect(result.state.session?.ownerId).toBe('s2');
    });
});

describe('receiver machine: a running stream', () => {
    test('the first frame makes the stream live, lifts the start bound and starts the HUD only when asked', () => {
        const plain = reduceReceiver(startingState(), {
            generation: 1,
            type: 'StreamRendering'
        });
        const pinned = reduceReceiver(startingState({ overlay: 'pinned' }), {
            generation: 1,
            type: 'StreamRendering'
        });

        expect(plain.state.session?.stage).toBe('live');
        expect(plain.effects).toEqual([{ timer: 'start', type: 'ClearTimer' }]);
        expect(pinned.effects).toEqual([
            { timer: 'start', type: 'ClearTimer' },
            {
                captureStrategy: null,
                generation: 1,
                mode: 'pinned',
                type: 'StartOverlay'
            }
        ]);
    });

    test('STREAM_OVERLAY toggles HUD live, is idempotent, respects starting stage and enforces ownership', () => {
        const liveWithStrategy = run(readyState(), [
            received('s1', {
                ...START_COMMAND,
                captureStrategy: 'virtual'
            }),
            { generation: 1, type: 'StreamRendering' }
        ]).state;

        const pinned = reduceReceiver(
            liveWithStrategy,
            received('s1', {
                overlay: 'pinned',
                requestId: 'ov-1',
                type: 'STREAM_OVERLAY'
            })
        );

        expect(pinned.state.session).toEqual({
            captureStrategy: 'virtual',
            generation: 1,
            mode: 'webcodecs-dc',
            overlay: 'pinned',
            ownerId: 's1',
            sessionId: 's-1',
            stage: 'live'
        });
        expect(pinned.effects).toEqual([
            {
                captureStrategy: 'virtual',
                generation: 1,
                mode: 'pinned',
                type: 'StartOverlay'
            },
            {
                message: {
                    requestId: 'ov-1',
                    sessionId: 's-1',
                    type: 'STREAM_ACK'
                },
                senderId: 's1',
                type: 'Send'
            }
        ]);

        // Idempotent same-mode toggle returns STREAM_ACK without restarting HUD.
        const same = reduceReceiver(
            pinned.state,
            received('s1', {
                overlay: 'pinned',
                requestId: 'ov-same',
                type: 'STREAM_OVERLAY'
            })
        );

        expect(same.state).toBe(pinned.state);
        expect(same.effects).toEqual([
            {
                message: {
                    requestId: 'ov-same',
                    sessionId: 's-1',
                    type: 'STREAM_ACK'
                },
                senderId: 's1',
                type: 'Send'
            }
        ]);

        // Live toggle off stops HUD cleanly while keeping the stream live.
        const off = reduceReceiver(
            pinned.state,
            received('s1', {
                overlay: 'off',
                requestId: 'ov-off',
                type: 'STREAM_OVERLAY'
            })
        );

        expect(off.state.session?.overlay).toBe('off');
        expect(off.state.session?.stage).toBe('live');
        expect(off.effects).toEqual([
            { type: 'StopOverlay' },
            {
                message: {
                    requestId: 'ov-off',
                    sessionId: 's-1',
                    type: 'STREAM_ACK'
                },
                senderId: 's1',
                type: 'Send'
            }
        ]);

        // Toggling while still starting updates session.overlay without starting HUD early.
        const whileStarting = reduceReceiver(
            startingState({ captureStrategy: 'mirror' }),
            received('s1', {
                overlay: 'pinned',
                requestId: 'ov-start',
                type: 'STREAM_OVERLAY'
            })
        );

        expect(whileStarting.state.session?.overlay).toBe('pinned');
        expect(whileStarting.effects).toEqual([
            {
                message: {
                    requestId: 'ov-start',
                    sessionId: 's-1',
                    type: 'STREAM_ACK'
                },
                senderId: 's1',
                type: 'Send'
            }
        ]);

        const rendered = reduceReceiver(whileStarting.state, {
            generation: 1,
            type: 'StreamRendering'
        });

        expect(rendered.effects).toContainEqual({
            captureStrategy: 'mirror',
            generation: 1,
            mode: 'pinned',
            type: 'StartOverlay'
        });

        // Non-owner and inactive session are refused cleanly.
        const nonOwner = reduceReceiver(
            liveWithStrategy,
            received('s2', {
                overlay: 'pinned',
                requestId: 'ov-no',
                type: 'STREAM_OVERLAY'
            })
        );

        expect(nonOwner.effects).toEqual([
            refusal(
                's2',
                'ov-no',
                'stream is owned by another sender',
                'not-owner'
            )
        ]);

        const inactive = reduceReceiver(
            readyState(),
            received('s1', {
                overlay: 'pinned',
                requestId: 'ov-idle',
                type: 'STREAM_OVERLAY'
            })
        );

        expect(inactive.effects).toEqual([
            refusal(
                's1',
                'ov-idle',
                'unknown or inactive stream session',
                'inactive-session'
            )
        ]);
    });

    test('a second first-frame report and one from a retired generation change nothing', () => {
        const live = liveState();
        const starting = startingState();

        expect(
            reduceReceiver(live, { generation: 1, type: 'StreamRendering' })
        ).toEqual({ effects: [], state: live });
        expect(
            reduceReceiver(starting, { generation: 9, type: 'StreamRendering' })
        ).toEqual({ effects: [], state: starting });
        expect(
            reduceReceiver(readyState(), {
                generation: 1,
                type: 'StreamRendering'
            }).effects
        ).toEqual([]);
    });

    test('a stall is bounded at fifteen seconds and ends on the next sign of life', () => {
        const stalled = reduceReceiver(liveState(), {
            generation: 1,
            health: 'stalled',
            type: 'StreamHealthChanged'
        });
        const resumed = reduceReceiver(stalled.state, {
            generation: 1,
            health: 'live',
            type: 'StreamHealthChanged'
        });

        expect(stalled.state.session?.stage).toBe('stalled');
        expect(stalled.effects).toEqual([
            {
                delayMs: 15_000,
                event: { generation: 1, type: 'StreamStallTimedOut' },
                timer: 'stall',
                type: 'ArmTimer'
            }
        ]);
        expect(resumed.state.session?.stage).toBe('live');
        expect(resumed.effects).toEqual([
            { timer: 'stall', type: 'ClearTimer' }
        ]);
    });

    test('a stall report is ignored while the stream is still starting or already stalled, and a live report unless it is stalled', () => {
        const starting = startingState();
        const stalled = stalledState();
        const live = liveState();

        expect(
            reduceReceiver(starting, {
                generation: 1,
                health: 'stalled',
                type: 'StreamHealthChanged'
            })
        ).toEqual({ effects: [], state: starting });
        expect(
            reduceReceiver(stalled, {
                generation: 1,
                health: 'stalled',
                type: 'StreamHealthChanged'
            })
        ).toEqual({ effects: [], state: stalled });
        expect(
            reduceReceiver(live, {
                generation: 1,
                health: 'live',
                type: 'StreamHealthChanged'
            })
        ).toEqual({ effects: [], state: live });
        expect(
            reduceReceiver(live, {
                generation: 5,
                health: 'connection-failed',
                type: 'StreamHealthChanged'
            })
        ).toEqual({ effects: [], state: live });
    });

    test('a failed connection or decoder, or a codec it cannot play, ends the stream with that reason, whatever its stage', () => {
        for (const state of [startingState(), liveState(), stalledState()]) {
            for (const health of [
                'connection-failed',
                'decoder-failed',
                'unsupported'
            ] as const) {
                const result = reduceReceiver(state, {
                    generation: 1,
                    health,
                    type: 'StreamHealthChanged'
                });

                expect(result.state.session).toBeNull();
                expect(result.state.generation).toBe(2);
                expect(result.state.streamFailure).toEqual({
                    message: null,
                    reason: health,
                    sessionId: 's-1'
                });
                expect(Object.isFrozen(result.state.streamFailure)).toBe(true);
                expect(result.effects).toEqual([...STOP_STREAM, ARM_LEAVE]);
            }
        }
    });

    test('the start bound ends a stream that is still starting and is ignored once it is live', () => {
        const timedOut = reduceReceiver(startingState(), {
            type: 'StreamStartTimedOut'
        });
        const live = liveState();

        expect(timedOut.state.session).toBeNull();
        expect(timedOut.state.streamFailure).toEqual({
            message: null,
            reason: 'start-timeout',
            sessionId: 's-1'
        });
        expect(timedOut.effects).toEqual([...STOP_STREAM, ARM_LEAVE]);
        expect(reduceReceiver(live, { type: 'StreamStartTimedOut' })).toEqual({
            effects: [],
            state: live
        });
    });

    test('the stall bound ends a stream that is still stalled and is ignored after it resumed', () => {
        const timedOut = reduceReceiver(stalledState(), {
            generation: 1,
            type: 'StreamStallTimedOut'
        });
        const live = liveState();

        expect(timedOut.state.session).toBeNull();
        expect(timedOut.state.streamFailure?.reason).toBe('stall-timeout');
        expect(timedOut.effects).toEqual([...STOP_STREAM, ARM_LEAVE]);
        expect(
            reduceReceiver(live, { generation: 1, type: 'StreamStallTimedOut' })
        ).toEqual({ effects: [], state: live });
    });
});
