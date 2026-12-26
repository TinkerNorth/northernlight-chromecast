import type { TimerPort } from '../app/receiver';
import type {
    CastCustomMessage,
    CastRuntimePort,
    CastSystemCallbacks,
    SenderLeft
} from '../cast/types';
import { DISH_NAMESPACE, type OutgoingMessage } from '../domain/protocol';
import type {
    StreamEnginePort,
    StreamIceInput,
    StreamMetricsSnapshot,
    StreamOfferResult,
    StreamStartRequest
} from '../stream/types';
import type { OverlayDisplayModel, OverlayRenderer } from '../ui/overlay';
import type { ProbeScreenRenderer } from '../ui/probeScreen';
import type { ScreenRenderer } from '../ui/screen';

export type FakeCastCall =
    | 'addCustomMessageListener'
    | 'start'
    | 'stopApplication'
    | 'subscribeSystemEvents';

export interface BroadcastMessage {
    readonly message: OutgoingMessage;
    readonly namespace: string;
}

export interface SentMessage {
    readonly message: OutgoingMessage;
    readonly namespace: string;
    readonly senderId: string;
}

export interface FakeCastRuntimeOptions {
    readonly onStart?: ((namespace: string) => void) | undefined;
    readonly publishThrows?: Error | undefined;
    readonly sendThrows?: Error | undefined;
}

export interface FakeCastRuntime {
    readonly applicationStates: string[];
    readonly broadcasts: BroadcastMessage[];
    readonly calls: FakeCastCall[];
    readonly deliver: (message: CastCustomMessage, namespace?: string) => void;
    readonly emitReady: (senders: number) => void;
    readonly emitSenderConnected: () => void;
    readonly emitSenderDisconnected: (event: SenderLeft) => void;
    readonly emitShutdown: () => void;
    readonly listenerCount: () => number;
    readonly port: CastRuntimePort;
    readonly sent: SentMessage[];
    readonly setSendThrows: (error: Error | undefined) => void;
    readonly startedWith: string[];
    readonly stopCalls: () => number;
}

export interface FakeOverlayRenderer {
    readonly hideCalls: () => number;
    readonly overlay: OverlayRenderer;
    readonly rendered: OverlayDisplayModel[];
}

export interface FakeRenderer {
    readonly hiddenStates: boolean[];
    readonly renderer: ScreenRenderer;
    readonly statuses: string[];
}

export interface FakeProbeRenderer {
    readonly renderer: ProbeScreenRenderer;
    readonly rows: [string, string][];
    readonly statuses: string[];
    readonly versions: string[];
}

export interface FakeStreamEngineOptions {
    readonly onAddIce?:
        | ((sessionId: string, candidate: StreamIceInput) => Promise<void>)
        | undefined;
    readonly onApplyAnswer?:
        ((sessionId: string, sdp: string) => Promise<void>) | undefined;
    readonly onGetMetrics?: (() => Promise<StreamMetricsSnapshot>) | undefined;
    readonly onSetSyncDelay?: ((videoSyncDelayMs: number) => void) | undefined;
    readonly onStart?:
        | ((request: StreamStartRequest) => Promise<StreamOfferResult>)
        | undefined;
    readonly onStop?: (() => void) | undefined;
}

export interface FakeStreamEngine {
    readonly answers: { readonly sdp: string; readonly sessionId: string }[];
    readonly ice: {
        readonly candidate: StreamIceInput;
        readonly sessionId: string;
    }[];
    readonly port: StreamEnginePort;
    readonly starts: StreamStartRequest[];
    readonly stopCalls: () => number;
    readonly syncDelays: number[];
}

export interface FakeTimers {
    readonly fire: (ms: number) => void;
    readonly fireAll: () => void;
    readonly pending: () => number;
    readonly pendingDelays: () => number[];
    readonly port: TimerPort;
    readonly scheduledDelays: number[];
}

/**
 * Create an in-memory Cast runtime that records calls, namespaces and replies.
 * @param options - Optional hooks to simulate send or startup failures.
 * @returns The fake and its port.
 */
