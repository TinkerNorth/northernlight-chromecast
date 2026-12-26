import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { promisify } from 'node:util';

/** Where a datagram came from or goes to. */
export interface Endpoint {
    readonly address: string;
    readonly port: number;
}

export interface MulticastSocketOptions {
    /** Address to receive on. Only the wildcard hears a multicast group everywhere. */
    readonly bindAddress: string;
    readonly group: string;
    /** IPv4 address of the interface to join the group on and send from. */
    readonly interfaceAddress: string;
    readonly onError: (text: string) => void;
    readonly onMessage: (bytes: Uint8Array, from: Endpoint) => void;
    readonly port: number;
}

export interface MulticastSocket {
    readonly close: () => Promise<void>;
    readonly port: number;
    /** Send, and resolve once the datagram left (or failed, via onError). */
    readonly send: (bytes: Uint8Array, to: Endpoint) => Promise<void>;
}

export type OpenMulticastSocket = (
    options: MulticastSocketOptions
) => Promise<MulticastSocket>;

const MULTICAST_TTL = 255;

/**
 * Open a UDP socket on one interface's share of a multicast group. The port
 * is shared, since the system's own mDNS responder holds it too.
 * @param options - Group, port, interface and callbacks.
 * @returns The open socket.
 */
export async function openMulticastSocket(
    options: MulticastSocketOptions
): Promise<MulticastSocket> {
    const { bindAddress, group, interfaceAddress, onError, onMessage, port } =
        options;
    const socket = createSocket({ reuseAddr: true, type: 'udp4' });
    const report = (error: unknown): void => {
        onError(String(error));
    };
    const sendDatagram = promisify(
        (
            bytes: Uint8Array,
            to: Endpoint,
            done: (error: Error | null) => void
        ) => {
            socket.send(bytes, to.port, to.address, done);
        }
    );

    socket.on('message', (bytes, from) => {
        onMessage(bytes, { address: from.address, port: from.port });
    });
    socket.bind(port, bindAddress);
    await once(socket, 'listening');
    socket.on('error', report);

    try {
        socket.addMembership(group, interfaceAddress);
        socket.setMulticastInterface(interfaceAddress);
        socket.setMulticastTTL(MULTICAST_TTL);
        socket.setMulticastLoopback(true);
    } catch (error) {
        socket.close();
        throw error;
    }

    return {
        close: async (): Promise<void> => {
            const closed = once(socket, 'close');

            socket.close();
            await closed;
        },
        port: socket.address().port,
        send: async (bytes, to): Promise<void> => {
            try {
                await sendDatagram(bytes, to);
            } catch (error) {
                report(error);
            }
        }
    };
}
