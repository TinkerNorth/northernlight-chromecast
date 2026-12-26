import { AUTH_ERROR, parseChallenge } from './deviceAuth.ts';
import {
    drop,
    everyConnection,
    hasRoom,
    NAMESPACE,
    parseJson,
    parseObject,
    PLATFORM_ID,
    samePeer,
    send,
    senderIdOf,
    senderIds,
    sendText,
    type AppEvent,
    type DeviceEffect,
    type DeviceEvent,
    type DeviceReduction,
    type DeviceState,
    type JsonObject,
    type MessageReceived,
    type Peer,
    type PendingRequest
} from './deviceModel.ts';
import {
    MAX_ASKED_APPS,
    MAX_ID_LENGTH,
    MAX_EXTRA_LAUNCHES,
    MAX_EXTRA_LAUNCHES_PER_CONNECTION,
    MAX_EXTRA_PEERS,
    MAX_EXTRA_PEERS_PER_CONNECTION
} from './limits.ts';

const APP_NAME = 'Dish';
const PRINTABLE_ASCII = /^[\x21-\x7e]*$/u;
const AUTH_PROBLEM = Object.freeze({
    malformed: 'a malformed challenge',
    unsupported: 'an unsupported algorithm'
});

/**
 * Build a RECEIVER_STATUS body.
 * @param state - Device state.
 * @param appId - The receiver's Cast application id.
 * @param requestId - Request it answers, or 0 for a broadcast.
 * @returns Status body.
 */
function receiverStatus(
    state: DeviceState,
    appId: string,
    requestId: number
): JsonObject {
    const { app } = state;

    return {
        requestId,
        status: {
            ...(app === null
                ? {}
                : {
                      applications: [
                          {
                              appId,
                              displayName: APP_NAME,
                              isIdleScreen: false,
                              launchedFromCloud: false,
                              namespaces: app.namespaces.map((name) => ({
                                  name
                              })),
                              sessionId: app.sessionId,
                              statusText: app.statusText,
                              transportId: app.sessionId,
                              universalAppId: appId
                          }
                      ]
                  }),
            userEq: {},
            volume: {
                controlType: 'attenuation',
                level: 1,
                muted: false,
                stepInterval: 0.05
            }
        },
        type: 'RECEIVER_STATUS'
    };
}

/**
 * Build the effects that tell every connected sender the device status.
 * @param state - Device state.
 * @param appId - The receiver's Cast application id.
 * @returns One Send effect per connection.
 */
function broadcastStatus(
    state: DeviceState,
    appId: string
): readonly DeviceEffect[] {
    return everyConnection(state.platformPeers).map((peer) =>
        send(
            peer,
            PLATFORM_ID,
            NAMESPACE.RECEIVER,
            receiverStatus(state, appId, 0)
        )
    );
}

/**
 * Open a virtual connection to the platform or to the running app.
 * @param state - Device state.
 * @param event - The CONNECT message.
 * @param body - Its body.
 * @returns Reduction.
 */
function reduceConnect(
    state: DeviceState,
    event: MessageReceived,
    body: JsonObject
): DeviceReduction {
    const { destinationId, sourceId } = event.message;
    const peer: Peer = { connectionId: event.connectionId, peerId: sourceId };
    const toPlatform = destinationId === PLATFORM_ID;

    if (!toPlatform && destinationId !== state.app?.sessionId) {
        return {
            effects: [
                send(peer, destinationId, NAMESPACE.CONNECTION, {
                    type: 'CLOSE'
                })
            ],
            state
        };
    }

    const peers = toPlatform ? state.platformPeers : state.appPeers;
    const isKnown = peers.some((known) => samePeer(known, peer));

    if (
        !isKnown &&
        !hasRoom(
            peers,
            toPlatform ? state.appPeers : state.platformPeers,
            peer.connectionId,
            { each: MAX_EXTRA_PEERS_PER_CONNECTION, total: MAX_EXTRA_PEERS }
        )
    ) {
        return {
            effects: [
                send(peer, destinationId, NAMESPACE.CONNECTION, {
                    type: 'CLOSE'
                }),
                {
                    kind: 'refusedConnect',
                    text: `${peer.connectionId}: refused a CONNECT: too many virtual connections`,
                    type: 'Count'
                }
            ],
            state
        };
    }

    const joined = isKnown ? peers : [...peers, peer];
    const next = toPlatform
        ? { ...state, platformPeers: joined }
        : { ...state, appPeers: joined };
    const effects: DeviceEffect[] = [];

    if (
        body['protocolVersion'] !== undefined ||
        body['protocolVersionList'] !== undefined
    ) {
        effects.push(
            send(peer, destinationId, NAMESPACE.CONNECTION, {
                protocolVersion: 0,
                type: 'CONNECTED'
            })
        );
    }

    if (!toPlatform && !isKnown) {
        effects.push({
            command: {
                senderId: senderIdOf(peer),
                senders: senderIds(next),
                type: 'senderConnected'
            },
            connectionId: peer.connectionId,
            type: 'ToPage'
        });
    }

    return { effects, state: next };
}

