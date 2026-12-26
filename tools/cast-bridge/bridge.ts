import { randomUUID, X509Certificate } from 'node:crypto';
import { startAppHost, type AppHost, type OpenAppPage } from './appHost.ts';
import {
    startCastServer,
    type CastServer,
    type HeartbeatTiming
} from './castServer.ts';
import type { Certificate } from './certificate.ts';
import {
    answerChallenge,
    type AuthChallenge,
    type DeviceCredentials
} from './deviceAuth.ts';
import { reduceDevice } from './device.ts';
import {
    INITIAL_DEVICE_STATE,
    NAMESPACE,
    senderIds,
    type DeviceEffect,
    type DeviceEvent,
    type DeviceState,
    type PageCommand
} from './deviceModel.ts';
import { MAX_LOG_LINE_LENGTH } from './limits.ts';
import { clip, escapeControls } from './logText.ts';
import { startMdnsResponder, type MdnsResponder } from './mdnsResponder.ts';
import type { OpenMulticastSocket } from './multicastSocket.ts';
import type { BridgeOptions, NetworkAddress } from './options.ts';
import { startStatusServer } from './statusServer.ts';
import { createTally, type CountEvent } from './tally.ts';

export interface BridgeTiming {
    readonly announceRepeatMs: number;
    readonly heartbeat: HeartbeatTiming;
    readonly launchMs: number;
    readonly mediaMs: number;
}

export const DEFAULT_TIMING: BridgeTiming = Object.freeze({
    announceRepeatMs: 1000,
    heartbeat: Object.freeze({ idleMs: 15_000, pingMs: 5000 }),
    launchMs: 20_000,
    mediaMs: 3000
});

export interface BridgeDependencies {
    readonly appId: string;
    readonly certificate: Certificate;
    readonly credentials: DeviceCredentials;
    readonly distDir: string;
    readonly interfaces: readonly NetworkAddress[];
    readonly log: (text: string) => void;
    readonly openAppPage: OpenAppPage;
    readonly openSocket: OpenMulticastSocket;
    readonly timing: BridgeTiming;
}

export interface Bridge {
    readonly castPort: number;
    readonly close: () => Promise<void>;
    readonly statusUrl: string;
}

/** What the effects of the device state machine act on. */
interface BridgeParts {
    readonly appHost: AppHost;
    readonly authenticate: (challenge: AuthChallenge) => Uint8Array;
    readonly castServer: CastServer;
    readonly count: CountEvent;
}

/**
 * Describe the running app for the status page.
 * @param state - Device state.
 * @returns The app, or null when none runs or opens.
 */
function describeApp(state: DeviceState): unknown {
    const { app, launch } = state;
    const session = app ?? launch;

    return session === null
        ? null
        : {
              senders: senderIds(state),
              sessionId: session.sessionId,
              state: app === null ? 'launching' : 'running',
              statusText: app?.statusText ?? ''
          };
}

/**
 * Describe the whole bridge for the status page.
 * @param options - Command line options.
 * @param dependencies - App id and interfaces.
 * @param state - Device state.
 * @param parts - What the rest is read from.
 * @param parts.appHost - The receiver's page.
 * @param parts.castServer - The senders' connections.
 * @param parts.counts - What peers caused so far, by kind.
 * @param parts.responder - The announcement, or null without one.
 * @returns The status.
 */
async function describeBridge(
    options: BridgeOptions,
    dependencies: BridgeDependencies,
    state: DeviceState,
    parts: Pick<BridgeParts, 'appHost' | 'castServer'> & {
        readonly counts: Readonly<Record<string, number>>;
        readonly responder: MdnsResponder | null;
    }
): Promise<unknown> {
    const { appHost, castServer, counts, responder } = parts;

    return {
        app: describeApp(state),
        connections: castServer.connections(),
        counts,
        device: {
            addresses: dependencies.interfaces.map(({ address }) => address),
            appId: dependencies.appId,
            ...options.identity,
            port: castServer.port
        },
        mdns:
            responder === null
                ? null
                : { malformedDatagrams: responder.malformed() },
        media:
            state.app === null
                ? null
                : await appHost.measure(state.app.sessionId),
        receiver: appHost.receiverStatus()
    };
}

/**
 * Send a command to the page. When too much waits for it, the connection with
 * the most of that is dropped, and the page told which senders there are: what
 * it was still to hear about those of that connection is thrown away.
 * @param effect - The command and the connection it is from.
 * @param state - Device state.
 * @param parts - What the effects act on.
 */
function sendToPage(
    effect: Extract<DeviceEffect, { readonly type: 'ToPage' }>,
    state: DeviceState,
    parts: BridgeParts
): void {
    const { appHost, castServer, count } = parts;
    const sessionId = String(state.app?.sessionId);
    const removed = appHost.send(
        sessionId,
        effect.command,
        effect.connectionId
    );

    if (removed.length === 0) {
        return;
    }

    for (const connectionId of removed) {
        if (castServer.connections().includes(connectionId)) {
            count(
                'floodedPage',
                `${connectionId}: dropped, as it has the most waiting for a page that does not keep up`
            );
            castServer.drop(connectionId);
        }
    }

    appHost.sendSenderList(sessionId, {
        reason: 'unknown',
        senders: senderIds(state),
        type: 'sendersLeft'
    } satisfies PageCommand);
}

