import { expect, test, type Page } from '@playwright/test';
import { DISH_NAMESPACE } from '../src/domain/protocol';
import { STREAM_START_TIMEOUT_MS } from '../src/domain/receiverState';
import {
    deliver,
    openReceiver,
    replyTo,
    sentMessages,
    useReceiverServer
} from './receiver.helpers';
import {
    addSenderCandidate,
    answerOffer,
    readCandidate,
    stopSender
} from './support/loopbackSender';
import type { PageGuards } from './support/server';

const OWNER = 'pc-sender';
const OTHER = 'other-sender';
const START = { audio: true, mode: 'webrtc-media', type: 'STREAM_START' };

test.use({
    launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'] }
});

useReceiverServer();

/**
 * Open the receiver with two senders and load its stream engine: only a
 * loaded engine can hold two starts at once.
 * @param page - Playwright page.
 * @returns Page guards.
 */
async function openWarm(page: Page): Promise<PageGuards> {
    const guards = await openReceiver(page);

    await page.evaluate(
        (ids) => {
            window.__testCast?.setSenders(ids);
            window.__testCast?.emit('ready', {});
        },
        [OWNER, OTHER]
    );
    await deliver(page, OWNER, { ...START, requestId: 'warm' });
    await replyTo(page, 'warm');
    await deliver(page, OWNER, { reason: 'failed', type: 'STOP' });

    return guards;
}

/**
 * Deliver messages of the owner in one task of the page, so that no offer can
 * be made between them.
 * @param page - Playwright page.
 * @param messages - Messages, in order.
 */
async function deliverAtOnce(
    page: Page,
    messages: readonly Readonly<Record<string, unknown>>[]
): Promise<void> {
    await page.evaluate(
        ({ id, list, namespace }) => {
            for (const data of list) {
                window.__testCast?.deliver(namespace, id, data);
            }
        },
        { id: OWNER, list: [...messages], namespace: DISH_NAMESPACE }
    );
}

/**
 * Answer the offer of the start named `last` and expect its picture alone on
 * the whole TV.
 * @param page - Playwright page.
 * @param senderId - Sender that started it.
 */
async function expectPicture(page: Page, senderId: string): Promise<void> {
    const { message: offer } = await replyTo(page, 'last');

    expect(offer['type']).toBe('STREAM_OFFER');

    const { sessionId } = offer;
    const { sdp } = await answerOffer(page, String(offer['sdp']));

    await deliver(page, senderId, {
        requestId: 'answer',
        sdp,
        sessionId,
        type: 'STREAM_ANSWER'
    });
    expect((await replyTo(page, 'answer')).message['type']).toBe('STREAM_ACK');

    for (const { message } of await sentMessages(page)) {
        const candidate = readCandidate(message);

        if (candidate !== null && message['sessionId'] === sessionId) {
            await addSenderCandidate(page, candidate);
        }
    }

    await expect(page.locator('#screen')).toBeHidden({ timeout: 10_000 });

    const picture = page.locator('#streamStage video');

    await expect(page.locator('#streamStage')).toBeVisible();
    await expect(picture).toHaveCount(1);
    expect(await picture.boundingBox()).toEqual({
        height: 720,
        width: 1280,
        x: 0,
        y: 0
    });
    await expect
        .poll(async () =>
            picture.evaluate((video) =>
                video instanceof HTMLVideoElement ? video.videoWidth : 0
            )
        )
        .toBe(640);
    await stopSender(page);
}

test('shows the picture of the second of two starts in a row', async ({
    page
}) => {
    const guards = await openWarm(page);

    await deliverAtOnce(page, [
        { ...START, requestId: 'first' },
        { ...START, requestId: 'last' }
    ]);
    await expectPicture(page, OWNER);
    guards.assertClean();
});

test('shows the picture of a start that follows a start and a failure at once', async ({
    page
}) => {
    const guards = await openWarm(page);

    await deliverAtOnce(page, [
        { ...START, requestId: 'first' },
        { reason: 'failed', type: 'STOP' },
        { ...START, requestId: 'last' }
    ]);
    await expectPicture(page, OWNER);
    guards.assertClean();
});

test('shows the picture of the sender that starts when the owner drops mid-start', async ({
    page
}) => {
    const guards = await openWarm(page);

    await page.evaluate(
        ({ namespace, other, owner, start }) => {
            window.__testCast?.deliver(namespace, owner, start);
            window.__testCast?.setSenders([other]);
            window.__testCast?.emit('senderdisconnected', {
                reason: 'unknown',
                senderId: owner
            });
            window.__testCast?.deliver(namespace, other, {
                ...start,
                requestId: 'last'
            });
        },
        {
            namespace: DISH_NAMESPACE,
            other: OTHER,
            owner: OWNER,
            start: START
        }
    );
    await expectPicture(page, OTHER);
    guards.assertClean();
});

test('gives a second try after a failed start its full time and shows its picture', async ({
    page
}) => {
    await page.clock.install();

    // The first start failed at once: this one comes 11 s after it.
    const guards = await openWarm(page);

    await page.clock.pauseAt(
        (await page.evaluate(() => Date.now())) + STREAM_START_TIMEOUT_MS - 1000
    );
    await deliver(page, OWNER, { ...START, requestId: 'again' });
    await replyTo(page, 'again');
    await page.clock.fastForward(STREAM_START_TIMEOUT_MS - 1);
    await expect(page.locator('#status')).toHaveText('Starting…');
    await page.clock.fastForward(1);
    await expect(page.locator('#status')).toHaveText(
        "Couldn't show the screen"
    );
    await page.clock.resume();
    await deliver(page, OWNER, { ...START, requestId: 'last' });
    await expectPicture(page, OWNER);
    guards.assertClean();
});

test('ends a start that is only repeated, and gives the TV to the next sender', async ({
    page
}) => {
    await page.clock.install();

    const guards = await openWarm(page);

    await page.clock.pauseAt(
        (await page.evaluate(() => Date.now())) + STREAM_START_TIMEOUT_MS / 4
    );

    for (const requestId of ['one', 'two', 'three', 'four']) {
        await deliver(page, OWNER, { ...START, requestId });
        await replyTo(page, requestId);
        await deliver(page, OTHER, { ...START, requestId: `not-${requestId}` });
        expect((await replyTo(page, `not-${requestId}`)).message).toMatchObject(
            {
                code: 'not-owner'
            }
        );
        await page.clock.fastForward(STREAM_START_TIMEOUT_MS / 4);
    }

    await expect(page.locator('#status')).toHaveText(
        "Couldn't show the screen"
    );
    await page.clock.resume();
    await deliver(page, OTHER, { ...START, requestId: 'last' });
    await expectPicture(page, OTHER);
    guards.assertClean();
});
