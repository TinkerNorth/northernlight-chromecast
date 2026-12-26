import { once } from 'node:events';
import type { Server } from 'node:net';

/**
 * Start a server and wait until it listens.
 * @param server - Any TCP server.
 * @param port - Port, or 0 for a free one.
 * @param address - Address to listen on.
 * @returns The port it listens on.
 */
export async function listen(
    server: Server,
    port: number,
    address: string
): Promise<number> {
    server.listen(port, address);
    await once(server, 'listening');

    return Number(Reflect.get(Object(server.address()), 'port'));
}

/**
 * Stop a server and wait until its last connection is gone.
 * @param server - A listening server whose connections are being closed.
 */
export async function closeServer(server: Server): Promise<void> {
    const closed = once(server, 'close');

    server.close();
    await closed;
}
