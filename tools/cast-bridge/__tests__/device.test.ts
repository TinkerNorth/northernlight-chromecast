import { describe, expect, test } from 'vitest';
import { AUTH_ERROR } from '../deviceAuth.ts';
import { reduceDevice } from '../device.ts';
import {
    INITIAL_DEVICE_STATE,
    NAMESPACE,
    senderIds,
    type DeviceEvent
} from '../deviceModel.ts';
import {
    APP_ID,
    APP_NAMESPACE,
    connect,
    connectedState,
    LAUNCH,
    launchingState,
    message,
    pageCommands,
    request,
    run,
    runningState,
    sentJson,
    SESSION,
    STARTED,
    textMessage
} from './device.helpers.ts';

const VOLUME = {
    controlType: 'attenuation',
    level: 1,
    muted: false,
    stepInterval: 0.05
};

const APPLICATION = {
    appId: APP_ID,
    displayName: 'Dish',
    isIdleScreen: false,
    launchedFromCloud: false,
    namespaces: [{ name: APP_NAMESPACE }],
    sessionId: SESSION,
    statusText: '',
    transportId: SESSION,
    universalAppId: APP_ID
};

/**
 * Build a RECEIVER_STATUS body.
 * @param requestId - Correlation id, 0 for a broadcast.
 * @param applications - Running applications, or undefined when idle.
 * @returns The body.
 */
function status(requestId: number, applications?: readonly unknown[]): unknown {
    return {
        requestId,
        status: {
            ...(applications === undefined ? {} : { applications }),
            userEq: {},
            volume: VOLUME
        },
        type: 'RECEIVER_STATUS'
    };
}

/**
 * List the bodies sent by some events.
 * @param result - Result of a run.
 * @returns Bodies, in order.
 */
function bodies(result: ReturnType<typeof run>): readonly unknown[] {
    return sentJson(result.effects).map((entry) => entry.body);
}

/**
 * Build the event a device authentication message becomes.
 * @param bytes - DeviceAuthMessage bytes.
 * @returns MessageReceived event.
 */
function challenge(bytes: Uint8Array): DeviceEvent {
    return {
        connectionId: 'c1',
        freshId: 'x',
        message: {
            destinationId: 'receiver-0',
            namespace: NAMESPACE.DEVICE_AUTH,
            payload: { bytes: Uint8Array.from(bytes), kind: 'binary' },
            sourceId: 'sender-0'
        },
        type: 'MessageReceived'
    };
}

