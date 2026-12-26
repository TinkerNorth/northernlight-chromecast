import type { CastRuntimePort } from '../cast/types';
import {
    DISH_NAMESPACE,
    type DisplaySize,
    type OutgoingMessage
} from '../domain/protocol';
import {
    INITIAL_RECEIVER_STATE,
    type ReceiverEvent,
    type ReceiverState,
    type TimerName
} from '../domain/receiverState';
import type { ScreenView, StatusSnapshot } from '../domain/receiverView';
import { deepFreeze } from '../domain/report';
import type { ScreenWords } from '../domain/words';
import type { ProbeCancelController, ProbeRunner } from '../probe/runProbe';
import type { StreamEnginePort } from '../stream/types';
import type { ScreenRenderer } from '../ui/screen';
import type { StreamHudPort } from './streamHud';

export interface TimerPort {
    readonly clear: (id: number) => void;
    readonly schedule: (callback: () => void, ms: number) => number;
}

export interface ReceiverDependencies {
    readonly castRuntime: CastRuntimePort;
    readonly display: DisplaySize | null;
    readonly hud: StreamHudPort;
    readonly renderer: ScreenRenderer;
    readonly runProbe: ProbeRunner;
    readonly streamEngine: StreamEnginePort;
    readonly timers: TimerPort;
    readonly version: string;
    readonly words: ScreenWords;
}

/**
 * The coordinator's working record: the injected ports, the published state
 * snapshot and the handles of the resources its effects own. `state` has one
 * writer, the dispatch loop in receiver.ts; every other module only reads it.
 */
export interface ReceiverRuntime extends ReceiverDependencies {
    applicationState: string | null;
    broadcastStatus: StatusSnapshot | null;
    readonly cleanups: (() => void)[];
    readonly dispatch: (event: ReceiverEvent) => void;
    probeCancel: ProbeCancelController | null;
    screenView: ScreenView | null;
    state: ReceiverState;
    readonly timerIds: Record<TimerName, number | null>;
}

export type ReceiverStep = (rt: ReceiverRuntime, event: ReceiverEvent) => void;

/**
 * Create the coordinator's working record. Events run to completion one at a
 * time: an event raised while another is being handled waits its turn, so the
 * effects of one transition are never interleaved with the next.
 * @param deps - Injected receiver dependencies.
 * @param step - Handles one event: reduce, publish, run effects.
 * @returns A fresh ReceiverRuntime in the created state.
 */
export function createReceiverRuntime(
    deps: ReceiverDependencies,
    step: ReceiverStep
): ReceiverRuntime {
    const queue: ReceiverEvent[] = [];
    let draining = false;
    const rt: ReceiverRuntime = {
        ...deps,
        applicationState: null,
        broadcastStatus: null,
        cleanups: [],
        dispatch: (event: ReceiverEvent): void => {
            queue.push(event);

            if (draining) {
                return;
            }

            draining = true;

            try {
                for (
                    let next = queue.shift();
                    next !== undefined;
                    next = queue.shift()
                ) {
                    step(rt, next);
                }
            } finally {
                draining = false;
            }
        },
        probeCancel: null,
        screenView: null,
        state: INITIAL_RECEIVER_STATE,
        timerIds: { leave: null, stall: null, start: null }
    };

    return rt;
}

/**
 * Run a port call that must never abort a transition half way: a throwing
 * Cast runtime or stream engine leaves nobody to report to.
 * @param action - Port call.
 */
export function attempt(action: () => void): void {
    try {
        action();
    } catch {
        // Nothing can be told to anyone when a port itself fails.
    }
}

/**
 * Send a deeply frozen message to one sender on the Dish Cast namespace.
 * @param rt - Receiver runtime.
 * @param senderId - Recipient sender id.
 * @param message - Outgoing message.
 */
export function send(
    rt: ReceiverRuntime,
    senderId: string,
    message: OutgoingMessage
): void {
    attempt(() => {
        rt.castRuntime.sendCustomMessage(
            DISH_NAMESPACE,
            senderId,
            deepFreeze(message)
        );
    });
}

/**
 * Report whether work started for a stream generation still belongs to the
 * active session. It reads the published snapshot and never dispatches, so
 * the relays the frame path can call stay out of the state machine.
 * @param rt - Receiver runtime.
 * @param generation - Stream generation captured when the work started.
 * @returns True while that generation's session is the active one.
 */
export function isCurrentGeneration(
    rt: ReceiverRuntime,
    generation: number
): boolean {
    return rt.state.session?.generation === generation;
}