/**
 * Run one effect of the device state machine.
 * @param effect - Effect to run.
 * @param state - State after the event that caused it.
 * @param parts - What the effects act on.
 */
function runEffect(
    effect: DeviceEffect,
    state: DeviceState,
    parts: BridgeParts
): void {
    const { appHost, authenticate, castServer, count } = parts;

    switch (effect.type) {
        case 'Authenticate':
            count(
                'authentication',
                `${effect.connectionId}: asked for device authentication. Answered with the development credentials, which no genuine sender trusts.`
            );
            castServer.send(effect.connectionId, {
                destinationId: effect.to,
                namespace: NAMESPACE.DEVICE_AUTH,
                payload: {
                    bytes: authenticate(effect.challenge),
                    kind: 'binary'
                },
                sourceId: effect.from
            });
            break;
        case 'CloseApp':
            appHost.close(effect.sessionId);
            break;
        case 'Count':
            count(effect.kind, effect.text);
            break;
        case 'OpenApp':
            appHost.open(effect.sessionId);
            break;
        case 'Send':
            castServer.send(effect.connectionId, effect.message);
            break;
        case 'ToPage':
            sendToPage(effect, state, parts);
            break;
    }
}

/**
 * Answer challenges for the TLS certificate the bridge presents.
 * @param dependencies - That certificate and the device credentials.
 * @returns Function from a challenge to the answer's bytes.
 */
function createAuthenticator(
    dependencies: BridgeDependencies
): BridgeParts['authenticate'] {
    const presented = new X509Certificate(dependencies.certificate.cert).raw;

    return (challenge) =>
        answerChallenge(challenge, dependencies.credentials, presented);
}

/**
 * Run the stand-in Cast device: senders on one side, the receiver page on the
 * other, the device state machine between them.
 * @param options - Command line options.
 * @param dependencies - Certificate, built files, browser and timing.
 * @returns The running bridge.
 */
export async function startBridge(
    options: BridgeOptions,
    dependencies: BridgeDependencies
): Promise<Bridge> {
    const { appId, timing } = dependencies;
    const log = (text: string): void => {
        dependencies.log(clip(escapeControls(text), MAX_LOG_LINE_LENGTH));
    };
    const { identity } = options;
    const addresses = dependencies.interfaces.map(({ address }) => address);
    const cleanups: (() => Promise<void>)[] = [];
    let responder: MdnsResponder | null = null;
    let state = INITIAL_DEVICE_STATE;

    const { count, counts } = createTally(log);
    const own = {
        authenticate: createAuthenticator(dependencies),
        count
    };
    const close = async (): Promise<void> => {
        for (const cleanup of cleanups.splice(0).reverse()) {
            await cleanup();
        }
    };
    const dispatch = (event: DeviceEvent): void => {
        const reduction = reduceDevice(state, event, appId);

        state = reduction.state;

        for (const effect of reduction.effects) {
            runEffect(effect, state, { ...own, appHost, castServer });
        }

        responder?.update(state.app?.statusText ?? null);
    };
    const markGone = (connectionId: string): void => {
        appHost.markGone(String(state.app?.sessionId), connectionId);
    };
    const appHost = await startAppHost({
        count,
        distDir: dependencies.distDir,
        launchMs: timing.launchMs,
        log,
        mediaMs: timing.mediaMs,
        onEvent: dispatch,
        openAppPage: dependencies.openAppPage
    });

    cleanups.push(appHost.closeAll);

    const castServer = await closeOnFailure(
        close,
        startCastServer({
            addresses,
            certificate: dependencies.certificate,
            count,
            heartbeat: timing.heartbeat,
            onLost: (connectionId) => {
                markGone(connectionId);
                dispatch({ connectionId, type: 'ConnectionLost' });
                // Once more: the message about it waits now, too.
                markGone(connectionId);
            },
            onMessage: (connectionId, message) => {
                dispatch({
                    connectionId,
                    freshId: randomUUID(),
                    message,
                    type: 'MessageReceived'
                });
            },
            port: options.port
        })
    );

    cleanups.push(castServer.close);

    const statusServer = await closeOnFailure(
        close,
        startStatusServer(options.statusPort, async () =>
            describeBridge(options, dependencies, state, {
                appHost,
                castServer,
                counts: counts(),
                responder
            })
        )
    );

    cleanups.push(statusServer.close);

    if (options.mdns) {
        responder = await closeOnFailure(
            close,
            startMdnsResponder({
                castPort: castServer.port,
                identity,
                interfaces: dependencies.interfaces,
                log: (text) => {
                    count('mdns', text);
                },
                openSocket: dependencies.openSocket,
                repeatMs: timing.announceRepeatMs
            })
        );
        cleanups.push(responder.close);
    }

    return { castPort: castServer.port, close, statusUrl: statusServer.url };
}

/**
 * Wait for a part to start, and close the others when it cannot.
 * @param close - Closes what already runs.
 * @param starting - The part that is starting.
 * @returns The started part.
 */
async function closeOnFailure<T>(
    close: () => Promise<void>,
    starting: Promise<T>
): Promise<T> {
    try {
        return await starting;
    } catch (error) {
        await close();
        throw error;
    }
}