describe('device: transport', () => {
    test('answers a heartbeat PING with PONG, before any CONNECT, and leaves PONG alone', () => {
        const ping = run(INITIAL_DEVICE_STATE, [
            message(NAMESPACE.HEARTBEAT, { type: 'PING' })
        ]);

        expect(sentJson(ping.effects)).toEqual([
            {
                body: { type: 'PONG' },
                connectionId: 'c1',
                from: 'receiver-0',
                namespace: NAMESPACE.HEARTBEAT,
                to: 'sender-0'
            }
        ]);
        expect(
            run(INITIAL_DEVICE_STATE, [
                message(NAMESPACE.HEARTBEAT, { type: 'PONG' })
            ]).effects
        ).toEqual([]);
    });

    test.each([
        ['is no message', '0aff', 'malformed'],
        ['is an answer', '12020800', 'malformed'],
        ['is a challenge and an error', '0a001a020800', 'malformed'],
        ['has a challenge that is no message', '0a01ff', 'malformed'],
        ['asks for RSASSA-PSS', '0a020802', 'unsupported'],
        ['asks for an unknown hash', '0a021807', 'unsupported']
    ] as const)(
        'answers device authentication with an error, and says so, when it %s',
        (_case, hex, kind) => {
            const { effects } = run(INITIAL_DEVICE_STATE, [
                challenge(Buffer.from(hex, 'hex'))
            ]);

            expect(effects[0]).toMatchObject({ type: 'Count' });
            expect(JSON.stringify(effects[0])).toContain(kind);
            expect(effects.slice(1)).toEqual([
                {
                    connectionId: 'c1',
                    message: {
                        destinationId: 'sender-0',
                        namespace: NAMESPACE.DEVICE_AUTH,
                        payload: { bytes: AUTH_ERROR[kind], kind: 'binary' },
                        sourceId: 'receiver-0'
                    },
                    type: 'Send'
                }
            ]);
        }
    );

    test('answers text on the device authentication namespace with an error', () => {
        expect(
            run(INITIAL_DEVICE_STATE, [
                message(NAMESPACE.DEVICE_AUTH, {})
            ]).effects.map(({ type }) => type)
        ).toEqual(['Count', 'Send']);
    });

    test.each([
        ['an older sender, which asks for nothing', '0a00', 'sha1', null],
        ['SHA-1 by name', '0a021800', 'sha1', null],
        ['no signature algorithm in particular', '0a020800', 'sha1', null],
        [
            'SHA-256 with a nonce',
            '0a08080112020102'.concat('1801'),
            'sha256',
            '0102'
        ]
    ])('has %s answered with credentials', (_case, hex, hash, nonce) => {
        expect(
            run(INITIAL_DEVICE_STATE, [challenge(Buffer.from(hex, 'hex'))])
                .effects
        ).toEqual([
            {
                challenge: {
                    hash,
                    nonce:
                        nonce === null
                            ? null
                            : Uint8Array.from(Buffer.from(nonce, 'hex'))
                },
                connectionId: 'c1',
                from: 'receiver-0',
                to: 'sender-0',
                type: 'Authenticate'
            }
        ]);
    });

    test('says CONNECTED only to a sender that named its protocol version', () => {
        const versioned = run(INITIAL_DEVICE_STATE, [
            message(NAMESPACE.CONNECTION, {
                protocolVersionList: [0, 1, 2],
                type: 'CONNECT'
            })
        ]);

        expect(bodies(versioned)).toEqual([
            { protocolVersion: 0, type: 'CONNECTED' }
        ]);
        expect(
            bodies(
                run(INITIAL_DEVICE_STATE, [
                    message(NAMESPACE.CONNECTION, {
                        protocolVersion: 3,
                        type: 'CONNECT'
                    })
                ])
            )
        ).toHaveLength(1);
        expect(run(INITIAL_DEVICE_STATE, [connect()]).effects).toEqual([]);
    });

    test('closes a connection to an endpoint that does not exist', () => {
        expect(
            sentJson(run(connectedState(), [connect('nobody')]).effects)
        ).toMatchObject([
            {
                body: { type: 'CLOSE' },
                from: 'nobody',
                namespace: NAMESPACE.CONNECTION
            }
        ]);
    });

    test('ignores, and logs, what a device would drop', () => {
        const dropped: readonly (readonly [string, DeviceEvent])[] = [
            [
                'a request without CONNECT',
                request({ requestId: 1, type: 'GET_STATUS' }, 'c9')
            ],
            ['a request without a requestId', request({ type: 'GET_STATUS' })],
            ['a body that is not an object', request([1])],
            [
                'an app message without CONNECT',
                message(APP_NAMESPACE, {}, { connectionId: 'c9', to: SESSION })
            ],
            ['an app message to nobody', message(APP_NAMESPACE, {})],
            [
                'a namespace the app did not register',
                message('urn:x-cast:other', {}, { to: SESSION })
            ],
            [
                'a connection message nobody knows',
                message(NAMESPACE.CONNECTION, { type: 'HELLO' })
            ],
            [
                'bytes for the app',
                {
                    connectionId: 'c1',
                    freshId: 'x',
                    message: {
                        destinationId: SESSION,
                        namespace: APP_NAMESPACE,
                        payload: { bytes: Uint8Array.of(1), kind: 'binary' },
                        sourceId: 'sender-0'
                    },
                    type: 'MessageReceived'
                }
            ],
            [
                'bytes where JSON belongs',
                {
                    connectionId: 'c1',
                    freshId: 'x',
                    message: {
                        destinationId: 'receiver-0',
                        namespace: NAMESPACE.RECEIVER,
                        payload: { bytes: Uint8Array.of(1), kind: 'binary' },
                        sourceId: 'sender-0'
                    },
                    type: 'MessageReceived'
                }
            ]
        ];
        const state = runningState();

        for (const [name, event] of dropped) {
            const result = reduceDevice(state, event, APP_ID);

            expect(result.state, name).toBe(state);
            expect(
                result.effects.map((effect) => effect.type),
                name
            ).toEqual(['Count']);
        }
    });
});

