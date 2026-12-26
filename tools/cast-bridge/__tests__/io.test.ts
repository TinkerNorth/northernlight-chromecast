import { createSocket, Socket } from 'node:dgram';
import { once } from 'node:events';
import { X509Certificate } from 'node:crypto';
import { connect as connectTcp, Server } from 'node:net';
import { connect as connectTls, TLSSocket } from 'node:tls';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { startCastServer, type CastServer } from '../castServer.ts';
import { createTally } from '../tally.ts';
import { createCertificate, type Certificate } from '../certificate.ts';
import { NAMESPACE } from '../deviceModel.ts';
import { encodeFrame } from '../frames.ts';
import { openMulticastSocket, type Endpoint } from '../multicastSocket.ts';
import { findPrimaryAddress, listAddresses } from '../network.ts';
import { connectCastClient } from './castClient.helpers.ts';
import { eventually } from './eventually.helpers.ts';

const LOOPBACK = '127.0.0.1';
const NEVER = { idleMs: 60_000, pingMs: 60_000 };
const GROUP = { address: '224.0.0.251', port: 5353 };

let certificate: Certificate;
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
    certificate = await createCertificate('test-device');
});

afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();

    for (const cleanup of cleanups.splice(0)) {
        await cleanup();
    }
});

/**
 * Start a CASTV2 server that records what happens.
 * @param overrides - Options to change.
 * @returns The server and its records.
 */
async function serve(
    overrides: Partial<Parameters<typeof startCastServer>[0]> = {}
): Promise<{
    readonly log: ReturnType<typeof vi.fn<(text: string) => void>>;
    readonly lost: ReturnType<typeof vi.fn<(id: string) => void>>;
    readonly onMessage: ReturnType<
        typeof vi.fn<Parameters<typeof startCastServer>[0]['onMessage']>
    >;
    readonly server: CastServer;
}> {
    const log = vi.fn<(text: string) => void>();
    const lost = vi.fn<(id: string) => void>();
    const onMessage =
        vi.fn<Parameters<typeof startCastServer>[0]['onMessage']>();
    const server = await startCastServer({
        addresses: [LOOPBACK],
        certificate,
        count: createTally(log).count,
        heartbeat: NEVER,
        onLost: lost,
        onMessage,
        port: 0,
        ...overrides
    });

    cleanups.push(server.close);

    return { log, lost, onMessage, server };
}

describe('certificate', () => {
    test('is a key and a certificate, and a missing openssl says so', async () => {
        expect(certificate.key).toContain('PRIVATE KEY');
        expect(certificate.cert).toContain('BEGIN CERTIFICATE');
        await expect(
            createCertificate('x', [], 'no-such-openssl')
        ).rejects.toThrow('no-such-openssl');
    });

    test('names loopback always, and each address it listens on once', async () => {
        const local = new X509Certificate(certificate.cert);
        const { cert } = await createCertificate('lan', [
            LOOPBACK,
            '192.0.2.7'
        ]);
        const lan = new X509Certificate(cert);

        expect(local.subjectAltName).toBe(
            'DNS:localhost, IP Address:127.0.0.1'
        );
        expect(local.checkIP('192.0.2.7')).toBeUndefined();
        expect(lan.subjectAltName).toBe(
            'DNS:localhost, IP Address:127.0.0.1, IP Address:192.0.2.7'
        );
    });
});