/**
 * Take senders of a connection off the app and tell the page who is left.
 * @param state - Device state.
 * @param connectionId - The connection.
 * @param leaves - Tells which senders leave.
 * @param reason - Why, in CAF's words.
 * @returns Reduction.
 */
function removeAppPeers(
    state: DeviceState,
    connectionId: string,
    leaves: (peer: Peer) => boolean,
    reason: 'requested_by_sender' | 'unknown'
): DeviceReduction {
    const next = {
        ...state,
        appPeers: state.appPeers.filter((peer) => !leaves(peer))
    };

    return {
        effects: state.appPeers.some(leaves)
            ? [
                  {
                      command: {
                          reason,
                          senders: senderIds(next),
                          type: 'sendersLeft'
                      },
                      connectionId,
                      type: 'ToPage'
                  }
              ]
            : [],
        state: next
    };
}

/**
 * Handle the connection namespace.
 * @param state - Device state.
 * @param event - Received message.
 * @returns Reduction.
 */
function reduceConnection(
    state: DeviceState,
    event: MessageReceived
): DeviceReduction {
    const body = parseObject(event.message.payload);

    if (body?.['type'] === 'CONNECT') {
        return reduceConnect(state, event, body);
    }

    if (body?.['type'] !== 'CLOSE') {
        return drop(state, event, 'badRequest', 'neither CONNECT nor CLOSE');
    }

    const { destinationId, sourceId } = event.message;
    const leaves = (peer: Peer): boolean =>
        samePeer(peer, { connectionId: event.connectionId, peerId: sourceId });

    if (destinationId === PLATFORM_ID) {
        return {
            effects: [],
            state: {
                ...state,
                platformPeers: state.platformPeers.filter(
                    (peer) => !leaves(peer)
                )
            }
        };
    }

    return removeAppPeers(
        state,
        event.connectionId,
        leaves,
        'requested_by_sender'
    );
}

/**
 * Close the app, or give up opening it: its senders get a CLOSE, a LAUNCH
 * that still waits gets an error, and everyone gets the new status.
 * @param state - Device state.
 * @param appId - The receiver's Cast application id.
 * @param launchError - Reason for a LAUNCH that still waits.
 * @returns Reduction.
 */
function endApp(
    state: DeviceState,
    appId: string,
    launchError: string
): DeviceReduction {
    const next: DeviceState = {
        ...state,
        app: null,
        appPeers: [],
        launch: null
    };

    if (state.launch !== null) {
        return {
            effects: [
                { sessionId: state.launch.sessionId, type: 'CloseApp' },
                ...state.launch.requests.map((request) =>
                    send(request, PLATFORM_ID, NAMESPACE.RECEIVER, {
                        reason: launchError,
                        requestId: request.requestId,
                        type: 'LAUNCH_ERROR'
                    })
                )
            ],
            state: next
        };
    }

    if (state.app === null) {
        return { effects: [], state };
    }

    const { sessionId } = state.app;

    return {
        effects: [
            { sessionId, type: 'CloseApp' },
            ...state.appPeers.map((peer) =>
                send(peer, sessionId, NAMESPACE.CONNECTION, { type: 'CLOSE' })
            ),
            ...broadcastStatus(next, appId)
        ],
        state: next
    };
}