describe('device: receiver namespace', () => {
    test('GET_STATUS on an idle device lists no application', () => {
        expect(
            sentJson(
                run(connectedState(), [
                    request({ requestId: 7, type: 'GET_STATUS' })
                ]).effects
            )
        ).toEqual([
            {
                body: status(7),
                connectionId: 'c1',
                from: 'receiver-0',
                namespace: NAMESPACE.RECEIVER,
                to: 'sender-0'
            }
        ]);
    });

    test('GET_APP_AVAILABILITY knows this receiver only', () => {
        expect(
            bodies(
                run(connectedState(), [
                    request({
                        appId: [APP_ID, 'CC1AD845', 5],
                        requestId: 2,
                        type: 'GET_APP_AVAILABILITY'
                    }),
                    request({
                        appId: APP_ID,
                        requestId: 3,
                        type: 'GET_APP_AVAILABILITY'
                    })
                ])
            )
        ).toEqual([
            {
                availability: {
                    [APP_ID]: 'APP_AVAILABLE',
                    CC1AD845: 'APP_UNAVAILABLE'
                },
                requestId: 2,
                responseType: 'GET_APP_AVAILABILITY'
            },
            {
                availability: {},
                requestId: 3,
                responseType: 'GET_APP_AVAILABILITY'
            }
        ]);
    });

    test('LAUNCH opens the app at once and answers when it runs', () => {
        const launch = run(connectedState(), [LAUNCH]);

        expect(launch.effects.slice(-1)).toEqual([
            { sessionId: SESSION, type: 'OpenApp' }
        ]);
        expect(bodies(launch)).toEqual([
            {
                launchRequestId: 1,
                status: 'USER_ALLOWED',
                type: 'LAUNCH_STATUS'
            }
        ]);
        expect(
            bodies(
                run(launch.state, [
                    request({ requestId: 4, type: 'GET_STATUS' })
                ])
            )
        ).toEqual([status(4)]);

        const started = run(launch.state, [STARTED]);

        expect(sentJson(started.effects)).toMatchObject([
            { body: status(0, [APPLICATION]), to: '*' },
            { body: status(1, [APPLICATION]), to: 'sender-0' }
        ]);
        expect(pageCommands(started.effects)).toEqual([
            { senders: [], type: 'ready' }
        ]);
    });

    test('a second LAUNCH joins the one in flight, and a later one gets the running app', () => {
        const joined = run(launchingState(), [
            connect('receiver-0', 'c2'),
            request({ appId: APP_ID, requestId: 9, type: 'LAUNCH' }, 'c2')
        ]);

        expect(joined.effects.map((effect) => effect.type)).toEqual(['Send']);

        const started = run(joined.state, [STARTED]);

        expect(
            sentJson(started.effects).map(({ body, connectionId }) => [
                connectionId,
                body
            ])
        ).toEqual([
            ['c1', status(0, [APPLICATION])],
            ['c2', status(0, [APPLICATION])],
            ['c1', status(1, [APPLICATION])],
            ['c2', status(9, [APPLICATION])]
        ]);

        const again = run(started.state, [
            request({ appId: APP_ID, requestId: 10, type: 'LAUNCH' })
        ]);

        expect(again.state).toBe(started.state);
        expect(bodies(again).slice(1)).toEqual([status(10, [APPLICATION])]);
    });

    test('LAUNCH of another app fails as NOT_FOUND', () => {
        const result = run(connectedState(), [
            request({ appId: 'CC1AD845', requestId: 3, type: 'LAUNCH' })
        ]);

        expect(result.state).toEqual(connectedState());
        expect(bodies(result)).toEqual([
            { reason: 'NOT_FOUND', requestId: 3, type: 'LAUNCH_ERROR' }
        ]);
    });

    test('an app that never starts fails every LAUNCH that waited for it', () => {
        const result = run(launchingState(), [
            { sessionId: SESSION, type: 'AppEnded' }
        ]);

        expect(result.state).toEqual(connectedState());
        expect(result.effects.slice(0, 1)).toEqual([
            { sessionId: SESSION, type: 'CloseApp' }
        ]);
        expect(bodies(result)).toEqual([
            { reason: 'SYSTEM_ERROR', requestId: 1, type: 'LAUNCH_ERROR' }
        ]);
    });

    test('STOP closes the app, its connections and the page, and tells everyone', () => {
        const state = run(runningState(), [connect('receiver-0', 'c2')]).state;
        const result = run(state, [
            request({ requestId: 5, sessionId: SESSION, type: 'STOP' }, 'c2')
        ]);

        expect(result.state).toMatchObject({
            app: null,
            appPeers: [],
            launch: null
        });
        expect(result.effects.slice(0, 1)).toEqual([
            { sessionId: SESSION, type: 'CloseApp' }
        ]);
        expect(sentJson(result.effects)).toMatchObject([
            {
                body: { type: 'CLOSE' },
                connectionId: 'c1',
                from: SESSION,
                namespace: NAMESPACE.CONNECTION,
                to: 'sender-0'
            },
            { body: status(0), connectionId: 'c1', to: '*' },
            { body: status(0), connectionId: 'c2', to: '*' },
            { body: status(5), connectionId: 'c2', to: 'sender-0' }
        ]);
    });

    test('STOP without a session stops whatever is there, also a launch in flight', () => {
        const stop = request({ requestId: 6, type: 'STOP' });

        expect(run(runningState(), [stop]).state.app).toBeNull();

        const cancelled = run(launchingState(), [stop]);

        expect(cancelled.state.launch).toBeNull();
        expect(bodies(cancelled)).toEqual([
            { reason: 'CANCELLED', requestId: 1, type: 'LAUNCH_ERROR' },
            status(6)
        ]);
        expect(bodies(run(connectedState(), [stop]))).toEqual([status(6)]);
    });

    test('refuses a STOP for another session and commands it does not know', () => {
        const state = runningState();
        const result = run(state, [
            request({ requestId: 7, sessionId: 'old', type: 'STOP' }),
            request({ requestId: 8, type: 'SET_VOLUME' })
        ]);

        expect(result.state).toBe(state);
        expect(bodies(result)).toEqual([
            {
                reason: 'INVALID_SESSION_ID',
                requestId: 7,
                type: 'INVALID_REQUEST'
            },
            { reason: 'INVALID_COMMAND', requestId: 8, type: 'INVALID_REQUEST' }
        ]);
    });
});

