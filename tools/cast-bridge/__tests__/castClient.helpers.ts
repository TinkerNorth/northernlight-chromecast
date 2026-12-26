import { once } from 'node:events';
import { connect, type TLSSocket } from 'node:tls';
import {
    decodeCastMessage,
    encodeCastMessage,
    type CastMessage,
    type CastPayload
} from '../castMessage.ts';
import { NAMESPACE, PLATFORM_ID } from '../deviceModel.ts';
import { createFrameReader, encodeFrame } from '../frames.ts';

const WAIT_MS = 15_000;

type JsonObject = Readonly<Record<string, unknown>>;

export interface ReceivedJson {
    readonly body: JsonObject;
    /** The payload when it is bytes. */
    readonly bytes: Uint8Array | null;
    readonly from: string;
    readonly namespace: string;
    readonly to: string;
}

/** The least a CASTV2 sender needs: TLS, framing, JSON and waiting. */
export interface CastClient {
    readonly close: () => void;
    readonly closed: Promise<void>;
    readonly received: readonly ReceivedJson[];
    /** Resolves with the first message, past or future, that matches. */
    readonly receive: (
        matches: (message: ReceivedJson) => boolean
    ) => Promise<ReceivedJson>;
    readonly send: (to: string, namespace: string, body: unknown) => void;
    readonly sendBytes: (
        to: string,
        namespace: string,
        bytes: Uint8Array
    ) => void;
    readonly sendText: (to: string, namespace: string, text: string) => void;
    /**
     * Resolves once the bridge has handled all that was sent before, or has
     * hung up: it answers a heartbeat in its turn.
     */
    readonly settled: () => Promise<void>;
    readonly socket: TLSSocket;
}

/**
 * Read a message's JSON body.
 * @param message - Received message.
 * @returns The body, or an empty object for bytes.
 */
function readBody(message: CastMessage): JsonObject {
    const value: unknown =
        message.payload.kind === 'string'
            ? JSON.parse(message.payload.text)
            : null;

    return typeof value === 'object' && value !== null
        ? Object.fromEntries(Object.entries(value))
        : {};
}

/**
 * Open a validated TLS connection to a Cast device on this computer.
 * @param port - CASTV2 port on this computer.
 * @param trusted - The one certificate to trust, PEM.
 * @param options - Client options.
 * @param options.answersPings - Whether to answer heartbeats (default true).
 * @param options.sourceId - Reads the id it sends under (default sender-0).
 * @returns The client, once connected.
 */
export async function connectCastClient(
    port: number,
    trusted: string,
    options: {
        readonly answersPings?: boolean;
        readonly sourceId?: () => string;
    } = {}
): Promise<CastClient> {
    const socket = connect({ ca: trusted, host: '127.0.0.1', port });
    const reader = createFrameReader();
    const received: ReceivedJson[] = [];
    const waiting = new Set<() => void>();
    let asked = 0;
    const closed = new Promise<void>((resolve) => {
        socket.on('close', () => {
            resolve();
        });
    });
    const sendPayload = (
        to: string,
        namespace: string,
        payload: CastPayload
    ): void => {
        const frame = encodeFrame(
            encodeCastMessage({
                destinationId: to,
                namespace,
                payload,
                sourceId: options.sourceId?.() ?? 'sender-0'
            })
        );

        if (frame !== null) {
            socket.write(frame);
        }
    };
    const sendText = (to: string, namespace: string, text: string): void => {
        sendPayload(to, namespace, { kind: 'string', text });
    };
    const send = (to: string, namespace: string, body: unknown): void => {
        sendText(to, namespace, JSON.stringify(body));
    };

    socket.on('error', () => {
        socket.destroy();
    });
    socket.on('data', (chunk: Buffer) => {
        for (const frame of reader.push(chunk).frames) {
            const message = decodeCastMessage(frame);

            if (message !== null) {
                const body = readBody(message);

                received.push({
                    body,
                    bytes:
                        message.payload.kind === 'binary'
                            ? message.payload.bytes
                            : null,
                    from: message.sourceId,
                    namespace: message.namespace,
                    to: message.destinationId
                });

                if (body['type'] === 'PING' && options.answersPings !== false) {
                    send(message.sourceId, NAMESPACE.HEARTBEAT, {
                        type: 'PONG'
                    });
                }
            }
        }

        for (const check of [...waiting]) {
            check();
        }
    });
    await once(socket, 'secureConnect');

    const receive: CastClient['receive'] = async (matches) =>
        new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                waiting.delete(check);
                reject(
                    new Error(
                        `No such message among ${JSON.stringify(received)}`
                    )
                );
            }, WAIT_MS);
            const check = (): void => {
                const found = received.find(matches);

                if (found !== undefined) {
                    clearTimeout(timer);
                    waiting.delete(check);
                    resolve(found);
                }
            };

            waiting.add(check);
            check();
        });

    return {
        close: (): void => {
            socket.end();
        },
        closed,
        receive,
        received,
        send,
        sendBytes: (to, namespace, bytes): void => {
            sendPayload(to, namespace, { bytes, kind: 'binary' });
        },
        sendText,
        settled: async (): Promise<void> => {
            const isAnswer = ({ body }: ReceivedJson): boolean =>
                body['type'] === 'PONG';

            asked += 1;

            const turn = asked;

            send(PLATFORM_ID, NAMESPACE.HEARTBEAT, { type: 'PING' });
            await Promise.race([
                closed,
                receive(
                    (message) =>
                        isAnswer(message) &&
                        received.filter(isAnswer).length >= turn
                )
            ]);
        },
        socket
    };
}
