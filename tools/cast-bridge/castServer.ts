import type { Socket } from 'node:net';
import { createServer, type Server, type TLSSocket } from 'node:tls';
import {
    decodeCastMessage,
    encodeCastMessage,
    type CastMessage
} from './castMessage.ts';
import type { Certificate } from './certificate.ts';
import { NAMESPACE, PLATFORM_ID } from './deviceModel.ts';
import { createFrameReader, encodeFrame, type FrameBatch } from './frames.ts';
import { MAX_CONNECTIONS, MAX_SENDER_WAITING_BYTES } from './limits.ts';
import { closeServer, listen } from './listen.ts';
import type { CountEvent } from './tally.ts';

/** How often a silent connection is asked for a sign of life, and dropped. */
export interface HeartbeatTiming {
    readonly idleMs: number;
    readonly pingMs: number;
}

export interface CastServerOptions {
    readonly addresses: readonly string[];
    readonly certificate: Certificate;
    readonly count: CountEvent;
    readonly heartbeat: HeartbeatTiming;
    readonly onLost: (connectionId: string) => void;
    readonly onMessage: (connectionId: string, message: CastMessage) => void;
    readonly port: number;
}

export interface CastServer {
    readonly close: () => Promise<void>;
    readonly connections: () => readonly string[];
    /** Close a connection at once, unheard from then on. */
    readonly drop: (connectionId: string) => void;
    readonly port: number;
    readonly send: (connectionId: string, message: CastMessage) => void;
}

const PING: CastMessage = {
    destinationId: '*',
    namespace: NAMESPACE.HEARTBEAT,
    payload: { kind: 'string', text: JSON.stringify({ type: 'PING' }) },
    sourceId: PLATFORM_ID
};

/**
 * Listen for Cast senders: CASTV2 messages over TLS, on the same port of
 * every chosen address.
 * @param options - Addresses, port, certificate and callbacks.
 * @returns The running server.
 */
export async function startCastServer(
    options: CastServerOptions
): Promise<CastServer> {
    const { count, heartbeat, onLost, onMessage } = options;
    const open = new Set<Socket>();
    const sockets = new Map<string, TLSSocket>();
    let accepted = 0;

    const send = (connectionId: string, message: CastMessage): void => {
        const frame = encodeFrame(encodeCastMessage(message));

        if (frame === null) {
            count(
                'longMessage',
                `${connectionId}: a message was too long to send`
            );
        } else {
            const socket = sockets.get(connectionId);

            socket?.write(frame);

            if (Number(socket?.writableLength) > MAX_SENDER_WAITING_BYTES) {
                count(
                    'connectionError',
                    `${connectionId}: does not read what it is sent`
                );
                socket?.destroy();
            }
        }
    };
    const read = (
        connectionId: string,
        socket: TLSSocket,
        { broken, frames }: FrameBatch
    ): void => {
        for (const message of frames.map(decodeCastMessage)) {
            // What it sent before it was dropped is not worth acting on.
            if (socket.destroyed) {
                return;
            }

            if (message === null) {
                count(
                    'malformedMessage',
                    `${connectionId}: dropped a malformed message`
                );
            } else {
                onMessage(connectionId, message);
            }
        }

        if (broken) {
            count(
                'connectionError',
                `${connectionId}: sent something that is not CASTV2`
            );
            socket.destroy();
        }
    };
    const accept = (socket: TLSSocket): void => {
        accepted += 1;

        const connectionId = `connection-${accepted}`;
        const reader = createFrameReader();
        const ping = setInterval(() => {
            send(connectionId, PING);
        }, heartbeat.pingMs);

        sockets.set(connectionId, socket);
        count(
            'connected',
            `${connectionId}: connected from ${String(socket.remoteAddress)}`
        );
        socket.setNoDelay(true);
        socket.on('data', (chunk: Buffer) => {
            read(connectionId, socket, reader.push(chunk));
        });
        socket.on('error', (error) => {
            count('connectionError', `${connectionId}: ${error.message}`);
        });
        socket.on('close', () => {
            clearInterval(ping);
            sockets.delete(connectionId);
            count('disconnected', `${connectionId}: disconnected`);
            onLost(connectionId);
        });
        watchSilence(socket, heartbeat.idleMs, () => {
            count('connectionError', `${connectionId}: silent for too long`);
            socket.destroy();
        });
    };

    const { port, servers } = await listenEverywhere(options, open, accept);

    return {
        close: async (): Promise<void> => {
            for (const socket of open) {
                socket.destroy();
            }

            await Promise.all(servers.map(closeServer));
        },
        connections: () => [...sockets.keys()],
        drop: (connectionId): void => {
            sockets.get(connectionId)?.destroy();
        },
        port,
        send
    };
}

/**
 * Listen on every address, on the same port: the one asked for, or the free
 * one the first address got.
 * @param options - Addresses, port and certificate.
 * @param open - Every socket, those in their handshake included.
 * @param accept - Takes a connection once its handshake is done.
 * @returns The port and the servers.
 */
async function listenEverywhere(
    options: CastServerOptions,
    open: Set<Socket>,
    accept: (socket: TLSSocket) => void
): Promise<{ readonly port: number; readonly servers: readonly Server[] }> {
    const { certificate, count, heartbeat } = options;
    const servers: Server[] = [];
    let port = options.port;

    for (const address of options.addresses) {
        const server = createServer(
            {
                cert: certificate.cert,
                handshakeTimeout: heartbeat.idleMs,
                key: certificate.key
            },
            accept
        );

        admit(server, open, count);
        server.on('tlsClientError', (error) => {
            count(
                'failedHandshake',
                `A TLS handshake failed: ${error.message}`
            );
        });
        servers.push(server);

        try {
            port = await listen(server, port, address);
        } catch (error) {
            for (const other of servers) {
                other.close();
            }

            throw error;
        }
    }

    return { port, servers };
}

/**
 * Keep track of a server's sockets from their first byte on: those still in
 * their handshake must not outlive close(), and they count for the limit.
 * @param server - Server.
 * @param open - The sockets of every address, together.
 * @param count - Counts a refused connection.
 */
function admit(server: Server, open: Set<Socket>, count: CountEvent): void {
    server.on('connection', (socket) => {
        if (open.size >= MAX_CONNECTIONS) {
            count(
                'refusedConnection',
                `Refused a connection: ${MAX_CONNECTIONS} are open already`
            );
            socket.destroy();

            return;
        }

        open.add(socket);
        socket.on('close', () => {
            open.delete(socket);
        });
    });
}

/**
 * Notice when a peer sends nothing for a while. Our own pings are traffic
 * too, so the socket's own timeout never fires.
 * @param socket - Socket to watch.
 * @param idleMs - Allowed silence.
 * @param onSilent - Called once when it lasted too long.
 */
function watchSilence(
    socket: TLSSocket,
    idleMs: number,
    onSilent: () => void
): void {
    let timer = setTimeout(onSilent, idleMs);

    socket.on('data', () => {
        clearTimeout(timer);
        timer = setTimeout(onSilent, idleMs);
    });
    socket.on('close', () => {
        clearTimeout(timer);
    });
}
