import type { CastCustomMessage, CastSystemCallbacks } from '../cast/types';
import { DISH_NAMESPACE, parseCommand } from '../domain/protocol';
import { reduceReceiver } from '../domain/receiverReducer';
import type { ReceiverEvent } from '../domain/receiverState';
import { executeEffect } from './receiverEffects';
import { publish } from './receiverProjection';
import {
    createReceiverRuntime,
    type ReceiverDependencies,
    type ReceiverRuntime
} from './receiverRuntime';

export { MAX_PROBE_WAITERS } from '../domain/receiverState';
export type { ProbeRunner } from '../probe/runProbe';
export type { ReceiverDependencies, TimerPort } from './receiverRuntime';

export interface Receiver {
    readonly shutdown: () => void;
    readonly start: () => void;
}

/**
 * Handle one event: let the machine decide, publish the new state once, then
 * run the effects it returned, in order. This is the only writer of the state.
 * @param rt - Receiver runtime.
 * @param event - What happened.
 */
function step(rt: ReceiverRuntime, event: ReceiverEvent): void {
    const previous = rt.state;
    const result = reduceReceiver(previous, event);

    rt.state = result.state;

    if (result.state !== previous) {
        publish(rt);
    }

    for (const effect of result.effects) {
        executeEffect(rt, effect);
    }
}

/**
 * Turn one custom message into an event: ignore it after shutdown, report a
 * message that does not parse, otherwise pass the parsed command on.
 * @param rt - Receiver runtime.
 * @param message - Custom message from a sender.
 */
function handleMessage(rt: ReceiverRuntime, message: CastCustomMessage): void {
    if (rt.state.lifecycle === 'stopped') {
        return;
    }

    const parsed = parseCommand(message.data);

    rt.dispatch(
        parsed.ok
            ? {
                  command: parsed.command,
                  senderId: message.senderId,
                  type: 'CommandReceived'
              }
            : {
                  error: parsed.error,
                  requestId: parsed.requestId,
                  senderId: message.senderId,
                  type: 'CommandRejected'
              }
    );
}

/**
 * Build the CAF system event callbacks: each only raises its event.
 * @param rt - Receiver runtime.
 * @returns System callbacks.
 */
function createSystemCallbacks(rt: ReceiverRuntime): CastSystemCallbacks {
    return {
        onReady: (senders): void => {
            rt.dispatch({ senders, type: 'CastReady' });
        },
        onSenderConnected: (): void => {
            rt.dispatch({ type: 'SenderConnected' });
        },
        onSenderDisconnected: (event): void => {
            rt.dispatch({ ...event, type: 'SenderDisconnected' });
        },
        onShutdown: (): void => {
            rt.dispatch({ type: 'ShutdownRequested' });
        }
    };
}

/**
 * Start the receiver once: subscribe to CAF system events
 * and the Dish Cast namespace, then start CAF. Any failure shuts the receiver
 * down, which releases the subscriptions, before rethrowing.
 * @param rt - Receiver runtime.
 */
function startReceiver(rt: ReceiverRuntime): void {
    if (rt.state.lifecycle !== 'created') {
        return;
    }

    rt.dispatch({ type: 'Started' });

    try {
        rt.cleanups.push(
            rt.castRuntime.subscribeSystemEvents(createSystemCallbacks(rt))
        );
        rt.cleanups.push(
            rt.castRuntime.addCustomMessageListener(
                DISH_NAMESPACE,
                (message) => {
                    handleMessage(rt, message);
                }
            )
        );
        rt.castRuntime.start(DISH_NAMESPACE);
    } catch (error) {
        rt.dispatch({ type: 'ShutdownRequested' });
        throw error;
    }
}

/**
 * Create the Cast receiver. Its life cycle is the pure state machine in
 * src/domain/receiverReducer.ts; this coordinator turns Cast messages, Cast
 * system events, timers and engine callbacks into events, publishes each new
 * state once and runs the effects the machine returns.
 * @param deps - Cast runtime, screen, probe runner, stream engine, timers, screen size, version and the TV's words.
 * @returns Frozen Receiver.
 */
export function createReceiver(deps: ReceiverDependencies): Receiver {
    const rt = createReceiverRuntime(deps, step);

    return Object.freeze({
        shutdown: (): void => {
            rt.dispatch({ type: 'ShutdownRequested' });
        },
        start: (): void => {
            startReceiver(rt);
        }
    });
}
