import type { CastMessage, CastPayload } from './castMessage.ts';
import type { AuthChallenge } from './deviceAuth.ts';
import { MAX_LOGGED_ID_LENGTH } from './limits.ts';
import { clip } from './logText.ts';
import type { TallyKind } from './tally.ts';

/** The namespaces of the Cast platform itself. */
export const NAMESPACE = Object.freeze({
    CONNECTION: 'urn:x-cast:com.google.cast.tp.connection',
    DEVICE_AUTH: 'urn:x-cast:com.google.cast.tp.deviceauth',
    HEARTBEAT: 'urn:x-cast:com.google.cast.tp.heartbeat',
    RECEIVER: 'urn:x-cast:com.google.cast.receiver'
});

export const PLATFORM_ID = 'receiver-0';

const BROADCAST_ID = '*';

export type JsonObject = Readonly<Record<string, unknown>>;

/** A sender endpoint: a source id on one TLS connection. */
export interface Peer {
    readonly connectionId: string;
    readonly peerId: string;
}

/** The running app. Its session id is also its transport id. */
export interface RunningApp {
    readonly namespaces: readonly string[];
    readonly sessionId: string;
    readonly statusText: string;
}

export interface PendingRequest extends Peer {
    readonly requestId: number;
}

export interface PendingLaunch {
    readonly requests: readonly PendingRequest[];
    readonly sessionId: string;
}

/** Everything the stand-in device knows. Its one writer is reduceDevice. */
export interface DeviceState {
    readonly app: RunningApp | null;
    readonly appPeers: readonly Peer[];
    readonly launch: PendingLaunch | null;
    readonly platformPeers: readonly Peer[];
}

export const INITIAL_DEVICE_STATE: DeviceState = Object.freeze({
    app: null,
    appPeers: [],
    launch: null,
    platformPeers: []
});

export interface MessageReceived {
    readonly connectionId: string;
    /** An id nothing else has, for the session a LAUNCH may open. */
    readonly freshId: string;
    readonly message: CastMessage;
    readonly type: 'MessageReceived';
}

export type AppEvent =
    | {
          readonly namespace: string;
          readonly senderId: string | null;
          readonly sessionId: string;
          readonly text: string;
          readonly type: 'AppSent';
      }
    | {
          readonly namespaces: readonly string[];
          readonly sessionId: string;
          readonly type: 'AppStarted';
      }
    | {
          readonly sessionId: string;
          readonly text: string;
          readonly type: 'AppStatusChanged';
      }
    | { readonly sessionId: string; readonly type: 'AppEnded' };

export type DeviceEvent =
    | AppEvent
    | MessageReceived
    | { readonly connectionId: string; readonly type: 'ConnectionLost' };

/** What the bridge tells the page through the CAF stand-in. */
export type PageCommand =
    | {
          readonly namespace: string;
          readonly senderId: string;
          /**
           * The JSON as the sender wrote it, for the page to read. Written once
           * more it could be longer, or too deep to be written at all.
           */
          readonly text: string;
          readonly type: 'message';
      }
    | {
          readonly reason: 'requested_by_sender' | 'unknown';
          /** Those that are left: the page knows who was there. */
          readonly senders: readonly string[];
          readonly type: 'sendersLeft';
      }
    | {
          readonly senderId: string;
          readonly senders: readonly string[];
          readonly type: 'senderConnected';
      }
    | { readonly senders: readonly string[]; readonly type: 'ready' };

export type DeviceEffect =
    | {
          readonly challenge: AuthChallenge;
          readonly connectionId: string;
          readonly from: string;
          readonly to: string;
          readonly type: 'Authenticate';
      }
    | {
          readonly command: PageCommand;
          /**
           * The connection it counts for when the page does not keep up, or
           * null for what the page must hear.
           */
          readonly connectionId: string | null;
          readonly type: 'ToPage';
      }
    | {
          readonly connectionId: string;
          readonly message: CastMessage;
          readonly type: 'Send';
      }
    | { readonly sessionId: string; readonly type: 'CloseApp' | 'OpenApp' }
    | {
          readonly kind: TallyKind;
          readonly text: string;
          readonly type: 'Count';
      };

export interface DeviceReduction {
    readonly effects: readonly DeviceEffect[];
    readonly state: DeviceState;
}

/**
 * Build the Cast sender id the receiver page sees. Every sender library calls
 * itself sender-0 or similar, so the connection is part of it.
 * @param peer - Sender endpoint.
 * @returns Sender id.
 */
