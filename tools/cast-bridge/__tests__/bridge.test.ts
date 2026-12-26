import { randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect as connectTcp, Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    afterAll,
    afterEach,
    beforeAll,
    describe,
    expect,
    test,
    vi
} from 'vitest';
import type { OpenAppPage } from '../appHost.ts';
import {
    DEFAULT_TIMING,
    startBridge,
    type Bridge,
    type BridgeDependencies
} from '../bridge.ts';
import { encodeCastMessage } from '../castMessage.ts';
import { createCertificate, type Certificate } from '../certificate.ts';
import { NAMESPACE } from '../deviceModel.ts';
import {
    loadDevelopmentChain,
    type DevelopmentChain
} from '../developmentChain.ts';
import { parseOptions } from '../options.ts';
import { protobufFields, refuseAnswer } from './authVerifier.helpers.ts';
import { connectCastClient, type CastClient } from './castClient.helpers.ts';
import { eventually } from './eventually.helpers.ts';
import { FakePage } from './fakePage.helpers.ts';
import { clientFrame } from './webSocket.helpers.ts';

const APP_ID = '504F4E7F';
const APP_NAMESPACE = 'urn:x-cast:com.example.app';
const LOOPBACK = {
    address: '127.0.0.1',
    internal: true,
    name: 'lo0',
    prefix: 8
};

let certificate: Certificate;
let chain: DevelopmentChain;
let distDir = '';
let stateDir = '';
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
    certificate = await createCertificate('test-device');
    distDir = mkdtempSync(join(tmpdir(), 'cast-bridge-test-'));
    writeFileSync(join(distDir, 'index.html'), '<p>receiver</p>');
    stateDir = mkdtempSync(join(tmpdir(), 'cast-bridge-state-'));
    chain = await loadDevelopmentChain(stateDir);
}, 30_000);

afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();

    for (const cleanup of cleanups.splice(0).reverse()) {
        await cleanup();
    }
});

afterAll(() => {
    rmSync(distDir, { force: true, recursive: true });
    rmSync(stateDir, { force: true, recursive: true });
});

interface Setup {
    readonly bridge: Bridge;
    readonly log: ReturnType<typeof vi.fn<(text: string) => void>>;
    readonly pages: readonly FakePage[];
    readonly sender: CastClient;
}

/**
 * Start a bridge whose browser is a fake, with one sender connected to it.
 * @param overrides - Dependencies to change.
 * @param flags - More command line flags.
 * @returns The bridge, its pages and the sender.
 */
async function setUp(
    overrides: Partial<BridgeDependencies> = {},
    flags: readonly string[] = ['--no-mdns']
): Promise<Setup> {
    const pages: FakePage[] = [];
    const log = vi.fn<(text: string) => void>();
    const openAppPage: OpenAppPage = async (app) => {
        const page = new FakePage(app);

        pages.push(page);

        const close = async (): Promise<void> => {
            page.closes += 1;

            return Promise.resolve();
        };

        return Promise.resolve(close);
    };
    const bridge = await startBridge(
        parseOptions(['--port=0', '--status-port=0', ...flags], 'test-host'),
        {
            appId: APP_ID,
            certificate,
            credentials: chain.credentials,
            distDir,
            interfaces: [LOOPBACK],
            log,
            openAppPage,
            openSocket: async () => Promise.reject(new Error('unused')),
            timing: { ...DEFAULT_TIMING, mediaMs: 100 },
            ...overrides
        }
    );

    cleanups.push(bridge.close);

    const sender = await connectCastClient(bridge.castPort, certificate.cert);

    sender.send('receiver-0', NAMESPACE.CONNECTION, { type: 'CONNECT' });

    return { bridge, log, pages, sender };
}

/**
 * Read the status page.
 * @param bridge - Running bridge.
 * @returns Parsed status.
 */
async function status(bridge: Bridge): Promise<unknown> {
    const response = await fetch(bridge.statusUrl);

    return response.json();
}

/**
 * Watch every TCP server that starts from now on.
 * @returns How many of them still listen.
 */
function watchServers(): { readonly listening: () => number } {
    const listen = vi.spyOn(Server.prototype, 'listen');

    cleanups.push(async () => {
        listen.mockRestore();

        return Promise.resolve();
    });

    return {
        listening: () =>
            new Set(
                listen.mock.contexts.filter(
                    (server) => server instanceof Server && server.listening
                )
            ).size
    };
}

/**
 * Launch the app and let its page start.
 * @param setup - Running bridge.
 * @returns The page and its session id.
 */
async function launch(
    setup: Setup
): Promise<{ readonly page: FakePage; readonly sessionId: string }> {
    const { pages, sender } = setup;
    const before = pages.length;

    sender.send('receiver-0', NAMESPACE.RECEIVER, {
        appId: APP_ID,
        requestId: 1,
        type: 'LAUNCH'
    });
    await eventually(() => {
        expect(pages).toHaveLength(before + 1);
    });

    const page = pages[before] ?? expect.fail('no page was opened');

    expect(await page.connect()).toBe(101);
    page.tell({ namespaces: [APP_NAMESPACE], type: 'started' });

    const { body } = await sender.receive(
        (message) =>
            message.body['type'] === 'RECEIVER_STATUS' &&
            message.body['requestId'] === 1
    );
    const sessionId = /"sessionId":"([^"]+)"/u.exec(JSON.stringify(body))?.[1];

    return { page, sessionId: sessionId ?? expect.fail('no session id') };
}