export function createFakeCastRuntime(
    options: FakeCastRuntimeOptions = {}
): FakeCastRuntime {
    const applicationStates: string[] = [];
    const broadcasts: BroadcastMessage[] = [];
    const calls: FakeCastCall[] = [];
    const sent: SentMessage[] = [];
    const startedWith: string[] = [];
    const messageListeners = new Map<
        string,
        Set<(message: CastCustomMessage) => void>
    >();
    const systemListeners = new Set<CastSystemCallbacks>();
    let sendThrows = options.sendThrows;
    let stops = 0;

    const listenersFor = (
        namespace: string
    ): Set<(message: CastCustomMessage) => void> => {
        const existing = messageListeners.get(namespace);

        if (existing !== undefined) {
            return existing;
        }

        const created = new Set<(message: CastCustomMessage) => void>();

        messageListeners.set(namespace, created);

        return created;
    };
    const forEachSystem = (
        call: (callbacks: CastSystemCallbacks) => void
    ): void => {
        for (const callbacks of [...systemListeners]) {
            call(callbacks);
        }
    };

    return {
        applicationStates,
        broadcasts,
        calls,
        deliver: (message, namespace = DISH_NAMESPACE): void => {
            const listeners = messageListeners.get(namespace);

            if (listeners === undefined) {
                return;
            }

            for (const listener of [...listeners]) {
                listener(message);
            }
        },
        emitReady: (senders): void => {
            forEachSystem((callbacks) => {
                callbacks.onReady(senders);
            });
        },
        emitSenderConnected: (): void => {
            forEachSystem((callbacks) => {
                callbacks.onSenderConnected();
            });
        },
        emitSenderDisconnected: (event): void => {
            forEachSystem((callbacks) => {
                callbacks.onSenderDisconnected(event);
            });
        },
        emitShutdown: (): void => {
            forEachSystem((callbacks) => {
                callbacks.onShutdown();
            });
        },
        listenerCount: (): number => {
            let count = systemListeners.size;

            for (const listeners of messageListeners.values()) {
                count += listeners.size;
            }

            return count;
        },
        port: {
            addCustomMessageListener: (namespace, listener) => {
                calls.push('addCustomMessageListener');

                const listeners = listenersFor(namespace);

                listeners.add(listener);

                return (): void => {
                    listeners.delete(listener);
                };
            },
            broadcastCustomMessage: (namespace, message): void => {
                broadcasts.push({ message, namespace });

                if (options.publishThrows !== undefined) {
                    throw options.publishThrows;
                }
            },
            sendCustomMessage: (namespace, senderId, message): void => {
                const entry: SentMessage = { message, namespace, senderId };

                sent.push(entry);

                if (sendThrows !== undefined) {
                    throw sendThrows;
                }
            },
            setApplicationState: (text): void => {
                applicationStates.push(text);

                if (options.publishThrows !== undefined) {
                    throw options.publishThrows;
                }
            },
            start: (namespace): void => {
                calls.push('start');
                startedWith.push(namespace);

                if (options.onStart !== undefined) {
                    options.onStart(namespace);
                }
            },
            stopApplication: (): void => {
                calls.push('stopApplication');
                stops += 1;
            },
            subscribeSystemEvents: (callbacks) => {
                calls.push('subscribeSystemEvents');
                systemListeners.add(callbacks);

                return (): void => {
                    systemListeners.delete(callbacks);
                };
            }
        },
        sent,
        setSendThrows: (error): void => {
            sendThrows = error;
        },
        startedWith,
        stopCalls: (): number => stops
    };
}

/**
 * Create an overlay renderer fake recording renders and hide calls.
 * @returns The fake and its OverlayRenderer port.
 */
export function createFakeOverlayRenderer(): FakeOverlayRenderer {
    const rendered: OverlayDisplayModel[] = [];
    let hides = 0;

    return {
        hideCalls: (): number => hides,
        overlay: {
            hide: (): void => {
                hides += 1;
            },
            render: (model: OverlayDisplayModel): void => {
                rendered.push(model);
            }
        },
        rendered
    };
}

/**
 * Create a receiver screen that records what it was asked to show.
 * @returns The fake and its renderer.
 */
