import { Duplex } from 'node:stream';
import { beforeEach, describe, expect, test } from 'vitest';
import { createPageQueue, type PageQueue } from '../pageQueue.ts';
import { eventually } from './eventually.helpers.ts';

/** What the stream holds before it says that it is full, as a socket does. */
const STREAM_BYTES = 65_536;

interface StuckStream {
    /** Everything it was given, in order. */
    readonly heard: () => string;
    /** Take what it was given, and everything from now on. */
    readonly release: () => void;
    readonly stream: Duplex;
}

/**
 * Make a stream whose write never calls back, so that it takes nothing: how
 * much a system takes for a reader that has stopped is different on each.
 * @returns The stream.
 */
function createStuckStream(): StuckStream {
    const written: string[] = [];
    let finish: (() => void) | null = null;
    let isStuck = true;
    const stream = new Duplex({
        highWaterMark: STREAM_BYTES,
        read: (): void => undefined,
        write: (chunk: Buffer, _encoding, done): void => {
            written.push(chunk.toString('latin1'));

            if (isStuck) {
                finish = done;
            } else {
                done();
            }
        }
    });

    return {
        heard: () => written.join(''),
        release: (): void => {
            isStuck = false;
            finish?.();
        },
        stream
    };
}

/**
 * Build a frame of some size.
 * @param size - Bytes.
 * @param mark - Text it begins with.
 * @returns The frame.
 */
function frame(size: number, mark = ''): Uint8Array {
    return Buffer.from(mark.padEnd(size, '.'));
}

let page: StuckStream;
let queue: PageQueue;

/**
 * Read which of the marked frames the page has.
 * @returns Their marks, in order.
 */
function marks(): readonly string[] {
    return page.heard().match(/<[\w ]+>/gu) ?? [];
}

beforeEach(() => {
    page = createStuckStream();
    queue = createPageQueue(page.stream);
    // From here on every byte waits in the queue, and is counted there.
    queue.add(frame(STREAM_BYTES), null);
});

describe('the queue of a page that does not read', () => {
    test('throws away what the connection with the most waiting sent once 1 MiB waits, and keeps the rest', async () => {
        expect(queue.add(frame(10, '<first>'), 'honest')).toEqual([]);
        expect(queue.add(frame(1_000_000, '<flood>'), 'flooder')).toEqual([]);
        expect(queue.add(frame(48_566, '<second>'), 'honest')).toEqual([]);
        expect(queue.bytes()).toBe(STREAM_BYTES + 1_048_576);

        // This one crosses the limit, but is not the one that filled it.
        expect(queue.add(frame(9, '<third>'), 'honest')).toEqual(['flooder']);
        expect(queue.bytes()).toBe(STREAM_BYTES + 10 + 48_566 + 9);

        page.release();
        await eventually(() => {
            expect(marks()).toEqual(['<first>', '<second>', '<third>']);
        });
        expect(queue.bytes()).toBe(0);
    });

    test('throws away what a connection that is gone left behind first', () => {
        queue.add(frame(300_000), 'gone');
        queue.add(frame(700_000), 'there');
        queue.markGone('gone');
        queue.markGone('never seen');
        expect(queue.add(frame(100_000), 'there')).toEqual(['gone']);
        expect(queue.add(frame(248_576), 'there')).toEqual([]);
        expect(queue.add(frame(1), 'other')).toEqual(['there']);
    });

    test('throws away as much of what is left behind as it takes, the most first', () => {
        queue.add(frame(10_000), 'gone 1');
        queue.add(frame(20_000), 'gone 2');
        queue.add(frame(30_000), 'gone 3');
        queue.add(frame(900_000), 'there');

        for (const id of ['gone 1', 'gone 2', 'gone 3']) {
            queue.markGone(id);
        }

        expect(queue.add(frame(120_000), 'there')).toEqual([
            'gone 3',
            'gone 2'
        ]);
    });

    test('still takes what the page must hear when senders have filled their share', async () => {
        for (let index = 0; index < 8; index += 1) {
            queue.add(frame(131_072), `c${index}`);
        }

        expect(queue.add(frame(20_000, '<must hear>'), null)).toEqual([]);
        page.release();
        await eventually(() => {
            expect(marks()).toEqual(['<must hear>']);
        });
    });

    test('holds one list of the senders that are left, the last one, behind what waits', async () => {
        queue.add(frame(10, '<before>'), 'sender');

        for (let index = 0; index < 10_000; index += 1) {
            queue.addSenderList(frame(1000, `<list${index}>`));
            expect(queue.bytes()).toBe(STREAM_BYTES + 10 + 1000);
        }

        page.release();
        await eventually(() => {
            expect(marks()).toEqual(['<before>', '<list9999>']);
        });
    });

    test('a sender of small messages outlives six that flood and come back', async () => {
        const flooders = Array.from({ length: 6 }, (_value, index) => index);
        let drops = 0;
        let sent = 0;

        while (drops < 50) {
            for (const [index, name] of flooders.entries()) {
                const removed = [
                    ...queue.add(frame(52_500), `flooder ${name}`),
                    ...queue.add(frame(300, '<small>'), 'small')
                ];

                sent += 1;

                for (const id of removed) {
                    expect(id).toMatch(/^flooder/u);
                    drops += 1;
                    // Whoever was dropped comes back as another connection.
                    flooders[flooders.indexOf(Number(id.split(' ')[1]))] =
                        1000 * drops + index;
                }
            }
        }

        page.release();
        await eventually(() => {
            expect(marks()).toHaveLength(sent);
        });
    });

    test('writes everything at once for a page that is about to go', () => {
        queue.add(frame(100_000, '<waits>'), 'sender');
        expect(page.stream.writableLength).toBe(STREAM_BYTES);
        queue.flush();
        expect(page.stream.writableLength).toBe(STREAM_BYTES + 100_000);
        expect(queue.bytes()).toBe(STREAM_BYTES + 100_000);
    });
});