describe('device: the app', () => {
    test('tells the page about each sender once, with an id per connection', () => {
        const first = run(launchingState(), [
            STARTED,
            connect(SESSION),
            connect(SESSION)
        ]);
        const second = run(first.state, [connect(SESSION, 'c2')]);

        expect(pageCommands(first.effects).slice(1)).toEqual([
            {
                senderId: 'c1:sender-0',
                senders: ['c1:sender-0'],
                type: 'senderConnected'
            }
        ]);
        expect(pageCommands(second.effects)).toEqual([
            {
                senderId: 'c2:sender-0',
                senders: ['c1:sender-0', 'c2:sender-0'],
                type: 'senderConnected'
            }
        ]);
        expect(senderIds(second.state)).toEqual(['c1:sender-0', 'c2:sender-0']);
    });

    test.each([
        '{ "type" : "PING", "at": 1e20 }\n',
        '[[[]]]',
        '"\\u0041"',
        '0'
    ])(
        'relays the JSON of a sender to the page as the text it came as: %j',
        (text) => {
            expect(
                run(runningState(), [
                    textMessage(APP_NAMESPACE, text, { to: SESSION })
                ]).effects
            ).toEqual([
                {
                    command: {
                        namespace: APP_NAMESPACE,
                        senderId: 'c1:sender-0',
                        text,
                        type: 'message'
                    },
                    connectionId: 'c1',
                    type: 'ToPage'
                }
            ]);
        }
    );

    test.each(['', '{', '[1,]', "{'a':1}", 'PING', '\u0000', '\ufeff{}'])(
        'counts a text for the app that is not JSON as a bad request: %j',
        (text) => {
            const state = runningState();
            const result = run(state, [
                textMessage(APP_NAMESPACE, text, { to: SESSION })
            ]);

            expect(result.state).toBe(state);
            expect(result.effects).toEqual([
                {
                    kind: 'badRequest',
                    text: `c1: dropped a message from sender-0 to ${SESSION} on ${APP_NAMESPACE}: not JSON`,
                    type: 'Count'
                }
            ]);
        }
    );

    test('relays a reply to its sender and a broadcast once per connection', () => {
        const state = run(runningState(), [
            message(
                NAMESPACE.CONNECTION,
                { type: 'CONNECT' },
                { from: 'sender-5', to: SESSION }
            ),
            connect(SESSION, 'c2')
        ]).state;
        const from = { namespace: APP_NAMESPACE, sessionId: SESSION };

        expect(
            sentJson(
                run(state, [
                    {
                        ...from,
                        senderId: 'c1:sender-5',
                        text: '{"a":1}',
                        type: 'AppSent'
                    }
                ]).effects
            )
        ).toEqual([
            {
                body: { a: 1 },
                connectionId: 'c1',
                from: SESSION,
                namespace: APP_NAMESPACE,
                to: 'sender-5'
            }
        ]);
        expect(
            sentJson(
                run(state, [
                    { ...from, senderId: null, text: '{}', type: 'AppSent' }
                ]).effects
            )
        ).toMatchObject([
            { connectionId: 'c1', to: '*' },
            { connectionId: 'c2', to: '*' }
        ]);
        expect(
            run(state, [
                { ...from, senderId: 'gone', text: '{}', type: 'AppSent' }
            ]).effects
        ).toEqual([]);
    });

    test('says on purpose for a CLOSE and unknown for a lost connection', () => {
        const state = run(runningState(), [connect(SESSION, 'c2')]).state;
        const closed = run(state, [
            message(NAMESPACE.CONNECTION, { type: 'CLOSE' }, { to: SESSION })
        ]);
        const lost = run(state, [
            { connectionId: 'c1', type: 'ConnectionLost' }
        ]);

        expect(pageCommands(closed.effects)).toEqual([
            {
                reason: 'requested_by_sender',
                senders: ['c2:sender-0'],
                type: 'sendersLeft'
            }
        ]);
        expect(closed.state.platformPeers).toHaveLength(1);
        expect(pageCommands(lost.effects)).toEqual([
            {
                reason: 'unknown',
                senders: ['c2:sender-0'],
                type: 'sendersLeft'
            }
        ]);
        expect(lost.state.platformPeers).toEqual([]);
    });

    test('says once that a connection with several senders is lost', () => {
        const state = run(runningState(), [
            ...['a', 'b', 'c'].map((from) =>
                message(
                    NAMESPACE.CONNECTION,
                    { type: 'CONNECT' },
                    { connectionId: 'c2', from, to: SESSION }
                )
            )
        ]).state;

        expect(
            run(state, [{ connectionId: 'c2', type: 'ConnectionLost' }]).effects
        ).toEqual([
            {
                command: {
                    reason: 'unknown',
                    senders: ['c1:sender-0'],
                    type: 'sendersLeft'
                },
                connectionId: 'c2',
                type: 'ToPage'
            }
        ]);
    });

    test('a CLOSE of the platform connection leaves the app connection, and an unknown one changes nothing', () => {
        const platform = run(runningState(), [
            message(NAMESPACE.CONNECTION, { type: 'CLOSE' })
        ]);

        expect(platform.effects).toEqual([]);
        expect(platform.state).toMatchObject({ platformPeers: [] });
        expect(platform.state.appPeers).toHaveLength(1);
        expect(
            run(runningState(), [
                message(
                    NAMESPACE.CONNECTION,
                    { type: 'CLOSE' },
                    { from: 'ghost', to: SESSION }
                )
            ]).effects
        ).toEqual([]);
    });

    test('a sender that vanished while the app was opening is not answered', () => {
        const { effects } = run(launchingState(), [
            { connectionId: 'c1', type: 'ConnectionLost' },
            STARTED
        ]);

        expect(sentJson(effects)).toEqual([]);
        expect(pageCommands(effects)).toEqual([{ senders: [], type: 'ready' }]);
    });

    test('an app that closes itself ends like a STOP, without a reply', () => {
        const result = run(runningState(), [
            { sessionId: SESSION, type: 'AppEnded' }
        ]);

        expect(result.state.app).toBeNull();
        expect(bodies(result)).toEqual([{ type: 'CLOSE' }, status(0)]);
    });

    test('its status text reaches every sender when it changes', () => {
        const event: DeviceEvent = {
            sessionId: SESSION,
            text: 'Streaming',
            type: 'AppStatusChanged'
        };
        const result = run(runningState(), [event]);

        expect(bodies(result)).toEqual([
            status(0, [{ ...APPLICATION, statusText: 'Streaming' }])
        ]);
        expect(run(result.state, [event]).effects).toEqual([]);
    });

    test('nothing from an app that is gone changes anything', () => {
        const events: readonly DeviceEvent[] = [
            {
                namespaces: [APP_NAMESPACE],
                sessionId: 'old',
                type: 'AppStarted'
            },
            { sessionId: 'old', type: 'AppEnded' },
            { sessionId: 'old', text: 'x', type: 'AppStatusChanged' },
            {
                namespace: APP_NAMESPACE,
                senderId: null,
                sessionId: 'old',
                text: '{}',
                type: 'AppSent'
            }
        ];

        for (const state of [
            connectedState(),
            launchingState(),
            runningState()
        ]) {
            for (const event of events) {
                const result = reduceDevice(state, event, APP_ID);

                expect(result.state, event.type).toBe(state);
                expect(result.effects, event.type).toEqual([]);
            }
        }
    });
});
