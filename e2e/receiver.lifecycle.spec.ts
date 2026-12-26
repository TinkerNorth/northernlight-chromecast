import { expect, test } from '@playwright/test';
import { DISH_NAMESPACE } from '../src/domain/protocol';
import { SENDER_GRACE_MS } from '../src/domain/senderPresence';
import { attachPageGuards, CAF_SDK_URL } from './support/server';
import type { ExpectedCapabilities } from './receiver.helpers';
import {
    CAF_MAX_MESSAGE_BYTES,
    activeServer,
    assertAllSectionsOk,
    openReceiver,
    sentMessages,
    useReceiverServer
} from './receiver.helpers';

useReceiverServer();

test('starts CAF on the Dish Cast namespace before start, registers listeners first and shows the glyph without a line', async ({
    page
}) => {
    const guards = await openReceiver(page);
    const csp = await page
        .locator('meta[http-equiv="Content-Security-Policy"]')
        .getAttribute('content');

    expect(csp).not.toBeNull();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self' https://www.gstatic.com");

    expect(await page.evaluate(() => window.__testCast?.started())).toEqual({
        customNamespaces: { [DISH_NAMESPACE]: 'json' },
        disableIdleTimeout: true,
        skipPlayersLoad: true
    });
    expect(
        await page.evaluate(() => window.__testCast?.listenerAddedAfterStart())
    ).toBe(false);
    expect(
        await page.evaluate(() => window.__testCast?.listenerCounts())
    ).toEqual({
        custom: 1,
        system: 4
    });

    await page.evaluate(() => {
        window.__testCast?.emit('ready', {});
    });

    await expect(page.locator('#screen svg.glyph')).toBeVisible();
    await expect(page.locator('#status')).toBeEmpty();
    expect(
        guards.requestedUrls.filter((url) =>
            /\/assets\/(?:runProbe|streamEngine)-[^/]+\.js$/u.test(url)
        )
    ).toEqual([]);
    guards.assertClean();
});

test('answers PING and overlapping PROBE requests from two senders within CAF payload limits', async ({
    page
}) => {
    const guards = await openReceiver(page);

    await page.evaluate((namespace) => {
        window.__testCast?.setSenders(['sender-1', 'sender-2']);
        window.__testCast?.emit('ready', {});
        window.__testCast?.deliver(namespace, 'sender-1', {
            requestId: 'ping-1',
            type: 'PING'
        });
        window.__testCast?.deliver(namespace, 'sender-1', {
            requestId: 'probe-1',
            type: 'PROBE'
        });
        window.__testCast?.deliver(namespace, 'sender-2', {
            requestId: 'probe-2',
            type: 'PROBE'
        });
    }, DISH_NAMESPACE);

    await expect
        .poll(async () => (await sentMessages(page)).length, {
            timeout: 25_000
        })
        .toBe(3);

    const messages = await sentMessages(page);
    const [status] = messages;
    const firstCapabilities = messages.find(
        (entry) =>
            entry.senderId === 'sender-1' &&
            entry.message['type'] === 'CAPABILITIES'
    );
    const secondCapabilities = messages.find(
        (entry) =>
            entry.senderId === 'sender-2' &&
            entry.message['type'] === 'CAPABILITIES'
    );

    expect(status).toMatchObject({
        message: { phase: 'ready', requestId: 'ping-1', type: 'STATUS' },
        namespace: DISH_NAMESPACE,
        senderId: 'sender-1'
    });
    expect(firstCapabilities).toBeDefined();
    expect(secondCapabilities).toBeDefined();
    expect(firstCapabilities?.message['report']).toEqual(
        secondCapabilities?.message['report']
    );

    const expectedCapabilities: readonly ExpectedCapabilities[] = [
        {
            capabilities: firstCapabilities,
            requestId: 'probe-1',
            senderId: 'sender-1'
        },
        {
            capabilities: secondCapabilities,
            requestId: 'probe-2',
            senderId: 'sender-2'
        }
    ];

    for (const { capabilities, requestId, senderId } of expectedCapabilities) {
        expect(capabilities).toMatchObject({
            message: {
                report: {
                    schema: 1,
                    sections: {
                        identity: { ok: true, value: { secureContext: true } },
                        webCodecs: { ok: true, value: { available: true } }
                    }
                },
                requestId,
                type: 'CAPABILITIES'
            },
            namespace: DISH_NAMESPACE,
            senderId
        });

        if (capabilities !== undefined) {
            const payloadBytes = Buffer.byteLength(
                JSON.stringify(capabilities.message),
                'utf8'
            );

            expect(payloadBytes).toBeLessThan(CAF_MAX_MESSAGE_BYTES);
            assertAllSectionsOk(capabilities.message['report']);
        }
    }

    await expect(page.locator('#screen svg.glyph')).toBeVisible();
    await expect(page.locator('#status')).toBeEmpty();
    expect(
        await page.evaluate(() => window.__testCast?.applicationStates())
    ).toEqual(['']);

    await page.evaluate((namespace) => {
        window.__testCast?.deliver(namespace, 'sender-1', {
            requestId: 'probe-cached',
            type: 'PROBE'
        });
    }, DISH_NAMESPACE);

    await expect
        .poll(async () => (await sentMessages(page)).length, {
            timeout: 1_000
        })
        .toBe(4);

    const cachedCapabilities = (await sentMessages(page))[3];

    expect(cachedCapabilities).toMatchObject({
        message: {
            report: firstCapabilities?.message['report'],
            requestId: 'probe-cached',
            type: 'CAPABILITIES'
        },
        namespace: DISH_NAMESPACE,
        senderId: 'sender-1'
    });
    await expect(page.locator('#status')).toBeEmpty();
    expect(
        guards.requestedUrls.some((url) =>
            /\/assets\/runProbe-[^/]+\.js$/u.test(url)
        )
    ).toBe(true);
    expect(
        guards.requestedUrls.filter((url) =>
            /\/assets\/streamEngine-[^/]+\.js$/u.test(url)
        )
    ).toEqual([]);
    guards.assertClean();
});