/**
 * Handle LAUNCH: open the app, join a launch in flight, or answer with the
 * app that already runs.
 * @param state - Device state.
 * @param request - Who asked.
 * @param freshId - Session id for a new app.
 * @param appId - The receiver's Cast application id.
 * @returns Reduction.
 */
function reduceLaunch(
    state: DeviceState,
    request: PendingRequest,
    freshId: string,
    appId: string
): DeviceReduction {
    const allowed = send(request, PLATFORM_ID, NAMESPACE.RECEIVER, {
        launchRequestId: request.requestId,
        status: 'USER_ALLOWED',
        type: 'LAUNCH_STATUS'
    });

    if (state.app !== null) {
        return {
            effects: [
                allowed,
                send(
                    request,
                    PLATFORM_ID,
                    NAMESPACE.RECEIVER,
                    receiverStatus(state, appId, request.requestId)
                )
            ],
            state
        };
    }

    const waiting = state.launch?.requests ?? [];

    if (
        !hasRoom(waiting, [], request.connectionId, {
            each: MAX_EXTRA_LAUNCHES_PER_CONNECTION,
            total: MAX_EXTRA_LAUNCHES
        })
    ) {
        return {
            effects: [
                send(request, PLATFORM_ID, NAMESPACE.RECEIVER, {
                    reason: 'SYSTEM_ERROR',
                    requestId: request.requestId,
                    type: 'LAUNCH_ERROR'
                }),
                {
                    kind: 'refusedLaunch',
                    text: `${request.connectionId}: refused a LAUNCH: too many wait already`,
                    type: 'Count'
                }
            ],
            state
        };
    }

    const launch = {
        requests: [...waiting, request],
        sessionId: state.launch?.sessionId ?? freshId
    };

    return {
        effects:
            state.launch === null
                ? [allowed, { sessionId: freshId, type: 'OpenApp' }]
                : [allowed],
        state: { ...state, launch }
    };
}

/**
 * Handle a request on the receiver namespace.
 * @param state - Device state.
 * @param event - Received message.
 * @param appId - The receiver's Cast application id.
 * @returns Reduction.
 */
function reduceRequest(
    state: DeviceState,
    event: MessageReceived,
    appId: string
): DeviceReduction {
    const body = parseObject(event.message.payload);
    const requestId = body?.['requestId'];
    const peer: Peer = {
        connectionId: event.connectionId,
        peerId: event.message.sourceId
    };

    if (body === null || !isRequestId(requestId)) {
        return drop(
            state,
            event,
            'badRequest',
            'not a JSON object with a requestId'
        );
    }

    if (!state.platformPeers.some((known) => samePeer(known, peer))) {
        return drop(
            state,
            event,
            'noConnect',
            `no CONNECT to ${PLATFORM_ID} came first`
        );
    }

    const answer = (reply: JsonObject): DeviceEffect =>
        send(peer, PLATFORM_ID, NAMESPACE.RECEIVER, { requestId, ...reply });

    switch (body['type']) {
        case 'GET_APP_AVAILABILITY':
            return {
                effects: [
                    answer({
                        availability: readAvailability(body['appId'], appId),
                        responseType: 'GET_APP_AVAILABILITY'
                    })
                ],
                state
            };
        case 'GET_STATUS':
            return {
                effects: [answer(receiverStatus(state, appId, requestId))],
                state
            };
        case 'LAUNCH':
            return body['appId'] === appId
                ? reduceLaunch(
                      state,
                      { ...peer, requestId },
                      event.freshId,
                      appId
                  )
                : {
                      effects: [
                          answer({ reason: 'NOT_FOUND', type: 'LAUNCH_ERROR' })
                      ],
                      state
                  };
        case 'STOP': {
            const { sessionId } = body;

            if (sessionId !== undefined && sessionId !== state.app?.sessionId) {
                return {
                    effects: [
                        answer({
                            reason: 'INVALID_SESSION_ID',
                            type: 'INVALID_REQUEST'
                        })
                    ],
                    state
                };
            }

            const ended = endApp(state, appId, 'CANCELLED');

            return {
                effects: [
                    ...ended.effects,
                    answer(receiverStatus(ended.state, appId, requestId))
                ],
                state: ended.state
            };
        }
        default:
            return {
                effects: [
                    answer({
                        reason: 'INVALID_COMMAND',
                        type: 'INVALID_REQUEST'
                    })
                ],
                state
            };
    }
}

