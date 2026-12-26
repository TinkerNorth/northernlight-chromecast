import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { request } from 'node:http';
import { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { AppPage } from '../appHost.ts';
import { clientFrame } from './webSocket.helpers.ts';

/** Node names every socket a server of this process takes here. */
const SERVER_SOCKETS = 'net.server.socket';

/** A receiver page without a browser: the test speaks for it. */
export class FakePage {
    public readonly app: AppPage;
    public closes = 0;
    private bridgeEnd: Socket | null = null;
    private received = Buffer.alloc(0);
    private socket: Duplex | null = null;

    public constructor(app: AppPage) {
        this.app = app;
    }

    /**
     * Connect as the link script does.
     * @param origin - Origin header (default: the page's own).
     * @param withKey - Whether to send a handshake key.
     * @returns HTTP status of the handshake.
     */
    public async connect(
        origin = new URL(this.app.url).origin,
        withKey = true
    ): Promise<number> {
        const url = this.app.linkUrl.replace(/^ws:/u, 'http:');
        const taken: Socket[] = [];
        const remember = (event: unknown): void => {
            const socket: unknown = Reflect.get(Object(event), 'socket');

            if (socket instanceof Socket) {
                taken.push(socket);
            }
        };

        subscribe(SERVER_SOCKETS, remember);

        const handshake = request(url, {
            headers: {
                Connection: 'Upgrade',
                Origin: origin,
                Upgrade: 'websocket',
                ...(withKey ? { 'Sec-WebSocket-Key': 'a2V5' } : {})
            }
        });

        const status = await new Promise<number>((resolve) => {
            handshake.on('upgrade', (response, socket) => {
                this.socket = socket;
                this.bridgeEnd =
                    taken.find(
                        ({ remotePort }) =>
                            socket instanceof Socket &&
                            remotePort === socket.localPort
                    ) ?? null;
                socket.on('data', (chunk: Buffer) => {
                    this.received = Buffer.concat([this.received, chunk]);
                });
                socket.on('error', () => socket.destroy());
                resolve(response.statusCode ?? 0);
            });
            handshake.on('response', (response) => {
                response.resume();
                resolve(response.statusCode ?? 0);
            });
            handshake.end();
        });

        unsubscribe(SERVER_SOCKETS, remember);

        return status;
    }

    /**
     * Send one message to the bridge.
     * @param message - JSON message.
     */
    public tell(message: unknown): void {
        this.write(clientFrame(0x1, JSON.stringify(message)));
    }

    /**
     * Send raw bytes to the bridge.
     * @param bytes - WebSocket bytes.
     */
    public write(bytes: Uint8Array): void {
        this.socket?.write(bytes);
    }

    /**
     * Take nothing more, as a page that hangs does once every buffer between it
     * and the bridge is full. How much those hold is different on each system,
     * so the bridge's own end of the link keeps back what is written to it.
     */
    public jam(): void {
        if (this.bridgeEnd === null) {
            throw new Error('This page has no link to the bridge');
        }

        this.bridgeEnd.cork();
    }

    /**
     * Take nothing more, and leave no room in the link either: all that the page
     * is sent from here on waits in the bridge's queue.
     */
    public block(): void {
        this.jam();
        this.bridgeEnd?.write(' '.repeat(65_536));
    }

    /** Take what was kept back, and read on. */
    public release(): void {
        this.bridgeEnd?.uncork();
    }

    /** Drop the connection without a word. */
    public vanish(): void {
        this.socket?.destroy();
    }

    /** Reset the connection, as a crashed browser does. */
    public reset(): void {
        if (this.socket instanceof Socket) {
            this.socket.resetAndDestroy();
        }
    }

    /**
     * Everything the bridge sent so far.
     * @returns Raw text, frame headers included.
     */
    public heard(): string {
        return this.received.toString('latin1');
    }
}
