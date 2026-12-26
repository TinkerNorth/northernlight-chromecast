import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { networkInterfaces } from 'node:os';
import type { NetworkAddress } from './options.ts';

/** An address no host has (RFC 5737): only the route to it matters. */
export const SOMEWHERE_ELSE = '192.0.2.1';
/** Lets the route choose the address. */
export const ANY_ADDRESS = '0.0.0.0';

/**
 * List the IPv4 addresses of this computer.
 * @param interfaces - The system's network interfaces.
 * @returns Addresses, in the system's order.
 */
export function listAddresses(
    interfaces = networkInterfaces()
): readonly NetworkAddress[] {
    return Object.entries(interfaces).flatMap(([name, entries]) =>
        (entries ?? [])
            .filter((entry) => entry.family === 'IPv4')
            .map(({ address, cidr, internal }) => ({
                address,
                internal,
                name,
                prefix: Number(cidr?.split('/')[1] ?? 32)
            }))
    );
}

/**
 * Find the address of the interface with the default route. Connecting a UDP
 * socket picks the route and sends nothing.
 * @param target - Address to look up the route to.
 * @param from - Address the socket is bound to meanwhile.
 * @returns The address, or null when there is no route.
 */
export async function findPrimaryAddress(
    target: string,
    from: string
): Promise<string | null> {
    const socket = createSocket('udp4');

    try {
        socket.bind(0, from);
        await once(socket, 'listening');
        socket.connect(9, target);
        await once(socket, 'connect');

        return socket.address().address;
    } catch {
        return null;
    } finally {
        socket.close();
    }
}