/**
 * Tell whether a request id is one a sender may use: a whole number that every
 * JSON reader keeps exactly.
 * @param value - The request's requestId field.
 * @returns True for a non-negative safe integer.
 */
function isRequestId(value: unknown): value is number {
    return (
        typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    );
}

/**
 * Say which of the asked apps this device can run.
 * @param asked - The request's appId field, a list of ids.
 * @param appId - The receiver's Cast application id.
 * @returns Availability by app id.
 */
function readAvailability(asked: unknown, appId: string): JsonObject {
    const ids: readonly unknown[] = Array.isArray(asked) ? asked : [];

    return Object.fromEntries(
        ids
            .filter(
                (id): id is string =>
                    typeof id === 'string' && id.length <= MAX_ID_LENGTH
            )
            .slice(0, MAX_ASKED_APPS)
            .map((id) => [
                id,
                id === appId ? 'APP_AVAILABLE' : 'APP_UNAVAILABLE'
            ])
    );
}

/**
 * Relay a message on one of the app's own namespaces to the page.
 * @param state - Device state.
 * @param event - Received message.
 * @returns Reduction.
 */
function reduceAppMessage(
    state: DeviceState,
    event: MessageReceived
): DeviceReduction {
    const { destinationId, namespace, payload, sourceId } = event.message;
    const peer: Peer = { connectionId: event.connectionId, peerId: sourceId };

    if (state.app?.sessionId !== destinationId) {
        return drop(state, event, 'noSuchApp', 'no such app is running');
    }

    if (!state.app.namespaces.includes(namespace)) {
        return drop(
            state,
            event,
            'unknownNamespace',
            'the app did not register that namespace'
        );
    }

    if (!state.appPeers.some((known) => samePeer(known, peer))) {
        return drop(
            state,
            event,
            'noConnect',
            'no CONNECT to the app came first'
        );
    }

    if (payload.kind !== 'string' || parseJson(payload.text) === undefined) {
        return drop(state, event, 'badRequest', 'not JSON');
    }

    return {
        effects: [
            {
                command: {
                    namespace,
                    senderId: senderIdOf(peer),
                    text: payload.text,
                    type: 'message'
                },
                connectionId: peer.connectionId,
                type: 'ToPage'
            }
        ],
        state
    };
}

/**
 * Answer a device authentication challenge with the development credentials,
 * or with an error when it cannot be answered.
 * @param event - Received message.
 * @returns Effects.
 */
function answerDeviceAuth(event: MessageReceived): readonly DeviceEffect[] {
    const { connectionId } = event;
    const { destinationId, namespace, payload, sourceId } = event.message;
    const challenge =
        payload.kind === 'binary' ? parseChallenge(payload.bytes) : 'malformed';

    if (typeof challenge !== 'string') {
        return [
            {
                challenge,
                connectionId,
                from: destinationId,
                to: sourceId,
                type: 'Authenticate'
            }
        ];
    }

    return [
        {
            kind: 'badAuthentication',
            text: `${connectionId}: asked for device authentication with ${AUTH_PROBLEM[challenge]}. Answered with an error.`,
            type: 'Count'
        },
        {
            connectionId,
            message: {
                destinationId: sourceId,
                namespace,
                payload: { bytes: AUTH_ERROR[challenge], kind: 'binary' },
                sourceId: destinationId
            },
            type: 'Send'
        }
    ];
}

/**
 * Handle one CASTV2 message.
 * @param state - Device state.
 * @param event - Received message.
 * @param appId - The receiver's Cast application id.
 * @returns Reduction.
 */
