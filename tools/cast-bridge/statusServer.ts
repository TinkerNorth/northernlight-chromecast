import { createServer } from 'node:http';
import { closeServer, listen } from './listen.ts';

const LOOPBACK = '127.0.0.1';
const STATUS_PATH = '/status';

export interface StatusServer {
    readonly close: () => Promise<void>;
    readonly url: string;
}

/**
 * Serve the bridge's status as JSON, to this computer only.
 * @param port - Port, or 0 for a free one.
 * @param readStatus - Reads the status at the moment of a request.
 * @returns The running server.
 */
export async function startStatusServer(
    port: number,
    readStatus: () => Promise<unknown>
): Promise<StatusServer> {
    const hosts = new Set<string>();
    const server = createServer((request, response) => {
        // A web page whose name was made to point here still names itself.
        if (!hosts.has(String(request.headers.host))) {
            response.writeHead(421).end();

            return;
        }

        if (request.url !== STATUS_PATH) {
            response.writeHead(404).end();

            return;
        }

        void (async (): Promise<void> => {
            const status = await readStatus();

            response.writeHead(200, {
                'Cache-Control': 'no-store',
                'Content-Type': 'application/json; charset=utf-8'
            });
            response.end(`${JSON.stringify(status, null, 4)}\n`);
        })();
    });
    const bound = await listen(server, port, LOOPBACK);

    for (const name of [LOOPBACK, 'localhost']) {
        hosts.add(`${name}:${bound}`);
    }

    return {
        close: async (): Promise<void> => {
            server.closeAllConnections();
            await closeServer(server);
        },
        url: `http://${LOOPBACK}:${bound}${STATUS_PATH}`
    };
}