export function createFakeRenderer(): FakeRenderer {
    const hiddenStates: boolean[] = [];
    const statuses: string[] = [];

    return {
        hiddenStates,
        renderer: {
            setHidden: (hidden): void => {
                hiddenStates.push(hidden);
            },
            setStatus: (text): void => {
                statuses.push(text);
            }
        },
        statuses
    };
}

/**
 * Create a probe page screen that records what it was asked to show.
 * @returns The fake and its renderer.
 */
export function createFakeProbeRenderer(): FakeProbeRenderer {
    const rows: [string, string][] = [];
    const statuses: string[] = [];
    const versions: string[] = [];

    return {
        renderer: {
            addRow: (label, text): void => {
                rows.push([label, text]);
            },
            setStatus: (text): void => {
                statuses.push(text);
            },
            setVersion: (text): void => {
                versions.push(text);
            }
        },
        rows,
        statuses,
        versions
    };
}

/**
 * Create an in-memory stream engine fake for receiver coordinator tests.
 * @param options - Optional lifecycle hooks.
 * @returns The fake and its StreamEnginePort.
 */
export function createFakeStreamEngine(
    options: FakeStreamEngineOptions = {}
): FakeStreamEngine {
    const answers: { readonly sdp: string; readonly sessionId: string }[] = [];
    const ice: {
        readonly candidate: StreamIceInput;
        readonly sessionId: string;
    }[] = [];
    const starts: StreamStartRequest[] = [];
    const syncDelays: number[] = [];
    let stops = 0;

    return {
        answers,
        ice,
        port: {
            addIceCandidate: async (sessionId, candidate): Promise<void> => {
                ice.push({ candidate, sessionId });

                if (options.onAddIce !== undefined) {
                    await options.onAddIce(sessionId, candidate);
                }
            },
            applyAnswer: async (sessionId, sdp): Promise<void> => {
                answers.push({ sdp, sessionId });

                if (options.onApplyAnswer !== undefined) {
                    await options.onApplyAnswer(sessionId, sdp);
                }
            },
            getMetrics: async (): Promise<StreamMetricsSnapshot> => {
                if (options.onGetMetrics !== undefined) {
                    return options.onGetMetrics();
                }

                return Object.freeze({
                    metrics: null,
                    mode: null,
                    sessionId: null,
                    state: 'idle'
                });
            },
            setSyncDelay: (videoSyncDelayMs): void => {
                syncDelays.push(videoSyncDelayMs);
                options.onSetSyncDelay?.(videoSyncDelayMs);
            },
            start: async (request): Promise<StreamOfferResult> => {
                starts.push(request);

                if (options.onStart !== undefined) {
                    return options.onStart(request);
                }

                return Object.freeze({
                    sdp: `v=0\r\n;offer-${request.sessionId}`,
                    sessionId: request.sessionId
                });
            },
            stop: (): void => {
                stops += 1;
                options.onStop?.();
            }
        },
        starts,
        stopCalls: (): number => stops,
        syncDelays
    };
}

/**
 * Create timers that only fire when the test says so and record every delay.
 * fire(ms) fires only the pending timers armed with that delay.
 * @returns The fake and its port.
 */
export function createFakeTimers(): FakeTimers {
    const scheduledDelays: number[] = [];
    const timers = new Map<
        number,
        { readonly callback: () => void; readonly ms: number }
    >();
    let nextId = 1;

    return {
        fire: (ms: number): void => {
            const due = [...timers].filter(([, entry]) => entry.ms === ms);

            for (const [id, entry] of due) {
                timers.delete(id);
                entry.callback();
            }
        },
        fireAll: (): void => {
            const due = [...timers.values()];

            timers.clear();

            for (const entry of due) {
                entry.callback();
            }
        },
        pending: (): number => timers.size,
        pendingDelays: (): number[] =>
            [...timers.values()].map((entry) => entry.ms),
        port: {
            clear: (id): void => {
                timers.delete(id);
            },
            schedule: (callback, ms): number => {
                const id = nextId;

                nextId += 1;
                scheduledDelays.push(ms);
                timers.set(id, { callback, ms });

                return id;
            }
        },
        scheduledDelays
    };
}
