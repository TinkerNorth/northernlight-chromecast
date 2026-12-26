export const CAF_SDK_URL =
    'https://www.gstatic.com/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js';

/**
 * Browser-side stand-in for the Cast Application Framework. It records what
 * the receiver starts with and sends (replies to one sender apart from
 * broadcasts to all, plus every application state text), enforces
 * registration before start and the 64 KB custom message payload limit,
 * tracks active listeners, and lets tests deliver messages and system events.
 * `observe` hands every start, message, state text and stop to a listener as it
 * happens: tools/cast-bridge connects the page to real senders with it.
 */
export const CAF_STUB = `
(() => {
    const applicationStates = [];
    const broadcasts = [];
    const customListeners = new Map();
    const observers = [];
    const systemListeners = new Map();
    const sent = [];
    let listenerAddedAfterStart = false;
    let senders = [{ id: 'sender-1' }];
    let started = null;
    let stops = 0;
    const notify = (event) => {
        for (const observer of observers) {
            observer(event);
        }
    };
    const listenersFor = (map, key) => {
        if (!map.has(key)) {
            map.set(key, new Set());
        }
        return map.get(key);
    };
    const countListeners = (map) => {
        let total = 0;
        for (const set of map.values()) {
            total += set.size;
        }
        return total;
    };
    const context = {
        addCustomMessageListener: (namespace, listener) => {
            if (started !== null) {
                listenerAddedAfterStart = true;
            }
            listenersFor(customListeners, namespace).add(listener);
        },
        addEventListener: (type, listener) => {
            if (started !== null) {
                listenerAddedAfterStart = true;
            }
            listenersFor(systemListeners, type).add(listener);
        },
        getSenders: () => senders.slice(),
        removeCustomMessageListener: (namespace, listener) => {
            listenersFor(customListeners, namespace).delete(listener);
        },
        removeEventListener: (type, listener) => {
            listenersFor(systemListeners, type).delete(listener);
        },
        sendCustomMessage: (namespace, senderId, message) => {
            const payload =
                typeof message === 'string'
                    ? message
                    : JSON.stringify(message);
            if (new TextEncoder().encode(payload).byteLength > 65536) {
                throw new Error('CAF custom message exceeds 65536 bytes');
            }
            notify({
                namespace,
                senderId: senderId ?? null,
                text: payload,
                type: 'send'
            });
            if (senderId === undefined) {
                broadcasts.push(
                    JSON.parse(JSON.stringify({ message, namespace }))
                );
                return;
            }
            sent.push(
                JSON.parse(JSON.stringify({ message, namespace, senderId }))
            );
        },
        setApplicationState: (statusText) => {
            applicationStates.push(statusText);
            notify({ text: statusText, type: 'applicationState' });
        },
        start: (options) => {
            started = {
                customNamespaces: options.customNamespaces,
                disableIdleTimeout: options.disableIdleTimeout,
                skipPlayersLoad: options.skipPlayersLoad
            };
            notify({
                namespaces: Object.keys(options.customNamespaces),
                type: 'started'
            });
        },
        stop: () => {
            stops += 1;
            notify({ type: 'stop' });
        }
    };
    class CastReceiverOptions {}
    window.cast = {
        framework: {
            CastReceiverContext: { getInstance: () => context },
            CastReceiverOptions,
            system: {
                DisconnectReason: {
                    REQUESTED_BY_SENDER: 'requested_by_sender'
                },
                EventType: {
                    READY: 'ready',
                    SENDER_CONNECTED: 'senderconnected',
                    SENDER_DISCONNECTED: 'senderdisconnected',
                    SHUTDOWN: 'shutdown'
                },
                MessageType: {
                    JSON: 'json',
                    STRING: 'string'
                }
            }
        }
    };
    window.__testCast = {
        applicationStates: () => applicationStates.slice(),
        broadcasts: () => broadcasts.slice(),
        deliver: (namespace, senderId, data) => {
            for (const listener of [
                ...listenersFor(customListeners, namespace)
            ]) {
                listener({ data, senderId, type: 'message' });
            }
        },
        emit: (type, fields) => {
            for (const listener of [...listenersFor(systemListeners, type)]) {
                listener(Object.assign({ type }, fields));
            }
        },
        listenerAddedAfterStart: () => listenerAddedAfterStart,
        listenerCounts: () => ({
            custom: countListeners(customListeners),
            system: countListeners(systemListeners)
        }),
        observe: (observer) => {
            observers.push(observer);
        },
        sent: () => sent.slice(),
        setSenders: (ids) => {
            senders = ids.map((id) => ({ id }));
        },
        started: () => started,
        stops: () => stops
    };
})();
`;
