import type { IncomingCommand, StreamStartCommand } from '../protocol';
import { reduceReceiver } from '../receiverReducer';
import {
    INITIAL_RECEIVER_STATE,
    type ReceiverEffect,
    type ReceiverEvent,
    type ReceiverState
} from '../receiverState';
import type { CapabilityReport } from '../report';

export const START_COMMAND: StreamStartCommand = Object.freeze({
    audio: false,
    audioRender: 'auto',
    captureStrategy: null,
    dcAudio: false,
    frameKeepalive: false,
    hintMs: null,
    mode: 'webcodecs-dc',
    overlay: 'off',
    present: 'immediate',
    render: 'auto',
    requestId: 'start-1',
    type: 'STREAM_START',
    unorderedVideo: false,
    videoSyncDelayMs: 0
});

export const HEALTHY_REPORT: CapabilityReport = {
    finishedAt: 't2',
    receiverVersion: '0.1.0',
    schema: 1,
    sections: {
        apis: { ok: true, value: { webGpu: false } },
        audio: { ok: true, value: { available: true } },
        decodingInfo: { ok: true, value: { available: true } },
        frameRate: { ok: true, value: { fps: 60 } },
        identity: { ok: true, value: { userAgent: 'CrKey' } },
        mediaSource: { ok: true, value: { available: true } },
        screen: { ok: true, value: { screen: [1920, 1080] } },
        video: { ok: true, value: { available: true } },
        webCodecs: { ok: true, value: { available: true } },
        webGl: { ok: true, value: { available: true } },
        webRtc: { ok: true, value: { available: true } }
    },
    startedAt: 't1'
};

export interface Run {
    readonly effects: readonly ReceiverEffect[];
    readonly state: ReceiverState;
}

/**
 * Reduce a series of events from a state, collecting every effect in order.
 * @param state - Starting state.
 * @param events - Events in order.
 * @returns Final state and all effects.
 */
export function run(
    state: ReceiverState,
    events: readonly ReceiverEvent[]
): Run {
    const effects: ReceiverEffect[] = [];
    let current = state;

    for (const event of events) {
        const result = reduceReceiver(current, event);

        current = result.state;
        effects.push(...result.effects);
    }

    return { effects, state: current };
}

/**
 * Wrap a parsed command as the event a sender's message becomes.
 * @param senderId - Requesting sender id.
 * @param command - Parsed command.
 * @returns CommandReceived event.
 */
export function received(
    senderId: string,
    command: IncomingCommand
): ReceiverEvent {
    return { command, senderId, type: 'CommandReceived' };
}

/**
 * A receiver that started and that Cast reported ready with one sender.
 * @returns Ready state.
 */
export function readyState(): ReceiverState {
    return run(INITIAL_RECEIVER_STATE, [
        { type: 'Started' },
        { senders: 1, type: 'CastReady' }
    ]).state;
}

/**
 * A ready receiver with a stream started by sender s1 (generation 1).
 * @param overrides - STREAM_START fields to override.
 * @returns State with a starting session.
 */
export function startingState(
    overrides: Partial<StreamStartCommand> = {}
): ReceiverState {
    return run(readyState(), [
        received('s1', { ...START_COMMAND, ...overrides })
    ]).state;
}

/**
 * A ready receiver whose stream rendered its first frame.
 * @param overrides - STREAM_START fields to override.
 * @returns State with a live session.
 */
export function liveState(
    overrides: Partial<StreamStartCommand> = {}
): ReceiverState {
    return run(startingState(overrides), [
        { generation: 1, type: 'StreamRendering' }
    ]).state;
}

/**
 * A ready receiver whose live stream stalled.
 * @returns State with a stalled session.
 */
export function stalledState(): ReceiverState {
    return run(liveState(), [
        { generation: 1, health: 'stalled', type: 'StreamHealthChanged' }
    ]).state;
}

export interface ClockedMachine {
    readonly advance: (ms: number) => void;
    readonly closedAtMs: () => number | null;
    readonly send: (event: ReceiverEvent) => readonly ReceiverEffect[];
    readonly state: () => ReceiverState;
}

/**
 * Run the machine on a clock of its own: it arms, clears and fires the timers
 * the effects name, as the coordinator does.
 * @param initial - Starting state, with no timer armed.
 * @returns Machine that starts at zero milliseconds.
 */
export function clockedMachine(initial: ReceiverState): ClockedMachine {
    const timers = new Map<
        string,
        { readonly dueMs: number; readonly event: ReceiverEvent }
    >();
    let closedAtMs: number | null = null;
    let current = initial;
    let nowMs = 0;

    const send = (event: ReceiverEvent): readonly ReceiverEffect[] => {
        const result = reduceReceiver(current, event);

        current = result.state;

        for (const effect of result.effects) {
            if (effect.type === 'ArmTimer') {
                timers.set(effect.timer, {
                    dueMs: nowMs + effect.delayMs,
                    event: effect.event
                });
            } else if (effect.type === 'ClearTimer') {
                timers.delete(effect.timer);
            } else if (effect.type === 'StopApplication') {
                closedAtMs = nowMs;
            }
        }

        return result.effects;
    };

    const nextDue = (
        untilMs: number
    ): readonly [string, number, ReceiverEvent] | null => {
        const due = [...timers]
            .filter(([, { dueMs }]) => dueMs <= untilMs)
            .sort(([, a], [, b]) => a.dueMs - b.dueMs)[0];

        return due === undefined ? null : [due[0], due[1].dueMs, due[1].event];
    };

    return {
        advance: (ms: number): void => {
            const untilMs = nowMs + ms;

            for (
                let due = nextDue(untilMs);
                due !== null;
                due = nextDue(untilMs)
            ) {
                const [timer, dueMs, event] = due;

                nowMs = dueMs;
                timers.delete(timer);
                send(event);
            }

            nowMs = untilMs;
        },
        closedAtMs: () => closedAtMs,
        send,
        state: () => current
    };
}
