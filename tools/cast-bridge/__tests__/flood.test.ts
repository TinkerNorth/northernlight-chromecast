import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AppPage } from '../appHost.ts';
import { startPageServer, type PageServer } from '../pageServer.ts';
import { eventually } from './eventually.helpers.ts';
import { FakePage } from './fakePage.helpers.ts';

const SESSION = 'session-1';

let distDir = '';
let page: FakePage;
let server: PageServer;
const log = vi.fn<(text: string) => void>();
const gone = vi.fn<(sessionId: string) => void>();

beforeEach(async () => {
    distDir = mkdtempSync(join(tmpdir(), 'cast-bridge-test-'));
    server = await startPageServer({
        count: () => undefined,
        distDir,
        log,
        onGone: gone,
        onMessage: () => undefined
    });

    const app: AppPage = {
        linkUrl: server.allow(SESSION),
        log: () => undefined,
        onClosed: () => undefined,
        url: server.pageUrl
    };

    page = new FakePage(app);
    expect(await page.connect()).toBe(101);
    page.jam();
});

afterEach(async () => {
    vi.restoreAllMocks();
    gone.mockReset();
    log.mockReset();
    await server.close();
    rmSync(distDir, { force: true, recursive: true });
});

/**
 * Send the page something from a connection, or that it must hear.
 * @param payer - Connection, or null.
 * @param size - Bytes of text in it (default 60,000).
 * @param mark - Text that tells it apart.
 * @returns Connections whose messages were thrown away for it.
 */
function send(
    payer: string | null,
    size = 60_000,
    mark = ''
): readonly string[] {
    return server.send(
        SESSION,
        { mark, text: 'x'.repeat(size), type: 'message' },
        payer
    );
}

/**
 * Read what the page heard, once a message with some mark has arrived.
 * @param mark - The mark.
 * @returns Every mark so far, in order.
 */
async function marksUntil(mark: string): Promise<readonly string[]> {
    return eventually(() => {
        const marks = page.heard().match(/(?<="mark":")[^"]+/gu) ?? [];

        expect(marks).toContain(mark);

        return marks;
    });
}

describe('the link to a page that does not read', () => {
    test('throws away what the connection with the most waiting sent, and the page hears the rest', async () => {
        send('honest', 10, 'first');

        // More than the queue and the link hold together, on any system.
        const removed = Array.from({ length: 30 }, () => send('flooder'));

        expect(new Set(removed.flat())).toEqual(new Set(['flooder']));
        expect(send('honest', 10, 'second')).toEqual([]);
        page.release();
        expect(await marksUntil('second')).toEqual(['first', 'second']);
        expect(gone).not.toHaveBeenCalled();
    });

    test('stays when all waits for it that senders can cause', async () => {
        // The socket takes one more for as long as less than 64 KiB wait in it.
        send('sender', 65_000);
        send('sender', 131_100);

        const removed = Array.from({ length: 16 }, (_value, index) =>
            send(`sender-${index}`, 65_400)
        );

        server.sendSenderList(SESSION, { senders: ['y'.repeat(28 * 1024)] });
        send(null, 10, 'the end');
        expect(removed.flat()).toEqual([]);
        expect(log).not.toHaveBeenCalled();
        page.release();
        await marksUntil('the end');
        expect(gone).not.toHaveBeenCalled();
    });

    test('is closed once 2 MiB wait that the page must hear, and says so once', async () => {
        for (let count = 0; count < 34; count += 1) {
            send(null);
        }

        expect(log).not.toHaveBeenCalled();
        send(null);

        const said = [['The page does not read what it is sent']];

        expect(log.mock.calls).toEqual(said);
        send(null);
        expect(log.mock.calls).toEqual(said);
        await eventually(() => {
            expect(gone).toHaveBeenCalledWith(SESSION);
        });
    });

    test('is asked nothing while something waits for it, and again once nothing does', async () => {
        send('sender', 10, 'waits');
        server.ask(SESSION, { mark: 'too early' });
        send('sender', 10, 'after');
        page.release();
        expect(await marksUntil('after')).toEqual(['waits', 'after']);
        await eventually(() => {
            server.ask(SESSION, { mark: 'question' });
            expect(page.heard()).toContain('question');
        });
    });

    test('hears what waits before it is told to go', async () => {
        send('filler', 100_000);
        send('sender', 10, 'last');
        server.forget(SESSION);
        await marksUntil('last');
    });

    test('nothing is thrown away for a page that is not there', () => {
        expect(server.send('other', {}, 'c1')).toEqual([]);
        server.ask('other', {});
        server.markGone('other', 'c1');
        server.sendSenderList('other', {});
    });
});