export function senderIdOf(peer: Peer): string {
    return `${peer.connectionId}:${peer.peerId}`;
}

/**
 * List the ids of the senders connected to the app.
 * @param state - Device state.
 * @returns Sender ids, oldest first.
 */
export function senderIds(state: DeviceState): readonly string[] {
    return state.appPeers.map(senderIdOf);
}

/**
 * Compare two sender endpoints.
 * @param a - One endpoint.
 * @param b - Another endpoint.
 * @returns True when they are the same.
 */
export function samePeer(a: Peer, b: Peer): boolean {
    return a.connectionId === b.connectionId && a.peerId === b.peerId;
}

/**
 * Count the entries that are not the first of their connection.
 * @param entries - Entries of one kind.
 * @returns How many.
 */
function countExtras(entries: readonly Peer[]): number {
    return (
        entries.length -
        new Set(entries.map(({ connectionId }) => connectionId)).size
    );
}

/**
 * Tell whether one more entry of a TLS connection fits in a list. Its first
 * always does, so that no other connection can keep it out.
 * @param entries - The list it goes in.
 * @param others - Entries of other kinds that share the limits.
 * @param connectionId - The TLS connection.
 * @param limits - Most entries that are not the first of their connection.
 * @param limits.each - For one connection.
 * @param limits.total - In all.
 * @returns True when it fits.
 */
export function hasRoom(
    entries: readonly Peer[],
    others: readonly Peer[],
    connectionId: string,
    limits: { readonly each: number; readonly total: number }
): boolean {
    const isOwn = (entry: Peer): boolean => entry.connectionId === connectionId;

    if (!entries.some(isOwn)) {
        return true;
    }

    return (
        countExtras(entries) + countExtras(others) < limits.total &&
        countExtras(entries.filter(isOwn)) + countExtras(others.filter(isOwn)) <
            limits.each
    );
}

/**
 * Build the effect that sends JSON to a sender.
 * @param to - Recipient.
 * @param from - Local endpoint it comes from.
 * @param namespace - Message namespace.
 * @param body - JSON body.
 * @returns Send effect.
 */
export function send(
    to: Peer,
    from: string,
    namespace: string,
    body: unknown
): DeviceEffect {
    return sendText(to, from, namespace, JSON.stringify(body));
}

/**
 * Build the effect that sends text to a sender.
 * @param to - Recipient.
 * @param from - Local endpoint it comes from.
 * @param namespace - Message namespace.
 * @param text - Message text.
 * @returns Send effect.
 */
export function sendText(
    to: Peer,
    from: string,
    namespace: string,
    text: string
): DeviceEffect {
    return {
        connectionId: to.connectionId,
        message: {
            destinationId: to.peerId,
            namespace,
            payload: { kind: 'string', text },
            sourceId: from
        },
        type: 'Send'
    };
}

/**
 * Address every TLS connection some peers are on, once each.
 * @param peers - Peers.
 * @returns One broadcast recipient per connection.
 */
export function everyConnection(peers: readonly Peer[]): readonly Peer[] {
    return [...new Set(peers.map((peer) => peer.connectionId))].map(
        (connectionId) => ({ connectionId, peerId: BROADCAST_ID })
    );
}

/**
 * Parse a payload that must be a JSON object.
 * @param payload - Message payload.
 * @returns The object, or null when it is anything else.
 */
export function parseObject(payload: CastPayload): JsonObject | null {
    const value = payload.kind === 'string' ? parseJson(payload.text) : null;

    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : null;
}

/**
 * Parse JSON text.
 * @param text - JSON text.
 * @returns The value, or undefined when the text is not JSON.
 */
export function parseJson(text: string): unknown {
    try {
        const value: unknown = JSON.parse(text);

        return value;
    } catch {
        return undefined;
    }
}

/**
 * Leave the state alone and say why a message was dropped.
 * @param state - Device state.
 * @param event - The dropped message.
 * @param kind - What it is counted as.
 * @param why - Reason.
 * @returns Reduction.
 */
export function drop(
    state: DeviceState,
    event: MessageReceived,
    kind: TallyKind,
    why: string
): DeviceReduction {
    const { destinationId, namespace, sourceId } = event.message;
    const [from, to, on] = [sourceId, destinationId, namespace].map((id) =>
        clip(id, MAX_LOGGED_ID_LENGTH)
    );

    return {
        effects: [
            {
                kind,
                text: `${event.connectionId}: dropped a message from ${String(from)} to ${String(to)} on ${String(on)}: ${why}`,
                type: 'Count'
            }
        ],
        state
    };
}