test('refuses an unknown message, stops on STOP and unregisters all listeners', async ({
    page
}) => {
    const guards = await openReceiver(page);

    await page.evaluate((namespace) => {
        window.__testCast?.deliver(namespace, 'sender-1', { type: 'PLAY' });
        window.__testCast?.deliver(namespace, 'sender-1', { type: 'STOP' });
    }, DISH_NAMESPACE);

    expect((await sentMessages(page)).map((sent) => sent.message)).toEqual([
        {
            code: 'invalid-command',
            message: 'unknown message type',
            requestId: null,
            type: 'ERROR'
        }
    ]);
    expect(await page.evaluate(() => window.__testCast?.stops())).toBe(1);
    expect(
        await page.evaluate(() => window.__testCast?.listenerCounts())
    ).toEqual({
        custom: 0,
        system: 0
    });
    guards.assertClean();
});

test('closes immediately when the last sender leaves on purpose even if still in getSenders', async ({
    page
}) => {
    const guards = await openReceiver(page);

    await page.evaluate(() => {
        window.__testCast?.setSenders(['sender-1']);
        window.__testCast?.emit('ready', {});
        window.__testCast?.emit('senderdisconnected', {
            reason: 'requested_by_sender',
            senderId: 'sender-1'
        });
    });

    expect(await page.evaluate(() => window.__testCast?.stops())).toBe(1);
    expect(
        await page.evaluate(() => window.__testCast?.listenerCounts())
    ).toEqual({
        custom: 0,
        system: 0
    });
    guards.assertClean();
});

test('waits the grace period on unexpected disconnect, cancels on reconnect and closes on expiry', async ({
    page
}) => {
    const initialTime = 1_700_000_000_000;

    await page.clock.install({ time: initialTime });

    const guards = await openReceiver(page);

    await page.clock.pauseAt(initialTime + 3_600_000);
    await page.evaluate(() => {
        window.__testCast?.setSenders(['sender-1']);
        window.__testCast?.emit('ready', {});
        window.__testCast?.setSenders([]);
        window.__testCast?.emit('senderdisconnected', {
            reason: 'unknown',
            senderId: 'sender-1'
        });
    });

    await page.clock.runFor(SENDER_GRACE_MS - 1);
    expect(await page.evaluate(() => window.__testCast?.stops())).toBe(0);

    await page.evaluate(() => {
        window.__testCast?.setSenders(['sender-2']);
        window.__testCast?.emit('senderconnected', { senderId: 'sender-2' });
    });

    await page.clock.runFor(SENDER_GRACE_MS * 2);
    expect(await page.evaluate(() => window.__testCast?.stops())).toBe(0);

    await page.evaluate(() => {
        window.__testCast?.setSenders([]);
        window.__testCast?.emit('senderdisconnected', {
            reason: 'unknown',
            senderId: 'sender-2'
        });
    });

    await page.clock.runFor(SENDER_GRACE_MS - 1);
    expect(await page.evaluate(() => window.__testCast?.stops())).toBe(0);

    await page.clock.runFor(1);
    expect(await page.evaluate(() => window.__testCast?.stops())).toBe(1);
    expect(
        await page.evaluate(() => window.__testCast?.listenerCounts())
    ).toEqual({
        custom: 0,
        system: 0
    });
    guards.assertClean();
});

test('unregisters all listeners on SHUTDOWN', async ({ page }) => {
    const guards = await openReceiver(page);

    await page.evaluate(() => {
        window.__testCast?.emit('shutdown', {});
    });

    expect(await page.evaluate(() => window.__testCast?.stops())).toBe(0);
    expect(
        await page.evaluate(() => window.__testCast?.listenerCounts())
    ).toEqual({
        custom: 0,
        system: 0
    });
    guards.assertClean();
});

test('unregisters all listeners on pagehide', async ({ page }) => {
    const guards = await openReceiver(page);

    await page.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide'));
    });

    expect(await page.evaluate(() => window.__testCast?.stops())).toBe(0);
    expect(
        await page.evaluate(() => window.__testCast?.listenerCounts())
    ).toEqual({
        custom: 0,
        system: 0
    });
    guards.assertClean();
});

const FAILURE = 'Cast receiver framework did not load';

test('shows the glyph and says it cannot show the screen, and leaves the error with its stack to the console, when CAF SDK fails to load', async ({
    page
}) => {
    const { baseUrl } = activeServer();
    const guards = attachPageGuards(page, baseUrl, [CAF_SDK_URL]);
    const thrown = page.waitForEvent('pageerror', { timeout: 5000 });

    await page.route(CAF_SDK_URL, async (route) => {
        await route.abort();
    });
    await page.goto(`${baseUrl}/index.html`);

    await expect(page.locator('#screen svg.glyph')).toBeVisible();
    await expect(page.locator('#status')).toHaveText(
        "Couldn't show the screen"
    );
    await expect(page.locator('body')).not.toContainText(FAILURE);

    const { message, stack } = await thrown;

    expect(message).toBe(FAILURE);
    expect(stack).toContain('/assets/index-');
    guards.assertClean({
        allowedConsoleErrorPrefixes: ['Failed to load resource:'],
        expectedPageErrors: [FAILURE]
    });
});
