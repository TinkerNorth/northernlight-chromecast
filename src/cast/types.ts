import type { OutgoingMessage } from '../domain/protocol';
import type { DisconnectKind } from '../domain/senderPresence';

export type CafEventType =
    'ready' | 'senderconnected' | 'senderdisconnected' | 'shutdown';

export interface CafMessageLike {
    readonly data: unknown;
    readonly senderId: unknown;
}

export interface CafReceiverOptionsLike {
    customNamespaces?: Record<string, string> | undefined;
    disableIdleTimeout?: boolean | undefined;
    skipPlayersLoad?: boolean | undefined;
}

export interface CafSenderLike {
    readonly id: string;
}

export interface CafContextLike {
    readonly addCustomMessageListener: (
        namespace: string,
        listener: (event: CafMessageLike) => void
    ) => void;
    readonly addEventListener: (
        type: CafEventType,
        listener: (event: object) => void
    ) => void;
    readonly canDisplayType?: (
        mimeType: string,
        codecs?: string,
        width?: number,
        height?: number,
        framerate?: number
    ) => boolean;
    readonly getDeviceCapabilities?: () => object | null | undefined;
    readonly getSenders: () => readonly CafSenderLike[];
    readonly removeCustomMessageListener: (
        namespace: string,
        listener: (event: CafMessageLike) => void
    ) => void;
    readonly removeEventListener: (
        type: CafEventType,
        listener: (event: object) => void
    ) => void;
    readonly sendCustomMessage: (
        namespace: string,
        senderId: string | undefined,
        message: unknown
    ) => void;
    readonly setApplicationState: (statusText: string) => void;
    readonly start: (options?: CafReceiverOptionsLike) => unknown;
    readonly stop: () => void;
}

export interface CafGlobal {
    readonly framework: {
        readonly CastReceiverContext: {
            readonly getInstance: () => CafContextLike;
        };
        readonly CastReceiverOptions: new () => CafReceiverOptionsLike;
        readonly system: {
            readonly DeviceCapabilities?: object;
            readonly DisconnectReason: {
                readonly REQUESTED_BY_SENDER: string;
            };
            readonly EventType: {
                readonly READY: 'ready';
                readonly SENDER_CONNECTED: 'senderconnected';
                readonly SENDER_DISCONNECTED: 'senderdisconnected';
                readonly SHUTDOWN: 'shutdown';
            };
            readonly MessageType: {
                readonly JSON: string;
            };
        };
    };
}

export interface CastCustomMessage {
    readonly data: unknown;
    readonly senderId: string;
}

export interface SenderLeft {
    readonly reason: DisconnectKind;
    readonly remainingSenders: number;
    readonly senderId: string | null;
}

export interface CastSystemCallbacks {
    readonly onReady: (senders: number) => void;
    readonly onSenderConnected: () => void;
    readonly onSenderDisconnected: (event: SenderLeft) => void;
    readonly onShutdown: () => void;
}

export interface CastRuntimePort {
    readonly addCustomMessageListener: (
        namespace: string,
        listener: (message: CastCustomMessage) => void
    ) => () => void;
    readonly broadcastCustomMessage: (
        namespace: string,
        message: OutgoingMessage
    ) => void;
    readonly sendCustomMessage: (
        namespace: string,
        senderId: string,
        message: OutgoingMessage
    ) => void;
    readonly setApplicationState: (text: string) => void;
    readonly start: (namespace: string) => void;
    readonly stopApplication: () => void;
    readonly subscribeSystemEvents: (
        callbacks: CastSystemCallbacks
    ) => () => void;
}
