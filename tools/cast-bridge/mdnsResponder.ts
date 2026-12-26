import { BlockList } from 'node:net';
import {
    answerQuery,
    buildAdvertisement,
    buildAnnouncement,
    type Advertisement,
    type DeviceIdentity
} from './advertisement.ts';
import { encodeDnsResponse, isDnsResponse, parseDnsQuery } from './dns.ts';
import { ANY_ADDRESS } from './network.ts';
import type { NetworkAddress } from './options.ts';
import type {
    Endpoint,
    MulticastSocket,
    OpenMulticastSocket
} from './multicastSocket.ts';

const GROUP = '224.0.0.251';
const MDNS_PORT = 5353;
const MDNS: Endpoint = { address: GROUP, port: MDNS_PORT };

export interface MdnsResponderOptions {
    readonly interfaces: readonly NetworkAddress[];
    readonly castPort: number;
    readonly identity: DeviceIdentity;
    readonly log: (text: string) => void;
    readonly openSocket: OpenMulticastSocket;
    /** Pause between the two announcements RFC 6762 asks for. */
    readonly repeatMs: number;
}

export interface MdnsResponder {
    readonly close: () => Promise<void>;
    /** How many datagrams were dropped because they are no mDNS packet. */
    readonly malformed: () => number;
    /** Announce the device again with the running app's status text. */
    readonly update: (statusText: string | null) => void;
}

/**
 * Say whose datagrams are read on an interface: the socket hears the whole
 * computer, whatever interface it joined the group on.
 * @param place - Address of the interface.
 * @returns Loopback for loopback, the interface's own network otherwise.
 */
function networkOf(place: NetworkAddress): BlockList {
    const network = new BlockList();

    if (place.internal) {
        network.addSubnet('127.0.0.0', 8);
    } else {
        network.addSubnet(place.address, place.prefix);
    }

    return network;
}

/**
 * Work out what to say to a datagram.
 * @param advertisement - Records of the device on that interface.
 * @param bytes - The datagram.
 * @param from - Who sent it.
 * @returns The packet and where it goes, null for nothing, or 'malformed'.
 */
function replyTo(
    advertisement: Advertisement,
    bytes: Uint8Array,
    from: Endpoint
): { readonly bytes: Uint8Array; readonly to: Endpoint } | 'malformed' | null {
    const query = parseDnsQuery(bytes);

    if (query === null) {
        return isDnsResponse(bytes) ? null : 'malformed';
    }

    const legacy = from.port !== MDNS_PORT;
    const response = answerQuery(advertisement, query, legacy);
    const isDirect =
        legacy || query.questions.every((question) => question.unicast);

    return response === null
        ? null
        : { bytes: encodeDnsResponse(response), to: isDirect ? from : MDNS };
}

/**
 * Advertise the device as _googlecast._tcp.local on each address, with that
 * address in the records, and answer queries. Names are not probed for
 * conflicts: the device id is part of them.
 * @param options - Identity, addresses and socket factory.
 * @returns The running responder.
 */
export async function startMdnsResponder(
    options: MdnsResponderOptions
): Promise<MdnsResponder> {
    const { castPort, identity, log, openSocket } = options;
    const sockets: {
        readonly address: string;
        readonly socket: MulticastSocket;
    }[] = [];
    let malformed = 0;
    let statusText: string | null = null;

    const countMalformed = (address: string): void => {
        malformed += 1;

        if (malformed === 1) {
            log(
                `mDNS on ${address}: dropped a malformed datagram; more are only counted, on the status page`
            );
        }
    };

    const describe = (address: string): Advertisement =>
        buildAdvertisement(identity, statusText, address, castPort);
    const announce = async (leaving: boolean): Promise<void> => {
        await Promise.all(
            sockets.map(async ({ address, socket }) =>
                socket.send(
                    encodeDnsResponse(
                        buildAnnouncement(describe(address), leaving)
                    ),
                    MDNS
                )
            )
        );
    };
    const open = async (place: NetworkAddress): Promise<void> => {
        const { address } = place;
        const network = networkOf(place);
        const socket = await openSocket({
            bindAddress: ANY_ADDRESS,
            group: GROUP,
            interfaceAddress: address,
            onError: (text) => {
                log(`mDNS on ${address}: ${text}`);
            },
            onMessage: (bytes, from) => {
                if (!network.check(from.address)) {
                    return;
                }

                const reply = replyTo(describe(address), bytes, from);

                if (reply === 'malformed') {
                    countMalformed(address);
                } else if (reply !== null) {
                    void socket.send(reply.bytes, reply.to);
                }
            },
            port: MDNS_PORT
        });

        sockets.push({ address, socket });
    };

    for (const place of options.interfaces) {
        try {
            await open(place);
        } catch (error) {
            log(`No mDNS on ${place.address}: ${String(error)}`);
        }
    }

    const closeSockets = async (): Promise<void> => {
        await Promise.all(sockets.map(async ({ socket }) => socket.close()));
    };

    try {
        await announce(false);
    } catch (error) {
        await closeSockets();
        throw error;
    }

    const repeat = setTimeout(() => {
        void announce(false);
    }, options.repeatMs);

    return {
        close: async (): Promise<void> => {
            clearTimeout(repeat);
            await announce(true);
            await closeSockets();
        },
        malformed: () => malformed,
        update: (text): void => {
            if (text !== statusText) {
                statusText = text;
                void announce(false);
            }
        }
    };
}