describe('CASTV2 server', () => {
    test('is validated by a client that trusts its certificate', async () => {
        const { server } = await serve();
        const client = await connectCastClient(server.port, certificate.cert);

        expect(client.socket.authorized).toBe(true);
        expect(client.socket.getPeerX509Certificate()?.raw).toEqual(
            new X509Certificate(certificate.cert).raw
        );
    });

    test('is refused by a client that trusts nothing of it, or another certificate for the same names', async () => {
        const { server } = await serve();
        const other = await createCertificate('test-device');
        const stranger = connectTls({ host: LOOPBACK, port: server.port });

        await expect(once(stranger, 'secureConnect')).rejects.toMatchObject({
            code: 'DEPTH_ZERO_SELF_SIGNED_CERT'
        });
        await expect(
            connectCastClient(server.port, other.cert)
        ).rejects.toThrow('self-signed certificate');
    });

    test('is refused under an address its certificate does not name', async () => {
        const { server } = await serve();
        const socket = connectTls({
            ca: certificate.cert,
            host: LOOPBACK,
            port: server.port,
            servername: 'elsewhere.example'
        });

        await expect(once(socket, 'secureConnect')).rejects.toMatchObject({
            code: 'ERR_TLS_CERT_ALTNAME_INVALID'
        });
    });

    test('carries messages both ways and says when a sender is gone', async () => {
        const { lost, onMessage, server } = await serve();
        const client = await connectCastClient(server.port, certificate.cert);

        client.send('receiver-0', 'n', { a: 1 });
        await eventually(() => {
            expect(onMessage).toHaveBeenCalledWith('connection-1', {
                destinationId: 'receiver-0',
                namespace: 'n',
                payload: { kind: 'string', text: '{"a":1}' },
                sourceId: 'sender-0'
            });
        });
        expect(server.connections()).toEqual(['connection-1']);
        server.send('connection-1', {
            destinationId: 'sender-0',
            namespace: 'n',
            payload: { kind: 'string', text: '{"b":2}' },
            sourceId: 'receiver-0'
        });
        await client.receive(({ body }) => body['b'] === 2);
        client.close();
        await eventually(() => {
            expect(lost).toHaveBeenCalledWith('connection-1');
        });
        expect(server.connections()).toEqual([]);
    });

    test('logs a malformed message and a message too long to send, and drops a peer that is not CASTV2', async () => {
        const { log, onMessage, server } = await serve();
        const client = await connectCastClient(server.port, certificate.cert);

        client.socket.write(
            encodeFrame(Uint8Array.of(0xff)) ?? new Uint8Array()
        );
        await eventually(() => {
            expect(log).toHaveBeenCalledWith(
                'connection-1: dropped a malformed message'
            );
        });
        server.send('connection-1', {
            destinationId: 'sender-0',
            namespace: 'n',
            payload: { kind: 'string', text: 'x'.repeat(70_000) },
            sourceId: 'receiver-0'
        });
        expect(log).toHaveBeenCalledWith(
            'connection-1: a message was too long to send'
        );
        client.socket.write('GET / HTTP/1.1\r\n\r\n');
        await client.closed;
        expect(onMessage).not.toHaveBeenCalled();
    });

    test('hears nothing more from a connection it was told to drop', async () => {
        const dropped: string[] = [];
        const { onMessage, server } = await serve();

        onMessage.mockImplementation((connectionId) => {
            dropped.push(connectionId);
            server.drop(connectionId);
        });

        const client = await connectCastClient(server.port, certificate.cert);

        // Both arrive in one piece.
        client.socket.cork();
        client.send('receiver-0', NAMESPACE.HEARTBEAT, { type: 'PING' });
        client.send('receiver-0', NAMESPACE.HEARTBEAT, { type: 'PING' });
        client.socket.uncork();
        await client.closed;
        expect(dropped).toEqual(['connection-1']);
        server.drop('connection-1');
    });

    test('pings, keeps a sender that answers and drops one that stays silent', async () => {
        vi.useFakeTimers({
            toFake: [
                'clearInterval',
                'clearTimeout',
                'setInterval',
                'setTimeout'
            ]
        });

        const { log, onMessage, server } = await serve({
            heartbeat: { idleMs: 15_000, pingMs: 5000 }
        });
        const answers = (id: string): number =>
            onMessage.mock.calls.filter(([from]) => from === id).length;

        await connectCastClient(server.port, certificate.cert);

        const silent = await connectCastClient(server.port, certificate.cert, {
            answersPings: false
        });

        await eventually(() => {
            expect(server.connections()).toHaveLength(2);
        });

        for (const round of [1, 2]) {
            vi.advanceTimersByTime(5000);
            await eventually(() => {
                expect(answers('connection-1')).toBe(round);
            });
        }

        vi.advanceTimersByTime(4999);
        expect(log).not.toHaveBeenCalledWith(
            expect.stringContaining('silent for too long')
        );
        vi.advanceTimersByTime(1);
        await silent.closed;
        expect(log).toHaveBeenCalledWith('connection-2: silent for too long');
        await eventually(() => {
            expect(server.connections()).toEqual(['connection-1']);
        });
        expect(answers('connection-2')).toBe(0);
    });

    test('logs one line a second for handshakes that fail', async () => {
        const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
        const { log, server } = await serve();
        const fail = async (): Promise<void> => {
            const plain = connectTcp(server.port, LOOPBACK);

            plain.on('error', () => plain.destroy());
            plain.write('hello, this is not a TLS client hello\n');
            await once(plain, 'close');
        };

        for (let index = 0; index < 20; index += 1) {
            await fail();
        }

        now.mockReturnValue(2000);
        await fail();

        const lines = log.mock.calls.filter(([line]) =>
            line.includes('A TLS handshake failed')
        );

        expect(lines).toHaveLength(2);
        expect(lines[1]?.[0]).toContain('(and 19 more like it before)');
    });

    test('logs a reset connection and a peer that does not speak TLS', async () => {
        const { log, server } = await serve();
        const plain = connectTcp(server.port, LOOPBACK);

        plain.on('error', () => plain.destroy());
        plain.write('hello, this is not a TLS client hello\n');
        await eventually(() => {
            expect(log).toHaveBeenCalledWith(
                expect.stringContaining('A TLS handshake failed')
            );
        });

        const raw = connectTcp(server.port, LOOPBACK);
        const secure = connectTls({ ca: certificate.cert, socket: raw });

        secure.on('error', () => secure.destroy());
        await eventually(() => {
            expect(server.connections()).toEqual(['connection-1']);
        });
        raw.resetAndDestroy();
        await eventually(() => {
            expect(log).toHaveBeenCalledWith(
                expect.stringMatching(/^connection-1: .*ECONNRESET/u)
            );
            expect(server.connections()).toEqual([]);
        });
    });

    test('takes 32 connections and no more, those still in their handshake included', async () => {
        const { log, server } = await serve();
        const waiting = Array.from({ length: 31 }, () =>
            connectTcp(server.port, LOOPBACK)
        );

        await Promise.all(
            waiting.map(async (socket) => once(socket, 'connect'))
        );

        const client = await connectCastClient(server.port, certificate.cert);
        const refused = connectTcp(server.port, LOOPBACK);

        refused.on('error', () => refused.destroy());
        await once(refused, 'close');
        expect(log).toHaveBeenCalledWith(
            'Refused a connection: 32 are open already'
        );
        waiting[0]?.destroy();
        client.send('receiver-0', 'n', {});
        await eventually(async () => {
            const next = await connectCastClient(server.port, certificate.cert);

            next.close();
        });

        for (const socket of waiting) {
            socket.destroy();
        }
    });

    test('drops a sender for which more than 1 MiB waits, and says so', async () => {
        const listening = vi.spyOn(Server.prototype, 'listen');
        const { log, server } = await serve();
        const [tlsServer] = listening.mock.contexts;

        if (!(tlsServer instanceof Server)) {
            expect.fail('no server listens');
        }

        const accepted = once(tlsServer, 'secureConnection');
        const client = await connectCastClient(server.port, certificate.cert);
        const ends: readonly unknown[] = await accepted;
        const [end] = ends;

        if (!(end instanceof TLSSocket)) {
            expect.fail('the server has no socket');
        }

        const send = (): void => {
            server.send('connection-1', {
                destinationId: 'sender-0',
                namespace: 'n',
                payload: { kind: 'string', text: 'x'.repeat(60_000) },
                sourceId: 'receiver-0'
            });
        };

        // It takes nothing more, whatever the system would take for it.
        end.cork();

        for (let count = 0; count < 17; count += 1) {
            send();
        }

        expect(end.destroyed).toBe(false);
        send();
        expect(end.destroyed).toBe(true);
        expect(log).toHaveBeenCalledWith(
            'connection-1: does not read what it is sent'
        );
        await client.closed;
        await eventually(() => {
            expect(server.connections()).toEqual([]);
        });
    });

    test('refuses a port that is taken, on any of its addresses', async () => {
        const { server } = await serve();

        await expect(serve({ port: server.port })).rejects.toThrow(
            'EADDRINUSE'
        );
    });
});

