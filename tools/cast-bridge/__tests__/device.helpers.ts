import type { CastMessage } from '../castMessage.ts';
import { reduceDevice } from '../device.ts';
import {
    INITIAL_DEVICE_STATE,
    NAMESPACE,
    type DeviceEffect,
    type DeviceEvent,
    type DeviceState
} from '../deviceModel.ts';

export const APP_ID = '504F4E7F';
export const APP_NAMESPACE = 'urn:x-cast:com.example.app';
export const SESSION = 'session-1';

export interface Run {
    readonly effects: readonly DeviceEffect[];
    readonly state: DeviceState;
}

/**
 * Reduce events in order, collecting every effect.
 * @param state - Starting state.
 * @param events - Events in order.
 * @returns Final state and all effects.
 */
export function run(state: DeviceState, events: readonly DeviceEvent[]): Run {
    const effects: DeviceEffect[] = [];
    let current = state;

    for (const event of events) {
        const result = reduceDevice(current, event, APP_ID);

        current = result.state;
        effects.push(...result.effects);
    }

    return { effects, state: current };
}

/** Where a message comes from and goes to. */
interface Route {
    /** TLS connection (default c1). */
    readonly connectionId?: string;
    /** Source id (default sender-0). */
    readonly from?: string;
    /** Destination id (default receiver-0). */
    readonly to?: string;
}

/**
 * Build the event a JSON message from a sender becomes.
 * @param namespace - Message namespace.
 * @param body - JSON body.
 * @param route - Where it comes from and goes to.
 * @returns MessageReceived event.
 */
export function message(
    namespace: string,
    body: unknown,
    route: Route = {}
): DeviceEvent {
    return textMessage(namespace, JSON.stringify(body), route);
}

/**
 * Build the event a text from a sender becomes.
 * @param namespace - Message namespace.
 * @param text - Text, which may be JSON.
 * @param route - Where it comes from and goes to.
 * @returns MessageReceived event.
 */
export function textMessage(
    namespace: string,
    text: string,
    route: Route = {}
): DeviceEvent {
    return {
        connectionId: route.connectionId ?? 'c1',
        freshId: SESSION,
        message: {
            destinationId: route.to ?? 'receiver-0',
            namespace,
            payload: { kind: 'string', text },
            sourceId: route.from ?? 'sender-0'
        },
        type: 'MessageReceived'
    };
}

/**
 * Build a CONNECT.
 * @param to - Endpoint to connect to.
 * @param connectionId - TLS connection.
 * @returns MessageReceived event.
 */
export function connect(to = 'receiver-0', connectionId = 'c1'): DeviceEvent {
    return message(
        NAMESPACE.CONNECTION,
        { type: 'CONNECT' },
        { connectionId, to }
    );
}

/**
 * Build a request on the receiver namespace.
 * @param body - Request body.
 * @param connectionId - TLS connection.
 * @returns MessageReceived event.
 */
export function request(body: unknown, connectionId = 'c1'): DeviceEvent {
    return message(NAMESPACE.RECEIVER, body, { connectionId });
}

export const LAUNCH = request({ appId: APP_ID, requestId: 1, type: 'LAUNCH' });

export const STARTED: DeviceEvent = {
    namespaces: [APP_NAMESPACE],
    sessionId: SESSION,
    type: 'AppStarted'
};

/**
 * A device with one sender connected to its platform.
 * @returns State.
 */
export function connectedState(): DeviceState {
    return run(INITIAL_DEVICE_STATE, [connect()]).state;
}

/**
 * A device that is opening the app for sender c1.
 * @returns State.
 */
export function launchingState(): DeviceState {
    return run(connectedState(), [LAUNCH]).state;
}

/**
 * A device whose app runs, with sender c1 connected to it.
 * @returns State.
 */
export function runningState(): DeviceState {
    return run(launchingState(), [STARTED, connect(SESSION)]).state;
}

/** A sent message with its JSON body parsed. */
export interface SentJson {
    readonly body: unknown;
    readonly connectionId: string;
    readonly from: string;
    readonly namespace: string;
    readonly to: string;
}

/**
 * Read the JSON messages among some effects.
 * @param effects - Effects.
 * @returns Sent messages, in order.
 */
export function sentJson(
    effects: readonly DeviceEffect[]
): readonly SentJson[] {
    return effects.flatMap((effect) =>
        effect.type === 'Send'
            ? [
                  {
                      body: bodyOf(effect.message),
                      connectionId: effect.connectionId,
                      from: effect.message.sourceId,
                      namespace: effect.message.namespace,
                      to: effect.message.destinationId
                  }
              ]
            : []
    );
}

/**
 * Parse the JSON body of a message.
 * @param sent - Message.
 * @returns Parsed body, or null for bytes.
 */
export function bodyOf(sent: CastMessage): unknown {
    return sent.payload.kind === 'string'
        ? JSON.parse(sent.payload.text)
        : null;
}

/**
 * Read the commands to the page among some effects.
 * @param effects - Effects.
 * @returns Commands, in order.
 */
export function pageCommands(
    effects: readonly DeviceEffect[]
): readonly unknown[] {
    return effects.flatMap((effect) =>
        effect.type === 'ToPage' ? [effect.command] : []
    );
}
