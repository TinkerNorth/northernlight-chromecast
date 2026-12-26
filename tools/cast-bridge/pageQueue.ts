import type { Duplex } from 'node:stream';
import {
    MAX_PAGE_WAITING_BYTES,
    MAX_PAGE_WAITING_BYTES_IN_ALL
} from './limits.ts';

/** The connection a message came from, or null for what the page must hear. */
export type Payer = string | null;

interface Waiting {
    readonly frame: Uint8Array;
    readonly isSenderList: boolean;
    readonly payer: Payer;
}

/** What waits of one connection. */
interface Share {
    readonly bytes: number;
    readonly isGone: boolean;
}

const NO_SHARE: Share = { bytes: 0, isGone: false };

/** What waits for a page, in order, and which connection each of it is from. */
export interface PageQueue {
    /**
     * Add a frame, and write what the page takes. When senders have too much
     * waiting then, everything of the connections with the most of it is
     * thrown away: those that are gone first.
     */
    readonly add: (frame: Uint8Array, payer: Payer) => readonly string[];
    /** Add the list of senders that are left, in place of an older one. */
    readonly addSenderList: (frame: Uint8Array) => void;
    /** Bytes that wait, those in the socket included. */
    readonly bytes: () => number;
    /** Write everything at once, for a page that is about to go. */
    readonly flush: () => void;
    /** Remember that a connection is gone. */
    readonly markGone: (connectionId: string) => void;
}

/**
 * Queue what a page is sent. A socket forgets whose bytes it holds, so it is
 * given a frame only while it takes them.
 * @param socket - The page's link.
 * @returns The queue.
 */
export function createPageQueue(socket: Duplex): PageQueue {
    const shares = new Map<string, Share>();
    let waiting: Waiting[] = [];
    let bytes = 0;
    let paidBytes = 0;

    const account = ({ frame, payer }: Waiting, sign: -1 | 1): void => {
        const change = sign * frame.byteLength;

        bytes += change;

        if (payer !== null) {
            paidBytes += change;

            const before = shares.get(payer) ?? NO_SHARE;
            const left = before.bytes + change;

            if (left === 0) {
                shares.delete(payer);
            } else {
                shares.set(payer, { ...before, bytes: left });
            }
        }
    };
    const writeWhile = (mayWrite: () => boolean): void => {
        let written = 0;

        for (const entry of waiting) {
            if (!mayWrite()) {
                break;
            }

            socket.write(entry.frame);
            account(entry, -1);
            written += 1;
        }

        waiting.splice(0, written);
    };
    const write = (): void => {
        writeWhile(() => !socket.writableNeedDrain);
    };
    const remove = (isRemoved: (entry: Waiting) => boolean): void => {
        waiting = waiting.filter((entry) => {
            if (isRemoved(entry)) {
                account(entry, -1);

                return false;
            }

            return true;
        });
    };
    const push = (entry: Waiting): void => {
        waiting.push(entry);
        account(entry, 1);
        write();
    };
    const findHeaviest = (): string | undefined => {
        // One that is gone outweighs every one that is there.
        let bestId: string | undefined;
        let bestWeight = -1;

        for (const [id, { bytes: own, isGone }] of shares) {
            const weight = isGone ? MAX_PAGE_WAITING_BYTES_IN_ALL + own : own;

            if (weight > bestWeight) {
                bestWeight = weight;
                bestId = id;
            }
        }

        return bestId;
    };

    socket.on('drain', write);

    return {
        add: (frame, payer): readonly string[] => {
            const removed: string[] = [];

            push({ frame, isSenderList: false, payer });

            let excess = paidBytes - MAX_PAGE_WAITING_BYTES;

            while (excess > 0) {
                const heaviest = String(findHeaviest());

                remove((entry) => entry.payer === heaviest);
                removed.push(heaviest);
                excess = paidBytes - MAX_PAGE_WAITING_BYTES;
            }

            return removed;
        },
        addSenderList: (frame): void => {
            remove((entry) => entry.isSenderList);
            push({ frame, isSenderList: true, payer: null });
        },
        bytes: () => bytes + socket.writableLength,
        flush: (): void => {
            writeWhile(() => true);
        },
        markGone: (connectionId): void => {
            const share = shares.get(connectionId);

            if (share !== undefined) {
                shares.set(connectionId, { ...share, isGone: true });
            }
        }
    };
}
