import { vi } from 'vitest';
import { startMdnsResponder } from '../mdnsResponder.ts';
import type { Endpoint, MulticastSocketOptions } from '../multicastSocket.ts';

export const LOOPBACK = '127.0.0.1';
export const GROUP = { address: '224.0.0.251', port: 5353 };

export const IDENTITY = {
    id: '0123456789abcdef0123456789abcdef',
    model: 'Chromecast',
    name: 'Test TV'
};

/**
 * Start a responder on in-memory sockets.
 * @param addresses - Interface addresses; 192.0.2.99 cannot be opened.
 * @returns The responder, what it sent and a way to ask it.
 */
export async function respond(addresses: readonly string[]): Promise<{
    readonly ask: (address: string, bytes: Uint8Array, from: Endpoint) => void;
    readonly close: () => Promise<void>;
    readonly closed: string[];
    readonly log: ReturnType<typeof vi.fn<(text: string) => void>>;
    readonly malformed: () => number;
    readonly sent: {
        readonly from: string;
        readonly text: string;
        readonly to: Endpoint;
    }[];
    readonly sockets: Map<string, MulticastSocketOptions>;
    readonly update: (text: string | null) => void;
}> {
    const closed: string[] = [];
    const log = vi.fn<(text: string) => void>();
    const sent: { from: string; text: string; to: Endpoint }[] = [];
    const sockets = new Map<string, MulticastSocketOptions>();
    const responder = await startMdnsResponder({
        castPort: 8009,
        identity: IDENTITY,
        interfaces: addresses.map((address) => ({
            address,
            internal: address === LOOPBACK,
            name: address,
            prefix: address === LOOPBACK ? 8 : 24
        })),
        log,
        openSocket: async (options) => {
            const from = options.interfaceAddress;

            if (from === '192.0.2.99') {
                throw new Error('no multicast here');
            }

            sockets.set(from, options);

            return Promise.resolve({
                close: async () => {
                    closed.push(from);

                    return Promise.resolve();
                },
                port: options.port,
                send: async (bytes, to) => {
                    sent.push({
                        from,
                        text: Buffer.from(bytes).toString('latin1'),
                        to
                    });

                    return Promise.resolve();
                }
            });
        },
        repeatMs: 20
    });

    return {
        ...responder,
        ask: (address, bytes, from) =>
            sockets.get(address)?.onMessage(bytes, from),
        closed,
        log,
        sent,
        sockets
    };
}