describe('network', () => {
    test('lists loopback, and finds the primary address or none', async () => {
        expect(listAddresses()).toContainEqual(
            expect.objectContaining({
                address: LOOPBACK,
                internal: true,
                prefix: 8
            })
        );
        expect(listAddresses({ gone: undefined })).toEqual([]);
        expect(
            listAddresses({
                tun: [
                    {
                        address: '192.0.2.7',
                        cidr: null,
                        family: 'IPv4',
                        internal: false,
                        mac: '00:00:00:00:00:00',
                        netmask: '255.0.255.0'
                    }
                ]
            })
        ).toEqual([
            { address: '192.0.2.7', internal: false, name: 'tun', prefix: 32 }
        ]);

        const bind = vi.spyOn(Socket.prototype, 'bind');

        expect(await findPrimaryAddress(LOOPBACK, LOOPBACK)).toBe(LOOPBACK);
        expect(await findPrimaryAddress('::1', LOOPBACK)).toBeNull();
        expect(bind.mock.calls).toEqual([
            [0, LOOPBACK],
            [0, LOOPBACK]
        ]);
        bind.mockRestore();
    });
});

describe('multicast socket', () => {
    test('receives, answers and reports a datagram it cannot send', async () => {
        const onError = vi.fn<(text: string) => void>();
        const onMessage = vi.fn<(bytes: Uint8Array, from: Endpoint) => void>();
        const socket = await openMulticastSocket({
            bindAddress: LOOPBACK,
            group: GROUP.address,
            interfaceAddress: LOOPBACK,
            onError,
            onMessage,
            port: 0
        });
        const peer = createSocket('udp4');

        cleanups.push(socket.close);
        peer.bind(0, LOOPBACK);
        await once(peer, 'listening');
        peer.send('ask', socket.port, LOOPBACK);
        await eventually(() => {
            expect(onMessage).toHaveBeenCalledWith(Buffer.from('ask'), {
                address: LOOPBACK,
                port: peer.address().port
            });
        });

        const answered = once(peer, 'message');

        await socket.send(Buffer.from('answer'), {
            address: LOOPBACK,
            port: peer.address().port
        });
        expect((await answered)[0]).toEqual(Buffer.from('answer'));
        await socket.send(new Uint8Array(70_000), {
            address: LOOPBACK,
            port: peer.address().port
        });
        expect(onError).toHaveBeenCalledWith(
            expect.stringContaining('EMSGSIZE')
        );
        peer.close();
    });

    test('closes the socket when the group cannot be joined', async () => {
        const close = vi.spyOn(Socket.prototype, 'close');

        await expect(
            openMulticastSocket({
                bindAddress: LOOPBACK,
                group: '192.0.2.1',
                interfaceAddress: LOOPBACK,
                onError: vi.fn<(text: string) => void>(),
                onMessage: vi.fn<() => void>(),
                port: 0
            })
        ).rejects.toThrow('addMembership');
        expect(close).toHaveBeenCalledTimes(1);
        close.mockRestore();
    });
});