describe('bridge', () => {
    test('shows an idle device on its status page, and nothing on other paths', async () => {
        const { bridge } = await setUp();

        await eventually(async () => {
            expect(await status(bridge)).toMatchObject({
                app: null,
                connections: ['connection-1'],
                device: {
                    addresses: ['127.0.0.1'],
                    appId: APP_ID,
                    name: 'Cast bridge',
                    port: bridge.castPort
                },
                mdns: null,
                media: null,
                receiver: null
            });
        });
        expect(
            (await fetch(bridge.statusUrl.replace('/status', '/'))).status
        ).toBe(404);
    });

    test('launches, relays both ways, keeps the last STATUS, measures and stops', async () => {
        const setup = await setUp({
            timing: { ...DEFAULT_TIMING, mediaMs: 60_000 }
        });
        const { bridge, pages, sender } = setup;
        const { page, sessionId } = await launch(setup);

        sender.send(sessionId, NAMESPACE.CONNECTION, { type: 'CONNECT' });
        sender.send(sessionId, APP_NAMESPACE, { type: 'PING' });
        await eventually(() => {
            expect(page.heard()).toContain(
                String.raw`"text":"{\"type\":\"PING\"}"`
            );
        });
        page.tell({ text: 'Ready', type: 'applicationState' });
        page.tell({
            namespace: APP_NAMESPACE,
            senderId: 'connection-1:sender-0',
            text: '{"type":"STATUS","phase":"ready"}',
            type: 'send'
        });
        page.tell({
            namespace: APP_NAMESPACE,
            senderId: null,
            text: '{"type":"OTHER"}',
            type: 'send'
        });
        await sender.receive(({ body }) => body['type'] === 'OTHER');
        expect(
            await sender.receive(({ body }) => body['type'] === 'STATUS')
        ).toMatchObject({ from: sessionId, namespace: APP_NAMESPACE });

        const reading = status(bridge);

        await eventually(() => {
            expect(page.heard()).toContain('"type":"media"');
        });

        const id = /"id":(\d+),"type":"media"\}$/u.exec(page.heard())?.[1];

        page.tell({ id: Number(id), media: { video: null }, type: 'media' });
        page.tell({ id: 999, media: {}, type: 'media' });
        expect(await reading).toMatchObject({
            app: {
                senders: ['connection-1:sender-0'],
                sessionId,
                state: 'running',
                statusText: 'Ready'
            },
            media: { video: null },
            receiver: { phase: 'ready', type: 'STATUS' }
        });

        sender.send('receiver-0', NAMESPACE.RECEIVER, {
            requestId: 2,
            sessionId,
            type: 'STOP'
        });
        await sender.receive(({ body }) => body['requestId'] === 2);
        await eventually(() => {
            expect(pages[0]?.closes).toBe(1);
            expect(page.heard()).toContain('{"type":"shutdown"}');
        });
        expect(await status(bridge)).toMatchObject({
            app: null,
            media: null,
            receiver: null
        });
    });

    test.each([8000, 30_000])(
        'relays a message whose lists go %i deep, and goes on',
        async (levels) => {
            const setup = await setUp();
            const { bridge, sender } = setup;
            const { page, sessionId } = await launch(setup);
            const text = `${'['.repeat(levels)}${']'.repeat(levels)}`;

            sender.send(sessionId, NAMESPACE.CONNECTION, { type: 'CONNECT' });
            sender.sendText(sessionId, APP_NAMESPACE, text);
            sender.send(sessionId, APP_NAMESPACE, { text: 'after it' });
            await eventually(() => {
                expect(page.heard().includes('after it')).toBe(true);
            });
            expect(page.heard().includes(`"text":"${text}"`)).toBe(true);
            expect(sender.socket.destroyed).toBe(false);
            expect(await status(bridge)).toMatchObject({
                app: { state: 'running' }
            });
        }
    );

    /** What a sender can fill the largest message with, in bytes it has room for. */
    const FILLINGS: readonly (readonly [
        string,
        (room: number) => string,
        number
    ])[] = [
        [
            'backslashes in a text',
            (room): string => `"${'\\'.repeat(room - 2 - (room % 2))}"`,
            131_022
        ],
        ['line breaks', (room): string => `${'\n'.repeat(room - 1)}0`, 131_023],
        [
            'numbers that are longer when they are written out',
            (room): string =>
                `[${'1e20,'.repeat(Math.floor((room - 5) / 5))}1e20]`,
            65_693
        ]
    ];

    test.each(FILLINGS)(
        'the largest message a sender can send, full of %s, is no larger for the page than limits.ts says',
        async (_filling, fill, expected) => {
            const setup = await setUp();
            // Every character of its id is written as two for the page.
            const sourceId = '"'.repeat(128);
            const sender = await connectCastClient(
                setup.bridge.castPort,
                certificate.cert,
                { sourceId: () => sourceId }
            );
            const { page, sessionId } = await launch(setup);
            const empty = encodeCastMessage({
                destinationId: sessionId,
                namespace: APP_NAMESPACE,
                payload: { kind: 'string', text: '' },
                sourceId
            });
            // The length of a long text takes two bytes more.
            const text = fill(65_536 - empty.byteLength - 2);

            sender.send(sessionId, NAMESPACE.CONNECTION, { type: 'CONNECT' });
            await sender.settled();
            await eventually(() => {
                expect(page.heard()).toContain('senderConnected');
            });

            const before = page.heard().length;

            sender.sendText(sessionId, APP_NAMESPACE, text);
            await sender.settled();
            await eventually(() => {
                expect(page.heard().slice(-20)).toContain('"message"}');
            });

            const size = page.heard().length - before;

            expect(size).toBe(expected);
            expect(size).toBeLessThan(129 * 1024);
        }
    );

    test('gives media as null when the page does not answer in time', async () => {
        const setup = await setUp();

        await launch(setup);
        expect(await status(setup.bridge)).toMatchObject({ media: null });
        setup.sender.send('nobody', APP_NAMESPACE, {});
        await eventually(() => {
            expect(setup.log).toHaveBeenCalledWith(
                expect.stringContaining('dropped a message from sender-0')
            );
        });
    });

    test.each([
        [
            'closes itself',
            (page: FakePage): void => {
                page.tell({ type: 'stop' });
            }
        ],
        [
            'loses its window',
            (page: FakePage): void => {
                page.app.onClosed();
            }
        ],
        [
            'loses its connection',
            (page: FakePage): void => {
                page.vanish();
            }
        ],
        [
            'crashes',
            (page: FakePage): void => {
                page.reset();
            }
        ],
        [
            'closes its WebSocket',
            (page: FakePage): void => {
                page.write(clientFrame(0x8, ''));
            }
        ]
    ])('reports the app stopped when it %s', async (_case, end) => {
        const setup = await setUp();
        const { page } = await launch(setup);

        end(page);
        await setup.sender.receive(
            ({ body }) =>
                body['type'] === 'RECEIVER_STATUS' &&
                body['requestId'] === 0 &&
                !JSON.stringify(body).includes('applications')
        );
        await eventually(() => {
            expect(page.closes).toBe(1);
        });
    });

    test('answers LAUNCH_ERROR when the browser does not open or the receiver does not start', async () => {
        const failing = await setUp({
            openAppPage: async () => Promise.reject(new Error('no browser'))
        });

        failing.sender.send('receiver-0', NAMESPACE.RECEIVER, {
            appId: APP_ID,
            requestId: 1,
            type: 'LAUNCH'
        });
        expect(
            await failing.sender.receive(
                ({ body }) => body['type'] === 'LAUNCH_ERROR'
            )
        ).toMatchObject({ body: { reason: 'SYSTEM_ERROR', requestId: 1 } });
        await eventually(() => {
            expect(failing.log).toHaveBeenCalledWith(
                'The receiver page is gone already: Error: no browser'
            );
        });

        const slow = await setUp({
            timing: { ...DEFAULT_TIMING, launchMs: 100 }
        });

        slow.sender.send('receiver-0', NAMESPACE.RECEIVER, {
            appId: APP_ID,
            requestId: 1,
            type: 'LAUNCH'
        });
        await slow.sender.receive(
            ({ body }) => body['type'] === 'LAUNCH_ERROR'
        );
        expect(slow.log).toHaveBeenCalledWith(
            'The receiver did not start in time'
        );
    });

    test('says that the app is launching for as long as its page has not started', async () => {
        const { bridge, sender } = await setUp();

        sender.send('receiver-0', NAMESPACE.RECEIVER, {
            appId: APP_ID,
            requestId: 1,
            type: 'LAUNCH'
        });
        await sender.settled();
        expect(await status(bridge)).toMatchObject({
            app: { senders: [], state: 'launching', statusText: '' },
            media: null
        });
    });

    test('serves the built files and lets only the launched page connect, once', async () => {
        const setup = await setUp();
        const { log, pages } = setup;
        const { page } = await launch(setup);
        const url = new URL(page.app.url);

        expect(await (await fetch(url)).text()).toBe('<p>receiver</p>');
        expect((await fetch(new URL('/none.js', url))).status).toBe(404);
        expect(await page.connect()).toBe(403);
        page.app.onClosed();
        await eventually(() => {
            expect(page.closes).toBe(1);
        });
        expect(await page.connect()).toBe(403);
        setup.sender.send('receiver-0', NAMESPACE.RECEIVER, {
            appId: APP_ID,
            requestId: 5,
            type: 'LAUNCH'
        });
        await eventually(() => {
            expect(pages).toHaveLength(2);
        });
        expect(await pages[1]?.connect('https://example.com')).toBe(403);
        expect(await pages[1]?.connect(undefined, false)).toBe(403);
        expect(log).toHaveBeenCalledWith(
            'Refused a WebSocket that is not the page of this launch'
        );
    });

    test('answers 400 to a request target that is no address, and goes on serving', async () => {
        const setup = await setUp();
        const { page } = await launch(setup);
        const { port } = new URL(page.app.url);
        const socket = connectTcp(Number(port), '127.0.0.1');
        const answer = once(socket, 'data');

        socket.write('GET //[ HTTP/1.1\r\nHost: x\r\n\r\n');
        expect(String((await answer)[0])).toContain('HTTP/1.1 400 ');
        socket.destroy();
        expect((await fetch(page.app.url)).status).toBe(200);
    });

    test('forgets a WebSocket that is gone', async () => {
        const setup = await setUp();
        const { page } = await launch(setup);

        const destroy = vi.spyOn(Socket.prototype, 'destroy');

        page.vanish();
        await eventually(() => {
            expect(page.closes).toBe(1);
        });

        const gone = new Set(destroy.mock.contexts);

        destroy.mockClear();
        await setup.bridge.close();

        const again = destroy.mock.contexts.filter((socket) =>
            gone.has(socket)
        );

        destroy.mockRestore();
        expect(gone.size).toBeGreaterThan(0);
        expect(again).toEqual([]);
    });

    test('escapes control characters in what a sender chose before it logs it', async () => {
        const { log, sender } = await setUp();

        sender.send('app\u001b[2J', 'evil\r\nfaked line\u0007\u009b\u202e', {});
        await eventually(() => {
            expect(log).toHaveBeenCalledWith(
                'connection-1: dropped a message from sender-0 to app\\u{1b}[2J on evil\\u{d}\\u{a}faked line\\u{7}\\u{9b}\\u{202e}: an id is longer than 128 characters or not printable ASCII'
            );
        });
    });

    /**
     * Connect one more sender to the platform and the running app.
     * @param bridge - Running bridge.
     * @param sessionId - Session of the app.
     * @param ids - Ids of its virtual senders (default sender-0).
     * @returns The sender.
     */
    async function joinApp(
        bridge: Bridge,
        sessionId: string,
        ids: readonly string[] = ['sender-0']
    ): Promise<CastClient> {
        let from = '';
        const client = await connectCastClient(
            bridge.castPort,
            certificate.cert,
            { sourceId: () => from }
        );

        for (const id of ids) {
            from = id;
            client.send(sessionId, NAMESPACE.CONNECTION, { type: 'CONNECT' });
        }

        return client;
    }

    test('drops the sender that filled the queue of a page that does not read, and nobody else', async () => {
        const setup = await setUp();
        const { bridge, log, sender: flooder } = setup;
        const { page, sessionId } = await launch(setup);

        flooder.send(sessionId, NAMESPACE.CONNECTION, { type: 'CONNECT' });
        await flooder.settled();

        const owner = await joinApp(bridge, sessionId);

        page.jam();
        owner.send(sessionId, APP_NAMESPACE, { candidate: 1 });
        await owner.settled();

        // More than the queue and the link hold together, on any system.
        for (let count = 0; count < 40; count += 1) {
            flooder.send(sessionId, APP_NAMESPACE, {
                text: 'x'.repeat(60_000)
            });
            await flooder.settled();
        }

        await flooder.closed;
        owner.send(sessionId, APP_NAMESPACE, { candidate: 2 });
        await owner.settled();
        expect(owner.socket.destroyed).toBe(false);
        expect(log).toHaveBeenCalledWith(
            'connection-1: dropped, as it has the most waiting for a page that does not keep up'
        );
        await eventually(async () => {
            expect(await status(bridge)).toMatchObject({
                app: { senders: ['connection-2:sender-0'], state: 'running' },
                counts: { floodedPage: 1 }
            });
        });
        page.release();
        await eventually(() => {
            expect(page.heard()).toMatch(/candidate\W+2/u);
        });
        expect(page.heard()).toContain(
            '"reason":"unknown","senders":["connection-2:sender-0"]'
        );
        expect(page.heard().match(/candidate/gu)).toHaveLength(2);
    });

    test('tells the page who is left when what a sender that hung up left behind is thrown away', async () => {
        const setup = await setUp();
        const { bridge, sender } = setup;
        const { page, sessionId } = await launch(setup);

        sender.send(sessionId, NAMESPACE.CONNECTION, { type: 'CONNECT' });
        await sender.settled();

        const guest = await joinApp(bridge, sessionId);

        await guest.settled();
        page.jam();

        for (let count = 0; count < 5; count += 1) {
            guest.send(sessionId, APP_NAMESPACE, { text: 'x'.repeat(60_000) });
        }

        await guest.settled();
        await hangUp(bridge, guest, 1);

        // Together it is too much, and the sender that is there does not pay.
        for (let count = 0; count < 17; count += 1) {
            sender.send(sessionId, APP_NAMESPACE, {
                text: 'y'.repeat(58_000)
            });
        }

        await sender.settled();
        expect(sender.socket.destroyed).toBe(false);
        // Nobody was dropped: the guest had gone by itself.
        expect(await status(bridge)).not.toHaveProperty('counts.floodedPage');
        page.release();
        await eventually(() => {
            expect(page.heard().match(/y{58000}/gu)).toHaveLength(17);
        });
        expect(page.heard().match(/"reason":[^\]]+\]/gu)).toEqual([
            '"reason":"unknown","senders":["connection-1:sender-0"]'
        ]);
        // What its link had taken by then is all that is left of the guest.
        expect(page.heard().match(/x{60000}/gu)?.length).toBeLessThan(5);
    });

    /**
     * Connect nine senders with seven long names each. While they stay, every
     * list of the senders that are left takes 17,000 bytes.
     * @param bridge - Running bridge.
     * @param sessionId - Session of the app.
     * @returns The senders.
     */
    async function joinCrowd(
        bridge: Bridge,
        sessionId: string
    ): Promise<readonly CastClient[]> {
        const crowd: CastClient[] = [];

        for (let count = 0; count < 9; count += 1) {
            const client = await joinApp(
                bridge,
                sessionId,
                Array.from({ length: 7 }, (_value, index) =>
                    `${index}`.padEnd(128, '"')
                )
            );

            await client.settled();
            crowd.push(client);
        }

        return crowd;
    }

    /**
     * Send the app texts from one sender, and wait until they are handled.
     * @param client - The sender.
     * @param sessionId - Session of the app.
     * @param letter - What the texts are made of.
     * @param sizes - Length of each text.
     */
    async function sendTexts(
        client: CastClient,
        sessionId: string,
        letter: string,
        sizes: readonly number[]
    ): Promise<void> {
        for (const size of sizes) {
            client.send(sessionId, APP_NAMESPACE, {
                text: letter.repeat(size)
            });
        }

        await client.settled();
    }

    /**
     * Read how long the texts are that a page heard.
     * @param page - The page.
     * @param letter - What the texts are made of.
     * @returns Their lengths, in order.
     */
    function textsHeard(page: FakePage, letter: string): readonly number[] {
        return (
            page.heard().match(new RegExp(`${letter}{1000,}`, 'gu')) ?? []
        ).map((text) => text.length);
    }

    /**
     * Name one length several times.
     * @param count - How often.
     * @param size - The length.
     * @returns The lengths.
     */
    function times(count: number, size: number): readonly number[] {
        return Array.from({ length: count }, () => size);
    }

    /**
     * Hang up, and wait until the bridge has noticed.
     * @param bridge - Running bridge.
     * @param client - The sender that hangs up.
     * @param left - How many connections are left then.
     */
    async function hangUp(
        bridge: Bridge,
        client: CastClient,
        left: number
    ): Promise<void> {
        client.socket.destroy();
        await eventually(async () => {
            expect(await status(bridge)).toHaveProperty(
                'connections.length',
                left
            );
        });
    }

    test('a sender that hangs up with much still waiting pays for the word that it is gone', async () => {
        const setup = await setUp();
        const { bridge, sender } = setup;
        const { page, sessionId } = await launch(setup);

        sender.send(sessionId, NAMESPACE.CONNECTION, { type: 'CONNECT' });
        await joinCrowd(bridge, sessionId);

        const guest = await joinApp(bridge, sessionId);

        await guest.settled();
        page.block();

        // Both together are 11,000 bytes below 1 MiB, less than the list takes.
        const sizes = [...times(9, 60_000), 15_000];

        await sendTexts(guest, sessionId, 'g', times(8, 60_000));
        await sendTexts(sender, sessionId, 's', sizes);
        await hangUp(bridge, guest, 10);
        await sender.settled();
        expect(sender.socket.destroyed).toBe(false);
        expect(await status(bridge)).not.toHaveProperty('counts.floodedPage');
        page.release();
        await eventually(() => {
            expect(page.heard()).toContain('"type":"sendersLeft"');
        });
        expect(textsHeard(page, 's')).toEqual(sizes);
        expect(textsHeard(page, 'g')).toEqual([]);
    });

    test('the word that a sender is gone is given up before anything of one that is there', async () => {
        const setup = await setUp();
        const { bridge, sender } = setup;
        const { page, sessionId } = await launch(setup);

        sender.send(sessionId, NAMESPACE.CONNECTION, { type: 'CONNECT' });
        await joinCrowd(bridge, sessionId);

        const guest = await joinApp(bridge, sessionId);

        await eventually(() => {
            expect(page.heard()).toContain('"senderId":"connection-11:');
        });
        page.block();
        // Nothing else of this sender waits.
        await hangUp(bridge, guest, 10);

        // Below 1 MiB alone, above it with the word about the other.
        const sizes = [...times(17, 60_000), 20_000];

        await sendTexts(sender, sessionId, 's', sizes);
        expect(sender.socket.destroyed).toBe(false);
        expect(await status(bridge)).not.toHaveProperty('counts.floodedPage');
        page.release();
        await eventually(() => {
            expect(page.heard()).toContain('"type":"sendersLeft"');
        });
        expect(textsHeard(page, 's')).toEqual(sizes);
    });

    test('senders that come and hang up again and again do not close a page that does not read', async () => {
        const setup = await setUp();
        const { bridge, log, sender } = setup;
        const { page, sessionId } = await launch(setup);

        sender.send(sessionId, NAMESPACE.CONNECTION, { type: 'CONNECT' });

        // They stay, so that every list of those that are left is long.
        const crowd = await joinCrowd(bridge, sessionId);

        await sender.settled();
        page.jam();

        for (let count = 0; count < 15; count += 1) {
            sender.send(sessionId, APP_NAMESPACE, { text: 'x'.repeat(58_000) });
        }

        await sender.settled();

        // Together they leave more behind than may wait for the page at all.
        for (let wave = 0; wave < 16; wave += 1) {
            const guests = await Promise.all(
                Array.from({ length: 5 }, async () =>
                    joinApp(bridge, sessionId)
                )
            );

            await Promise.all(guests.map(async (guest) => guest.settled()));

            for (const guest of guests) {
                guest.socket.destroy();
            }

            await eventually(async () => {
                expect(await status(bridge)).toHaveProperty(
                    'connections.length',
                    10
                );
            });
        }

        expect(log).not.toHaveBeenCalledWith(
            'The page does not read what it is sent'
        );
        expect(sender.socket.destroyed).toBe(false);

        for (const client of crowd) {
            client.socket.destroy();
        }

        await eventually(async () => {
            expect(await status(bridge)).toHaveProperty(
                'connections.length',
                1
            );
        });
        sender.send(sessionId, APP_NAMESPACE, { text: 'the end' });
        page.release();
        await eventually(() => {
            expect(page.heard()).toContain('the end');
        });
        expect(page.heard()).toMatch(
            /"type":"sendersLeft"\}[^{]+\{[^}]+the end/u
        );
        expect(page.heard().match(/x{58000}/gu)).toHaveLength(15);
    });

    test('logs one line a second for authentication requests, and ten for connections that come and go', async () => {
        const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
        const { bridge, log, sender } = await setUp();
        const linesWith = (text: string): number =>
            log.mock.calls.filter(([line]) => line.includes(text)).length;
        const comeAndGo = async (): Promise<void> => {
            for (let count = 0; count < 15; count += 1) {
                const guest = await connectCastClient(
                    bridge.castPort,
                    certificate.cert
                );

                sender.sendBytes(
                    'receiver-0',
                    NAMESPACE.DEVICE_AUTH,
                    Uint8Array.of(0x0a, 0)
                );
                await guest.settled();
                guest.socket.destroy();
            }

            await sender.settled();
        };

        await comeAndGo();
        await eventually(async () => {
            expect(await status(bridge)).toMatchObject({
                counts: { authentication: 15, connected: 16, disconnected: 15 }
            });
        });
        expect(linesWith('asked for device authentication')).toBe(1);
        expect(linesWith('connected from')).toBe(10);
        expect(linesWith('disconnected')).toBe(10);
        now.mockReturnValue(2000);
        await comeAndGo();
        await eventually(async () => {
            expect(await status(bridge)).toMatchObject({
                counts: { authentication: 30, connected: 31, disconnected: 30 }
            });
        });
        expect(linesWith('asked for device authentication')).toBe(2);
        expect(linesWith('connected from')).toBe(20);
        expect(linesWith('disconnected')).toBe(20);
        expect(log).toHaveBeenCalledWith(
            expect.stringContaining('(and 14 more like it before)')
        );
    });

    test('counts a flood of dropped messages instead of logging it', async () => {
        vi.spyOn(performance, 'now').mockReturnValue(1000);

        let index = 0;
        const { bridge, log } = await setUp();
        const flooder = await connectCastClient(
            bridge.castPort,
            certificate.cert,
            {
                sourceId: () => {
                    index += 1;

                    return `${index}-${'x'.repeat(200)}`;
                }
            }
        );

        for (let count = 0; count < 3000; count += 1) {
            flooder.send('receiver-0', NAMESPACE.CONNECTION, {
                type: 'CONNECT'
            });
        }

        await eventually(async () => {
            expect(await status(bridge)).toMatchObject({
                counts: { badId: 3000 }
            });
        });

        const lines = log.mock.calls.filter(([line]) =>
            line.includes('dropped a message')
        );

        expect(lines).toHaveLength(1);
        expect(lines[0]?.[0].length).toBeLessThan(400);
    });

    test('says on which address there is no announcement, and runs without it', async () => {
        const { bridge, log } = await setUp({}, []);

        expect(log).toHaveBeenCalledWith('No mDNS on 127.0.0.1: Error: unused');
        expect(await status(bridge)).toMatchObject({ counts: { mdns: 1 } });
    });

    test('cuts a line that is too long', async () => {
        const setup = await setUp();
        const { page } = await launch(setup);

        page.app.log(`Receiver console: ${'x'.repeat(10_000)}`);
        expect(
            Math.max(...setup.log.mock.calls.map(([line]) => line.length))
        ).toBe(500);
    });

    test('no line is longer than the limit, however many characters are written out', async () => {
        const { log, sender } = await setUp();

        sender.send('\u200b'.repeat(48), '\u200b'.repeat(48), {});
        await eventually(() => {
            expect(log).toHaveBeenCalledWith(
                expect.stringContaining('dropped a message')
            );
        });
        expect(
            Math.max(...log.mock.calls.map(([line]) => line.length))
        ).toBeLessThanOrEqual(500);
    });

    test('measures once for requests that come close together, and only for its own names', async () => {
        const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
        const setup = await setUp();
        const { bridge } = setup;
        const { page } = await launch(setup);
        const questions = (): number =>
            page.heard().match(/"type":"media"/gu)?.length ?? 0;

        await Promise.all([status(bridge), status(bridge)]);
        now.mockReturnValue(2000);
        await status(bridge);
        now.mockReturnValue(2001);
        await status(bridge);
        await eventually(() => {
            expect(questions()).toBeGreaterThan(1);
        });
        expect(questions()).toBe(2);

        const { port } = new URL(bridge.statusUrl);
        const askAs = async (host: string): Promise<number> =>
            new Promise((resolve) => {
                request(
                    bridge.statusUrl,
                    { headers: { Host: host } },
                    (response) => {
                        response.resume();
                        resolve(response.statusCode ?? 0);
                    }
                ).end();
            });

        expect(await askAs(`localhost:${port}`)).toBe(200);
        expect(await askAs(`rebound.example:${port}`)).toBe(421);
        expect(await askAs('127.0.0.1:1')).toBe(421);
    });

    test.each([
        ['SHA-256', '1801', 1],
        ['the default of an older sender, SHA-1', '', 0]
    ])(
        'proves itself with development credentials on this connection only, with %s',
        async (_case, algorithm, hash) => {
            const { log, sender } = await setUp();
            const root = readFileSync(chain.rootPath, 'utf8');
            const nonce = randomBytes(16);
            const challenge = Buffer.concat([
                Uint8Array.of(0x12, nonce.byteLength),
                nonce,
                Buffer.from(algorithm, 'hex')
            ]);

            sender.sendBytes(
                'receiver-0',
                NAMESPACE.DEVICE_AUTH,
                Buffer.concat([
                    Uint8Array.of(0x0a, challenge.byteLength),
                    challenge
                ])
            );

            const { bytes, from } = await sender.receive(
                ({ namespace }) => namespace === NAMESPACE.DEVICE_AUTH
            );
            const answer = bytes ?? expect.fail('no bytes');
            const peer =
                sender.socket.getPeerX509Certificate()?.raw ??
                expect.fail('no certificate');
            const elsewhere = new X509Certificate(
                (await createCertificate('test-device')).cert
            ).raw;
            const fields = protobufFields(answer).get(2);

            expect(from).toBe('receiver-0');
            expect(refuseAnswer(answer, nonce, peer, root)).toBeNull();
            expect(refuseAnswer(answer, randomBytes(16), peer, root)).toBe(
                'nonce'
            );
            expect(refuseAnswer(answer, nonce, elsewhere, root)).toBe(
                'signature'
            );
            expect(refuseAnswer(answer, nonce, peer, certificate.cert)).toBe(
                'chain'
            );
            expect(
                Buffer.isBuffer(fields) &&
                    [4, 6].map((field) => protobufFields(fields).get(field))
            ).toEqual([1, hash]);
            expect(log).toHaveBeenCalledWith(
                'connection-1: asked for device authentication. Answered with the development credentials, which no genuine sender trusts.'
            );
        }
    );

    test('answers a challenge without a nonce with a signature of the certificate alone', async () => {
        const { sender } = await setUp();

        sender.sendBytes(
            'receiver-0',
            NAMESPACE.DEVICE_AUTH,
            Uint8Array.of(0x0a, 0)
        );

        const { bytes } = await sender.receive(
            ({ namespace }) => namespace === NAMESPACE.DEVICE_AUTH
        );

        expect(
            refuseAnswer(
                bytes ?? expect.fail('no bytes'),
                new Uint8Array(),
                sender.socket.getPeerX509Certificate()?.raw ??
                    expect.fail('no certificate'),
                readFileSync(chain.rootPath, 'utf8')
            )
        ).toBeNull();
    });

    test('answers a WebSocket ping and shrugs at a message it does not know', async () => {
        const setup = await setUp();
        const { page } = await launch(setup);

        page.write(clientFrame(0x9, 'hello'));
        page.tell({ type: 'nonsense' });
        await eventually(() => {
            expect(page.heard()).toContain('\u008a\u0005hello');
            expect(setup.log).toHaveBeenCalledWith(
                'The page sent something the bridge does not know'
            );
        });
    });

    test('ignores what a page still says after its app was stopped', async () => {
        const setup = await setUp();
        const { page, sessionId } = await launch(setup);

        page.write(
            Buffer.concat([
                clientFrame(0x1, JSON.stringify({ type: 'stop' })),
                clientFrame(
                    0x1,
                    JSON.stringify({
                        namespace: APP_NAMESPACE,
                        senderId: null,
                        text: '{"type":"STATUS"}',
                        type: 'send'
                    })
                )
            ])
        );
        await eventually(() => {
            expect(page.closes).toBe(1);
        });
        expect(sessionId).not.toBe('');
        expect(await status(setup.bridge)).toMatchObject({ receiver: null });
    });

    test('closes the page, the senders and the announcement when it ends', async () => {
        const sent: string[] = [];
        const setup = await setUp(
            {
                openSocket: async (options) =>
                    Promise.resolve({
                        close: async () => Promise.resolve(),
                        port: options.port,
                        send: async (bytes) => {
                            sent.push(Buffer.from(bytes).toString('latin1'));

                            return Promise.resolve();
                        }
                    })
            },
            []
        );
        const { page } = await launch(setup);

        expect(sent[sent.length - 1]).toContain('st=1');
        expect(await status(setup.bridge)).toMatchObject({
            mdns: { malformedDatagrams: 0 }
        });
        await setup.bridge.close();
        expect(page.closes).toBe(1);
        await setup.sender.closed;
        await expect(status(setup.bridge)).rejects.toThrow('fetch failed');
    });

    describe('one browser at a time', () => {
        interface SlowBrowser {
            /** Let it open, or let it go once it was told to close. */
            readonly go: () => void;
            readonly mostOpen: () => number;
            /** Browsers that are open, opening or closing. */
            readonly open: () => number;
            readonly pages: readonly FakePage[];
        }

        /**
         * Start a bridge whose browser opens and closes only when the test
         * says so.
         * @param timing - Timing to change.
         * @returns The bridge and its browser.
         */
        async function setUpSlowly(
            timing: Partial<BridgeDependencies['timing']> = {}
        ): Promise<Setup & { readonly browser: SlowBrowser }> {
            const pages: FakePage[] = [];
            const waiting: (() => void)[] = [];
            let isOver = false;
            let open = 0;
            let most = 0;
            const turn = async (): Promise<void> =>
                new Promise((resolve) => {
                    if (isOver) {
                        resolve();
                    } else {
                        waiting.push(resolve);
                    }
                });
            const openAppPage: OpenAppPage = async (app) => {
                pages.push(new FakePage(app));
                open += 1;
                most = Math.max(most, open);
                await turn();

                return async (): Promise<void> => {
                    await turn();
                    open -= 1;
                };
            };
            const setup = await setUp({
                openAppPage,
                timing: { ...DEFAULT_TIMING, ...timing }
            });

            cleanups.push(async () => {
                isOver = true;

                for (const resolve of waiting.splice(0)) {
                    resolve();
                }

                return Promise.resolve();
            });

            return {
                ...setup,
                browser: {
                    go: (): void => {
                        waiting.shift()?.();
                    },
                    mostOpen: () => most,
                    open: () => open,
                    pages
                }
            };
        }

        /**
         * Ask for the app, or for its end.
         * @param sender - Connected sender.
         * @param type - LAUNCH or STOP.
         * @param requestId - Id of the request.
         */
        function ask(
            sender: CastClient,
            type: 'LAUNCH' | 'STOP',
            requestId: number
        ): void {
            sender.send('receiver-0', NAMESPACE.RECEIVER, {
                requestId,
                type,
                ...(type === 'LAUNCH' ? { appId: APP_ID } : {})
            });
        }

        /**
         * Let every browser open and close until nothing is left to do.
         * @param browser - Slow browser.
         * @param isDone - Tells whether what the test waits for is there.
         */
        async function goUntil(
            browser: SlowBrowser,
            isDone: () => boolean
        ): Promise<void> {
            await eventually(() => {
                if (!isDone()) {
                    browser.go();
                }

                expect(isDone()).toBe(true);
            });
        }

        test('500 times LAUNCH and STOP opens one, and closes it', async () => {
            const { bridge, browser, sender } = await setUpSlowly();

            for (let pair = 0; pair < 500; pair += 1) {
                ask(sender, 'LAUNCH', 2 * pair + 1);
                ask(sender, 'STOP', 2 * pair + 2);
            }

            await sender.settled();
            expect(browser.mostOpen()).toBe(1);
            await goUntil(browser, () => browser.open() === 0);
            await sender.settled();
            expect(browser.pages).toHaveLength(1);
            expect(await status(bridge)).toMatchObject({ app: null });
            expect(
                sender.received.filter(
                    ({ body }) => body['reason'] === 'CANCELLED'
                )
            ).toHaveLength(500);
        });

        test('500 times LAUNCH and STOP and a last LAUNCH leaves the app running', async () => {
            const { bridge, browser, log, sender } = await setUpSlowly();

            for (let pair = 0; pair < 500; pair += 1) {
                ask(sender, 'LAUNCH', 2 * pair + 1);
                ask(sender, 'STOP', 2 * pair + 2);
            }

            ask(sender, 'LAUNCH', 1001);
            await sender.settled();
            expect(browser.pages).toHaveLength(1);
            expect(await status(bridge)).toMatchObject({
                app: { state: 'launching' }
            });
            expect(log).toHaveBeenCalledWith(
                'The receiver opens once the browser before it has closed'
            );
            await goUntil(browser, () => browser.pages.length === 2);

            const page = browser.pages[1] ?? expect.fail('no second page');

            expect(await page.connect()).toBe(101);
            page.tell({ namespaces: [APP_NAMESPACE], type: 'started' });
            await sender.receive(
                ({ body }) =>
                    body['type'] === 'RECEIVER_STATUS' &&
                    body['requestId'] === 1001
            );
            expect(browser.mostOpen()).toBe(1);
            expect(browser.open()).toBe(1);
            expect(browser.pages).toHaveLength(2);
        });

        test('LAUNCH and STOP that meet it opening, open and closing never open two', async () => {
            const { browser, sender } = await setUpSlowly();

            for (let round = 0; round < 60; round += 1) {
                ask(sender, 'LAUNCH', 2 * round);

                if (round % 2 === 0) {
                    await sender.settled();
                }

                for (let step = 0; step < round % 5; step += 1) {
                    browser.go();
                }

                ask(sender, 'STOP', 2 * round + 1);

                if (round % 3 === 0) {
                    await sender.settled();
                }
            }

            await sender.settled();
            await goUntil(browser, () => browser.open() === 0);
            expect(browser.pages.length).toBeGreaterThan(5);
            expect(browser.mostOpen()).toBe(1);
        });

        test('a launch waits for the one before it no longer than any other, and opens nothing after that', async () => {
            const { browser, sender } = await setUpSlowly({ launchMs: 100 });

            ask(sender, 'LAUNCH', 1);
            ask(sender, 'STOP', 2);
            ask(sender, 'LAUNCH', 3);
            expect(
                await sender.receive(
                    ({ body }) =>
                        body['type'] === 'LAUNCH_ERROR' &&
                        body['requestId'] === 3
                )
            ).toMatchObject({ body: { reason: 'SYSTEM_ERROR' } });
            await goUntil(browser, () => browser.open() === 0);
            await sender.settled();
            expect(browser.pages).toHaveLength(1);
        });

        test('nothing opens any more once the stand-in ends', async () => {
            const { bridge, browser, sender } = await setUpSlowly();

            ask(sender, 'LAUNCH', 1);
            ask(sender, 'STOP', 2);
            ask(sender, 'LAUNCH', 3);
            await sender.settled();

            const ended = bridge.close();

            await sender.closed;
            await goUntil(browser, () => browser.open() === 0);
            await ended;
            expect(browser.pages).toHaveLength(1);
        });

        test('the stand-in has ended only once the browser is gone', async () => {
            let isGone = false;
            const setup = await setUp({
                openAppPage: async (app) => {
                    const page = new FakePage(app);

                    await page.connect();
                    page.tell({ namespaces: [APP_NAMESPACE], type: 'started' });

                    return async (): Promise<void> => {
                        await new Promise((resolve) => {
                            setTimeout(resolve, 50);
                        });
                        isGone = true;
                    };
                }
            });

            ask(setup.sender, 'LAUNCH', 1);
            await setup.sender.receive(
                ({ body }) =>
                    body['type'] === 'RECEIVER_STATUS' &&
                    body['requestId'] === 1
            );
            await setup.bridge.close();
            expect(isGone).toBe(true);
        });

        test('a launch that was stopped is not called late afterwards', async () => {
            vi.useFakeTimers({ toFake: ['clearTimeout', 'setTimeout'] });

            const { log, sender } = await setUpSlowly();

            ask(sender, 'LAUNCH', 1);
            ask(sender, 'STOP', 2);
            await sender.settled();
            vi.advanceTimersByTime(20_000);
            expect(log).not.toHaveBeenCalledWith(
                'The receiver did not start in time'
            );
        });

        test('no timer keeps the stand-in alive once it has ended while the app opens', async () => {
            vi.useFakeTimers({
                toFake: [
                    'clearInterval',
                    'clearTimeout',
                    'setInterval',
                    'setTimeout'
                ]
            });

            const { bridge, browser, sender } = await setUpSlowly();

            ask(sender, 'LAUNCH', 1);
            await sender.settled();

            const ended = bridge.close();

            await sender.closed;
            await goUntil(browser, () => browser.open() === 0);
            await ended;
            expect(vi.getTimerCount()).toBe(0);
        });
    });

    test('says which port is taken and leaves nothing running', async () => {
        const servers = watchServers();
        const { bridge } = await setUp();
        const statusPort = new URL(bridge.statusUrl).port;

        expect(servers.listening()).toBe(3);
        await expect(
            setUp({}, ['--no-mdns', `--port=${bridge.castPort}`])
        ).rejects.toThrow(String(bridge.castPort));
        expect(servers.listening()).toBe(3);
        await expect(
            setUp({}, ['--no-mdns', `--status-port=${statusPort}`])
        ).rejects.toThrow(statusPort);
        expect(servers.listening()).toBe(3);
    });

    test('leaves nothing running when the announcement cannot start', async () => {
        const servers = watchServers();
        const sockets = { closed: 0, opened: 0 };
        const identity = {
            id: '0'.repeat(32),
            model: '漢'.repeat(20),
            name: 'x'
        };

        await expect(
            startBridge(
                {
                    ...parseOptions(['--port=0', '--status-port=0'], 'h'),
                    identity
                },
                {
                    appId: APP_ID,
                    certificate,
                    credentials: chain.credentials,
                    distDir,
                    interfaces: [LOOPBACK],
                    log: vi.fn<(text: string) => void>(),
                    openAppPage: async () =>
                        Promise.reject(new Error('unused')),
                    openSocket: async (options) => {
                        sockets.opened += 1;

                        return Promise.resolve({
                            close: async () => {
                                sockets.closed += 1;

                                return Promise.resolve();
                            },
                            port: options.port,
                            send: async () => Promise.resolve()
                        });
                    },
                    timing: DEFAULT_TIMING
                }
            )
        ).rejects.toThrow('Not a DNS label');
        expect(servers.listening()).toBe(0);
        expect(sockets).toEqual({ closed: 1, opened: 1 });
    });
});
