import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { describe, expect, test, vi } from 'vitest';
import { DNS_TYPE } from '../dns.ts';
import { startMdnsResponder } from '../mdnsResponder.ts';
import { openMulticastSocket } from '../multicastSocket.ts';
import { queryPacket, SERVICE } from './dns.helpers.ts';
import { eventually } from './eventually.helpers.ts';
import { GROUP, IDENTITY, LOOPBACK, respond } from './mdns.helpers.ts';

/** A second question whose label is 63 bytes of 0xFF: not text in any way. */
const HOSTILE_QUESTION = Buffer.concat([
    Uint8Array.of(63),
    Buffer.alloc(63, 0xff),
    Uint8Array.of(0, 0, DNS_TYPE.PTR, 0, 1)
]);

/**
 * Put further questions behind the first one of a query.
 * @param first - One-question query.
 * @param more - Encoded questions.
 * @returns Packet bytes.
 */
function withMore(first: Buffer, more: readonly Uint8Array[]): Buffer {
    const packet = Buffer.concat([first, ...more]);

    packet.writeUInt16BE(1 + more.length, 4);

    return packet;
}

describe('mDNS responder', () => {
    test('announces twice on each interface, again when the app changes, and says goodbye', async () => {
        const { close, closed, sent, update } = await respond([
            LOOPBACK,
            '192.0.2.7'
        ]);

        expect(sent.map(({ from, to }) => [from, to])).toEqual([
            [LOOPBACK, GROUP],
            ['192.0.2.7', GROUP]
        ]);
        await eventually(() => {
            expect(sent).toHaveLength(4);
        });
        update(null);
        expect(sent).toHaveLength(4);
        update('Ready');
        expect(sent).toHaveLength(6);
        expect(sent[4]?.text).toContain('rs=Ready');
        await close();
        expect(sent).toHaveLength(8);
        expect(closed).toEqual([LOOPBACK, '192.0.2.7']);
    });

    test('answers directly or to the group, and only on the interface that was asked', async () => {
        const { ask, close, log, sent, sockets } = await respond([
            LOOPBACK,
            '192.0.2.7'
        ]);
        const query = queryPacket(SERVICE, DNS_TYPE.PTR);
        const direct = queryPacket(SERVICE, DNS_TYPE.PTR, { unicast: true });
        const neighbour = { address: '192.0.2.8', port: 5353 };
        const resolver = { address: '192.0.2.8', port: 50_000 };

        sent.length = 0;
        ask('192.0.2.7', query, neighbour);
        ask('192.0.2.7', direct, neighbour);
        ask('192.0.2.7', query, resolver);
        ask(LOOPBACK, query, neighbour);
        ask('192.0.2.7', query, { address: LOOPBACK, port: 5353 });
        ask('192.0.2.7', queryPacket(['x'], 1), neighbour);
        ask('192.0.2.7', Uint8Array.of(1), neighbour);
        expect(sent.map(({ to }) => to)).toEqual([GROUP, neighbour, resolver]);
        sockets.get(LOOPBACK)?.onError('it broke');
        expect(log).toHaveBeenCalledWith('mDNS on 127.0.0.1: it broke');
        await close();
    });

    test('goes on without an interface that has no multicast', async () => {
        const { close, log, sent } = await respond(['192.0.2.99', LOOPBACK]);

        expect(log).toHaveBeenCalledWith(
            'No mDNS on 192.0.2.99: Error: no multicast here'
        );
        expect(sent).toHaveLength(1);
        await close();
    });

    test('answers the good question of a query and drops the one that is not text', async () => {
        const { ask, close, sent } = await respond([LOOPBACK]);

        sent.length = 0;
        expect(() => {
            ask(
                LOOPBACK,
                withMore(queryPacket(SERVICE, DNS_TYPE.PTR, { id: 3 }), [
                    HOSTILE_QUESTION
                ]),
                { address: LOOPBACK, port: 50_000 }
            );
        }).not.toThrow();
        expect(sent).toHaveLength(1);
        expect(sent[0]?.text).not.toContain('\u00ff');
        await close();
    });

    test('reads on loopback only what this computer sent', async () => {
        const { ask, close, malformed, sent } = await respond([LOOPBACK]);
        const query = queryPacket(SERVICE, DNS_TYPE.PTR);

        sent.length = 0;

        for (const address of ['192.0.2.8', '10.0.0.1', '128.0.0.1']) {
            ask(LOOPBACK, query, { address, port: 5353 });
            ask(LOOPBACK, Uint8Array.of(1), { address, port: 5353 });
        }

        expect(sent).toEqual([]);
        expect(malformed()).toBe(0);
        ask(LOOPBACK, query, { address: '127.0.0.9', port: 5353 });
        expect(sent).toHaveLength(1);
        await close();
    });

    test('reads on another interface only what its own network sent', async () => {
        const { ask, close, sent } = await respond(['192.0.2.7']);
        const query = queryPacket(SERVICE, DNS_TYPE.PTR);

        sent.length = 0;

        for (const address of ['192.0.3.8', '198.51.100.8', LOOPBACK]) {
            ask('192.0.2.7', query, { address, port: 5353 });
        }

        expect(sent).toEqual([]);
        ask('192.0.2.7', query, { address: '192.0.2.200', port: 5353 });
        expect(sent).toHaveLength(1);
        await close();
    });

    test('drops and counts what is too large or malformed, and goes on', async () => {
        const { ask, close, log, malformed, sent } = await respond([LOOPBACK]);
        const query = queryPacket(SERVICE, DNS_TYPE.PTR);
        const from = { address: LOOPBACK, port: 5353 };

        sent.length = 0;
        ask(LOOPBACK, Buffer.concat([query, Buffer.alloc(9000)]), from);
        ask(LOOPBACK, Uint8Array.of(1), from);
        ask(LOOPBACK, Uint8Array.of(0, 0, 0x84, 0), from);
        ask(
            LOOPBACK,
            withMore(query, Array(64).fill(query.subarray(12))),
            from
        );
        expect(sent).toEqual([]);
        expect(malformed()).toBe(3);
        expect(log).toHaveBeenCalledExactlyOnceWith(
            'mDNS on 127.0.0.1: dropped a malformed datagram; more are only counted, on the status page'
        );
        ask(LOOPBACK, query, from);
        expect(sent).toHaveLength(1);
        await close();
    });

    test('closes the sockets it opened when it cannot announce the device', async () => {
        const closed: string[] = [];

        await expect(
            startMdnsResponder({
                castPort: 8009,
                identity: { ...IDENTITY, model: '漢'.repeat(20) },
                interfaces: [
                    {
                        address: LOOPBACK,
                        internal: true,
                        name: 'lo0',
                        prefix: 8
                    }
                ],
                log: vi.fn<(text: string) => void>(),
                openSocket: async (options) =>
                    Promise.resolve({
                        close: async () => {
                            closed.push(options.interfaceAddress);

                            return Promise.resolve();
                        },
                        port: options.port,
                        send: async () => Promise.resolve()
                    }),
                repeatMs: 20
            })
        ).rejects.toThrow('Not a DNS label');
        expect(closed).toEqual([LOOPBACK]);
    });

    test('survives hostile datagrams from a real socket and answers the next question', async () => {
        const ports: number[] = [];
        const responder = await startMdnsResponder({
            castPort: 8009,
            identity: IDENTITY,
            interfaces: [
                { address: LOOPBACK, internal: true, name: 'lo0', prefix: 8 }
            ],
            log: vi.fn<(text: string) => void>(),
            openSocket: async (options) => {
                const socket = await openMulticastSocket({
                    ...options,
                    bindAddress: LOOPBACK,
                    port: 0
                });

                ports.push(socket.port);

                return socket;
            },
            repeatMs: 60_000
        });
        const peer = createSocket('udp4');

        peer.bind(0, LOOPBACK);
        await once(peer, 'listening');

        const answers: number[] = [];
        const query = queryPacket(SERVICE, DNS_TYPE.PTR, { id: 77 });

        peer.on('message', (bytes) => {
            answers.push(bytes.readUInt16BE(0));
        });

        for (const datagram of [
            withMore(queryPacket(SERVICE, DNS_TYPE.PTR, { id: 5 }), [
                HOSTILE_QUESTION
            ]),
            Buffer.from('00000000000100000000', 'hex'),
            query
        ]) {
            peer.send(datagram, ports[0] ?? 0, LOOPBACK);
        }

        await eventually(() => {
            expect(answers).toEqual([5, 77]);
        });
        peer.close();
        await responder.close();
    });
});
