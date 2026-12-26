import { expect, test, type Page } from '@playwright/test';
import { DISH_NAMESPACE } from '../src/domain/protocol';
import { STREAM_START_TIMEOUT_MS } from '../src/domain/receiverState';
import { SCREEN_LANGUAGES } from '../src/domain/words';
import { openReceiver, useReceiverServer } from './receiver.helpers';

const OWNER = 'pc-sender';
const DEEP_SPACE = 'rgb(6, 8, 24)';

const SIZES = [
    { height: 1080, width: 1920 },
    { height: 720, width: 1280 }
] as const;

useReceiverServer();

/**
 * Let Cast become ready with the owner connected.
 * @param page - Playwright page.
 */
async function becomeReady(page: Page): Promise<void> {
    await page.evaluate((id) => {
        window.__testCast?.setSenders([id]);
        window.__testCast?.emit('ready', {});
    }, OWNER);
}

/**
 * Ask for a stream that is never answered, so it stays starting.
 * @param page - Playwright page.
 */
async function askForStream(page: Page): Promise<void> {
    await page.evaluate(
        ({ id, namespace }) => {
            window.__testCast?.deliver(namespace, id, {
                mode: 'webrtc-media',
                requestId: 'start',
                type: 'STREAM_START'
            });
        },
        { id: OWNER, namespace: DISH_NAMESPACE }
    );
}

/**
 * Report the owner vanished, as CAF does.
 * @param page - Playwright page.
 */
async function loseOwner(page: Page): Promise<void> {
    await page.evaluate((id) => {
        window.__testCast?.setSenders([]);
        window.__testCast?.emit('senderdisconnected', {
            reason: 'unknown',
            senderId: id
        });
    }, OWNER);
}

for (const size of SIZES) {
    test(`shows the glyph in the middle of the dark ground and at most one legible line under it at ${size.width}x${size.height}`, async ({
        browser
    }) => {
        const context = await browser.newContext({
            colorScheme: 'light',
            locale: 'en-US',
            viewport: size
        });
        const page = await context.newPage();
        const guards = await openReceiver(page);
        const glyph = page.locator('#screen svg.glyph');
        const status = page.locator('#status');

        await becomeReady(page);
        await expect(status).toBeEmpty();
        await expect(page.locator('#streamOverlay')).toBeHidden();
        await expect(page.locator('#screen')).toHaveCSS(
            'background-color',
            DEEP_SPACE
        );
        await expect(glyph).toHaveAttribute('aria-hidden', 'true');
        await expect(status).toHaveRole('status');

        const mark = await glyph.boundingBox();

        expect(mark).not.toBeNull();
        expect(Number(mark?.x) + Number(mark?.width) / 2).toBeCloseTo(
            size.width / 2,
            0
        );
        expect(Number(mark?.y) + Number(mark?.height) / 2).toBeCloseTo(
            size.height / 2,
            0
        );

        await askForStream(page);
        await expect(status).toHaveText('Starting…');
        await loseOwner(page);
        await expect(status).toHaveText('Connection lost');

        const line = await status.boundingBox();

        expect(Number(line?.y)).toBeGreaterThan(
            Number(mark?.y) + Number(mark?.height)
        );
        expect(Number(line?.height)).toBeGreaterThan(size.height * 0.05);
        expect(Number(line?.height)).toBeLessThan(size.height * 0.08);
        expect(await glyph.boundingBox()).toEqual(mark);
        expect(
            await page.evaluate(() => window.__testCast?.applicationStates())
        ).toEqual(['', 'Starting…', 'Connection lost']);
        guards.assertClean();
        await context.close();
    });
}

for (const words of SCREEN_LANGUAGES) {
    test(`speaks ${words.lang} to a TV set to it, each line on one line of the screen`, async ({
        browser
    }) => {
        const context = await browser.newContext({
            locale: words.lang,
            viewport: { height: 720, width: 1280 }
        });
        const page = await context.newPage();

        await page.clock.install();

        const guards = await openReceiver(page);
        const status = page.locator('#status');

        await becomeReady(page);
        await expect(page.locator('html')).toHaveAttribute('lang', words.lang);
        await askForStream(page);
        await expect(status).toHaveText(words.starting);

        const oneLine = Number((await status.boundingBox())?.height);

        await page.clock.fastForward(STREAM_START_TIMEOUT_MS);
        await expect(status).toHaveText(words.unshown);
        expect((await status.boundingBox())?.height).toBe(oneLine);
        await askForStream(page);
        await expect(status).toHaveText(words.starting);
        await loseOwner(page);
        await expect(status).toHaveText(words.lost);
        expect((await status.boundingBox())?.height).toBe(oneLine);
        guards.assertClean();
        await context.close();
    });
}