function reduceMessage(
    state: DeviceState,
    event: MessageReceived,
    appId: string
): DeviceReduction {
    const { destinationId, namespace, payload, sourceId } = event.message;
    const peer: Peer = { connectionId: event.connectionId, peerId: sourceId };

    if (
        [sourceId, destinationId, namespace].some(
            (id) => id.length > MAX_ID_LENGTH || !PRINTABLE_ASCII.test(id)
        )
    ) {
        return drop(
            state,
            event,
            'badId',
            `an id is longer than ${MAX_ID_LENGTH} characters or not printable ASCII`
        );
    }

    switch (namespace) {
        case NAMESPACE.CONNECTION:
            return reduceConnection(state, event);
        case NAMESPACE.DEVICE_AUTH:
            return { effects: answerDeviceAuth(event), state };
        case NAMESPACE.HEARTBEAT:
            return {
                effects:
                    parseObject(payload)?.['type'] === 'PING'
                        ? [
                              send(peer, destinationId, namespace, {
                                  type: 'PONG'
                              })
                          ]
                        : [],
                state
            };
        case NAMESPACE.RECEIVER:
            return reduceRequest(state, event, appId);
        default:
            return reduceAppMessage(state, event);
    }
}

/**
 * Handle something the running app, or the one being opened, did.
 * @param state - Device state.
 * @param event - What it did.
 * @param appId - The receiver's Cast application id.
 * @returns Reduction.
 */
function reduceAppEvent(
    state: DeviceState,
    event: AppEvent,
    appId: string
): DeviceReduction {
    const { app, launch } = state;

    if (event.type === 'AppEnded') {
        return event.sessionId === (app ?? launch)?.sessionId
            ? endApp(state, appId, 'SYSTEM_ERROR')
            : { effects: [], state };
    }

    if (event.type === 'AppStarted') {
        if (launch?.sessionId !== event.sessionId) {
            return { effects: [], state };
        }

        const next: DeviceState = {
            ...state,
            app: {
                namespaces: event.namespaces,
                sessionId: event.sessionId,
                statusText: ''
            },
            launch: null
        };

        return {
            effects: [
                {
                    command: { senders: [], type: 'ready' },
                    connectionId: null,
                    type: 'ToPage'
                },
                ...broadcastStatus(next, appId),
                ...launch.requests.map((request) =>
                    send(
                        request,
                        PLATFORM_ID,
                        NAMESPACE.RECEIVER,
                        receiverStatus(next, appId, request.requestId)
                    )
                )
            ],
            state: next
        };
    }

    if (app?.sessionId !== event.sessionId) {
        return { effects: [], state };
    }

    if (event.type === 'AppStatusChanged') {
        if (app.statusText === event.text) {
            return { effects: [], state };
        }

        const next = { ...state, app: { ...app, statusText: event.text } };

        return { effects: broadcastStatus(next, appId), state: next };
    }

    const recipients =
        event.senderId === null
            ? everyConnection(state.appPeers)
            : state.appPeers.filter(
                  (peer) => senderIdOf(peer) === event.senderId
              );

    return {
        effects: recipients.map((peer) =>
            sendText(peer, app.sessionId, event.namespace, event.text)
        ),
        state
    };
}

/**
 * The stand-in Cast device as a pure state machine: what it answers, relays,
 * opens and closes comes back as effects for the bridge to run.
 * @param state - Current state.
 * @param event - What happened.
 * @param appId - The receiver's Cast application id.
 * @returns The next state and the effects to run, in order.
 */
export function reduceDevice(
    state: DeviceState,
    event: DeviceEvent,
    appId: string
): DeviceReduction {
    if (event.type === 'MessageReceived') {
        return reduceMessage(state, event, appId);
    }

    if (event.type === 'ConnectionLost') {
        const stays = (peer: Peer): boolean =>
            peer.connectionId !== event.connectionId;

        return removeAppPeers(
            {
                ...state,
                launch:
                    state.launch === null
                        ? null
                        : {
                              ...state.launch,
                              requests: state.launch.requests.filter(stays)
                          },
                platformPeers: state.platformPeers.filter(stays)
            },
            event.connectionId,
            (peer) => !stays(peer),
            'unknown'
        );
    }

    return reduceAppEvent(state, event, appId);
}
