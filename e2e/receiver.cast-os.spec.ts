import { expect, test, type Page } from '@playwright/test';
import { DISH_NAMESPACE } from '../src/domain/protocol';
import {
    assertAllSectionsOk,
    openReceiver,
    sentMessages,
    useReceiverServer,
    expectClosed
} from './receiver.helpers';

const CHROME_90_CAST_OS_USER_AGENT =
    'Mozilla/5.0 (X11; Linux armv7l) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.225 Safari/537.36 CrKey/1.56.500000';

useReceiverServer();

test.use({ userAgent: CHROME_90_CAST_OS_USER_AGENT });

/**
 * Emulate a Chrome 90 Cast OS (Chromecast with Google TV class) device by
 * removing the post-Chrome-90 media APIs before any page script runs:
 * WebCodecs, MediaStreamTrackGenerator/Processor, VideoFrame/AudioData and
 * WebGPU.
 * @param page - Playwright page.
 */
async function emulateCastOsChrome90(page: Page): Promise<void> {
    await page.addInitScript(() => {
        const removed = [
            'AudioData',
            'AudioDecoder',
            'AudioEncoder',
            'EncodedAudioChunk',
            'EncodedVideoChunk',
            'ImageDecoder',
            'MediaStreamTrackGenerator',
            'MediaStreamTrackProcessor',
            'VideoDecoder',
            'VideoEncoder',
            'VideoFrame'
        ];

        for (const name of removed) {
            Reflect.deleteProperty(window, name);
        }

        Reflect.deleteProperty(Navigator.prototype, 'gpu');
    });
}

/**
 * Read one section value from a delivered capability report without casts.
 * @param report - Report carried by a CAPABILITIES message.
 * @param name - Section name.
 * @returns The section value, or undefined when absent.
 */
function sectionValue(report: unknown, name: string): unknown {
    const sections: unknown =
        typeof report === 'object' && report !== null
            ? Reflect.get(report, 'sections')
            : undefined;
    const section: unknown =
        typeof sections === 'object' && sections !== null
            ? Reflect.get(sections, name)
            : undefined;

    return typeof section === 'object' && section !== null
        ? Reflect.get(section, 'value')
        : undefined;
}

test('refuses webcodecs-dc cleanly on a Chrome 90 Cast OS profile and still negotiates webrtc-media', async ({
    page
}) => {
    await emulateCastOsChrome90(page);

    const guards = await openReceiver(page);

    expect(
        await page.evaluate(() => ({
            mstg: 'MediaStreamTrackGenerator' in window,
            ua: navigator.userAgent,
            videoDecoder: 'VideoDecoder' in window
        }))
    ).toEqual({
        mstg: false,
        ua: CHROME_90_CAST_OS_USER_AGENT,
        videoDecoder: false
    });

    await page.evaluate((namespace) => {
        window.__testCast?.setSenders(['sender-1']);
        window.__testCast?.emit('ready', {});
        window.__testCast?.deliver(namespace, 'sender-1', {
            mode: 'webcodecs-dc',
            render: 'auto',
            requestId: 'wc-start',
            type: 'STREAM_START'
        });
    }, DISH_NAMESPACE);

    await expect
        .poll(
            async () =>
                (await sentMessages(page)).find(
                    (entry) => entry.message['requestId'] === 'wc-start'
                )?.message,
            { timeout: 10_000 }
        )
        .toEqual({
            code: 'unsupported',
            message: 'VideoDecoder is not supported on this device',
            requestId: 'wc-start',
            type: 'ERROR'
        });
    await expect(page.locator('#screen')).toBeVisible();
    await expect(page.locator('#streamStage')).toBeHidden();
    await expect(page.locator('#status')).toHaveText(
        "Couldn't show the screen"
    );
    expect(
        (await page.evaluate(() => window.__testCast?.broadcasts() ?? []))
            .map((entry) => entry.message)
            .slice(-1)
    ).toEqual([
        {
            display: { height: 720, width: 1280 },
            phase: 'ready',
            protocol: 1,
            requestId: null,
            stream: null,
            streamFailure: {
                message: 'VideoDecoder is not supported on this device',
                reason: 'unsupported',
                sessionId: 's-1'
            },
            type: 'STATUS',
            version: expect.any(String)
        }
    ]);

    await page.evaluate((namespace) => {
        window.__testCast?.deliver(namespace, 'sender-1', {
            audio: false,
            mode: 'webrtc-media',
            requestId: 'media-start',
            type: 'STREAM_START'
        });
    }, DISH_NAMESPACE);

    await expect
        .poll(
            async () =>
                (await sentMessages(page)).find(
                    (entry) => entry.message['requestId'] === 'media-start'
                )?.message['type'],
            { timeout: 10_000 }
        )
        .toBe('STREAM_OFFER');

    await page.evaluate((namespace) => {
        window.__testCast?.deliver(namespace, 'sender-1', {
            requestId: 'media-stop',
            type: 'STREAM_STOP'
        });
    }, DISH_NAMESPACE);

    await expect
        .poll(
            async () =>
                (await sentMessages(page)).find(
                    (entry) => entry.message['requestId'] === 'media-stop'
                )?.message['phase']
        )
        .toBe('ready');
    await expectClosed(page);
    guards.assertClean();
});

test('probes a Chrome 90 Cast OS profile, reporting WebCodecs as not offered without failing a section', async ({
    page
}) => {
    await emulateCastOsChrome90(page);

    const guards = await openReceiver(page);

    await page.evaluate((namespace) => {
        window.__testCast?.setSenders(['sender-1']);
        window.__testCast?.emit('ready', {});
        window.__testCast?.deliver(namespace, 'sender-1', {
            requestId: 'probe-90',
            type: 'PROBE'
        });
    }, DISH_NAMESPACE);

    await expect
        .poll(
            async () =>
                (await sentMessages(page)).some(
                    (entry) => entry.message['type'] === 'CAPABILITIES'
                ),
            { timeout: 25_000 }
        )
        .toBe(true);

    const capabilities = (await sentMessages(page)).find(
        (entry) => entry.message['type'] === 'CAPABILITIES'
    );
    const report = capabilities?.message['report'];

    assertAllSectionsOk(report);
    expect(sectionValue(report, 'webCodecs')).toEqual({
        available: false,
        reason: 'not offered by this device'
    });
    guards.assertClean();
});
