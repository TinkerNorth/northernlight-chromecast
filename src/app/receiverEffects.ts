import {
    isStreamEffect,
    type ReceiverCoreEffect,
    type ReceiverEffect,
    type ReceiverEvent,
    type TimerName
} from '../domain/receiverState';
import { buildStatusMessage, deriveStatus } from '../domain/receiverView';
import { describeError } from '../domain/report';
import { createProbeCancelController } from '../probe/cancel';
import type { ProbeCancelController } from '../probe/runProbe';
import { attempt, send, type ReceiverRuntime } from './receiverRuntime';
import { executeStreamEffect } from './receiverStreamEffects';

/**
 * Cancel one named timer if it is armed.
 * @param rt - Receiver runtime.
 * @param timer - Timer to clear.
 */
function clearNamedTimer(rt: ReceiverRuntime, timer: TimerName): void {
    const id = rt.timerIds[timer];

    if (id !== null) {
        rt.timers.clear(id);
        rt.timerIds[timer] = null;
    }
}

/**
 * Arm one named timer, replacing a pending one. When it fires it only raises
 * its event: the machine decides what an elapsed bound means.
 * @param rt - Receiver runtime.
 * @param effect - ArmTimer effect.
 */
function armTimer(
    rt: ReceiverRuntime,
    effect: Extract<ReceiverCoreEffect, { readonly type: 'ArmTimer' }>
): void {
    clearNamedTimer(rt, effect.timer);
    rt.timerIds[effect.timer] = rt.timers.schedule(() => {
        rt.timerIds[effect.timer] = null;
        rt.dispatch(effect.event);
    }, effect.delayMs);
}

/**
 * Run one probe: it starts a microtask after it was requested, so a receiver
 * that stops at once never starts it, and it reports its result to the machine
 * as an event. A cancelled run reports nothing: by the time it settles, the
 * machine may be waiting for another.
 * @param rt - Receiver runtime.
 * @param controller - Cancellation controller for this run.
 * @returns A promise that settles once the run has been reported.
 */
async function runProbeOnce(
    rt: ReceiverRuntime,
    controller: ProbeCancelController
): Promise<void> {
    await Promise.resolve();

    if (controller.signal.isCancelled()) {
        return;
    }

    let result: ReceiverEvent;

    try {
        const report = await rt.runProbe(() => undefined, controller.signal);

        result = { report, type: 'ProbeSucceeded' };
    } catch (error) {
        result = { message: describeError(error), type: 'ProbeFailed' };
    }

    if (!controller.signal.isCancelled()) {
        rt.dispatch(result);
    }
}

/**
 * Run registered cleanups newest first, isolating failures so one throwing
 * cleanup never leaves later listeners attached.
 * @param cleanups - Registered cleanups; emptied in place.
 */
function runCleanups(cleanups: (() => void)[]): void {
    for (const cleanup of cleanups.splice(0).reverse()) {
        attempt(cleanup);
    }
}

/**
 * Run one effect the machine returned. This and the stream effects it passes
 * on are the only places the receiver touches its ports.
 * @param rt - Receiver runtime.
 * @param effect - Effect to run.
 */
export function executeEffect(
    rt: ReceiverRuntime,
    effect: ReceiverEffect
): void {
    if (isStreamEffect(effect)) {
        executeStreamEffect(rt, effect);

        return;
    }

    switch (effect.type) {
        case 'ArmTimer':
            armTimer(rt, effect);
            break;
        case 'CancelProbe':
            rt.probeCancel?.cancel();
            rt.probeCancel = null;
            break;
        case 'ClearTimer':
            clearNamedTimer(rt, effect.timer);
            break;
        case 'ReleaseListeners':
            runCleanups(rt.cleanups);
            break;
        case 'ReplyStatus':
            send(
                rt,
                effect.senderId,
                buildStatusMessage(deriveStatus(rt.state), rt, effect.requestId)
            );
            break;
        case 'Send':
            send(rt, effect.senderId, effect.message);
            break;
        case 'StartProbe':
            rt.probeCancel = createProbeCancelController();
            void runProbeOnce(rt, rt.probeCancel);
            break;
        case 'StopApplication':
            attempt(() => {
                rt.castRuntime.stopApplication();
            });
            break;
    }
}
