import { expect, test, type Page } from '@playwright/test';
import {
    DHWC_CODEC_ID,
    DHWC_FLAG,
    DHWC_HEADER_BYTES,
    DHWC_MAGIC_0,
    DHWC_MAGIC_1,
    DHWC_MAGIC_2,
    DHWC_MAGIC_3
} from '../src/domain/dhwc';
import { DISH_NAMESPACE } from '../src/domain/protocol';
import {
    deliver,
    expectClosed,
    openReceiver,
    replyTo,
    sentMessages,
    useReceiverServer,
    type BroadcastMessage
} from './receiver.helpers';

useReceiverServer();

/**
 * Read every STATUS broadcast emitted by the receiver so far.
 * @param page - Playwright page.
 * @returns Recorded broadcast messages.
 */
async function broadcasts(page: Page): Promise<BroadcastMessage[]> {
    return page.evaluate(() => window.__testCast?.broadcasts() ?? []);
}

/**
 * Start an in-page VP9 WebCodecs DataChannel loopback sender answering the
 * receiver's offer so real video frames flow continuously.
 * @param page - Playwright page.
 * @param offerSdp - Receiver's SDP offer.
 * @param sessionId - Active receiver stream session id.
 */
async function startLoopbackVp9Sender(
    page: Page,
    offerSdp: string,
    sessionId: string
): Promise<void> {
    await page.evaluate(
        async ({ constants, namespace, sdp, sid }) => {
            const canvas = document.createElement('canvas');

            canvas.width = 320;
            canvas.height = 180;

            const ctx = canvas.getContext('2d');
            const senderPc = new RTCPeerConnection({ iceServers: [] });
            let stopped = false;
            let videoDc: RTCDataChannel | null = null;

            senderPc.onicecandidate = (event): void => {
                const { candidate } = event;

                window.__testCast?.deliver(namespace, 'sender-1', {
                    candidate:
                        candidate === null || candidate.candidate === ''
                            ? null
                            : candidate.candidate,
                    sdpMid: candidate?.sdpMid ?? null,
                    sdpMLineIndex: candidate?.sdpMLineIndex ?? null,
                    sessionId: sid,
                    type: 'STREAM_ICE'
                });
            };

            senderPc.ondatachannel = (event): void => {
                if (event.channel.label === 'video') {
                    event.channel.binaryType = 'arraybuffer';
                    videoDc = event.channel;
                }
            };

            let encodedSeq = 0;
            const encoder = new VideoEncoder({
                error: (): void => undefined,
                output: (chunk): void => {
                    if (stopped || videoDc?.readyState !== 'open') {
                        return;
                    }

                    const payload = new Uint8Array(chunk.byteLength);

                    chunk.copyTo(payload);

                    const frameId = encodedSeq;

                    encodedSeq += 1;

                    const packet = new Uint8Array(
                        constants.dhwcHeaderBytes + payload.byteLength
                    );
                    const view = new DataView(packet.buffer);

                    packet.set([
                        constants.dhwcMagic0,
                        constants.dhwcMagic1,
                        constants.dhwcMagic2,
                        constants.dhwcMagic3,
                        constants.vp9CodecId,
                        chunk.type === 'key' ? constants.flagKey : 0,
                        0,
                        1
                    ]);
                    view.setUint32(8, frameId, true);
                    view.setUint32(12, payload.byteLength, true);
                    view.setFloat64(16, performance.now(), true);
                    packet.set(payload, constants.dhwcHeaderBytes);
                    videoDc.send(packet);
                }
            });

            encoder.configure({
                bitrate: 800_000,
                codec: 'vp09.00.41.08',
                framerate: 15,
                height: 180,
                latencyMode: 'realtime',
                width: 320
            });

            await senderPc.setRemoteDescription({ sdp, type: 'offer' });

            const answer = await senderPc.createAnswer();

            await senderPc.setLocalDescription(answer);
            window.__testCast?.deliver(namespace, 'sender-1', {
                requestId: 'd96-answer',
                sdp: answer.sdp ?? '',
                sessionId: sid,
                type: 'STREAM_ANSWER'
            });

            let iceCursor = 0;
            const icePump = window.setInterval(() => {
                const all = window.__testCast?.sent() ?? [];

                while (iceCursor < all.length) {
                    const entry = all[iceCursor];

                    iceCursor += 1;

                    if (entry?.message['type'] === 'STREAM_ICE') {
                        const cand = entry.message['candidate'];
                        const sdpMid = entry.message['sdpMid'];
                        const sdpMLineIndex = entry.message['sdpMLineIndex'];

                        if (typeof cand === 'string') {
                            void senderPc.addIceCandidate({
                                candidate: cand,
                                sdpMid:
                                    typeof sdpMid === 'string' ? sdpMid : null,
                                sdpMLineIndex:
                                    typeof sdpMLineIndex === 'number'
                                        ? sdpMLineIndex
                                        : null
                            });
                        } else {
                            void senderPc.addIceCandidate(null);
                        }
                    }
                }
            }, 20);

            let frameCounter = 0;
            const encodeTimer = window.setInterval(() => {
                if (
                    stopped ||
                    videoDc?.readyState !== 'open' ||
                    encoder.state !== 'configured'
                ) {
                    return;
                }

                if (ctx !== null) {
                    ctx.fillStyle =
                        frameCounter % 2 === 0 ? '#182436' : '#263a52';
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                }

                const vf = new VideoFrame(canvas, {
                    timestamp: frameCounter * 66_667
                });

                try {
                    encoder.encode(vf, { keyFrame: frameCounter % 15 === 0 });
                } finally {
                    vf.close();
                }

                frameCounter += 1;
            }, 66);

            Reflect.set(window, '__stopD96Sender', () => {
                stopped = true;
                window.clearInterval(encodeTimer);
                window.clearInterval(icePump);

                if (encoder.state !== 'closed') {
                    encoder.close();
                }

                senderPc.close();
            });
        },
        {
            constants: {
                dhwcHeaderBytes: DHWC_HEADER_BYTES,
                dhwcMagic0: DHWC_MAGIC_0,
                dhwcMagic1: DHWC_MAGIC_1,
                dhwcMagic2: DHWC_MAGIC_2,
                dhwcMagic3: DHWC_MAGIC_3,
                flagKey: DHWC_FLAG.KEY,
                vp9CodecId: DHWC_CODEC_ID.VP9
            },
            namespace: DISH_NAMESPACE,
            sdp: offerSdp,
            sid: sessionId
        }
    );
}

/**
 * Stop the in-page loopback VP9 sender cleanly.
 * @param page - Playwright page.
 */
async function stopLoopbackSender(page: Page): Promise<void> {
    await page.evaluate(() => {
        const stopFn: unknown = Reflect.get(window, '__stopD96Sender');

        if (typeof stopFn === 'function') {
            Reflect.apply(stopFn, window, []);
        }
    });
}

test('starts with clean video at rest (overlayMode off), toggles Telemetry HUD live at 2 Hz without interrupting playback and closes cleanly on appExited', async ({
    page
}) => {
    const guards = await openReceiver(page);

    await page.evaluate((namespace) => {
        window.__testCast?.setSenders(['sender-1']);
        window.__testCast?.emit('ready', {});
        window.__testCast?.deliver(namespace, 'sender-1', {
            captureStrategy: 'virtual',
            mode: 'webcodecs-dc',
            present: 'immediate',
            render: 'auto',
            requestId: 'd96-start',
            type: 'STREAM_START'
        });
    }, DISH_NAMESPACE);

    const offer = await replyTo(page, 'd96-start');
    const offerSdp =
        typeof offer.message['sdp'] === 'string' ? offer.message['sdp'] : '';
    const sessionId =
        typeof offer.message['sessionId'] === 'string'
            ? offer.message['sessionId']
            : '';

    await startLoopbackVp9Sender(page, offerSdp, sessionId);

    // Wait for live video; D-96 requires zero persistent HUD at rest by default.
    await expect(page.locator('#screen')).toBeHidden({ timeout: 10_000 });
    await expect(page.locator('#streamOverlay')).toBeHidden();
    expect((await broadcasts(page)).slice(-1)[0]?.message).toMatchObject({
        phase: 'streaming',
        stream: {
            captureStrategy: 'virtual',
            mode: 'webcodecs-dc',
            overlayMode: 'off',
            sessionId,
            stage: 'live'
        }
    });

    // Toggle Telemetry HUD on live via STREAM_OVERLAY without restarting the stream.
    await deliver(page, 'sender-1', {
        overlayMode: 'pinned',
        requestId: 'd96-hud-on',
        type: 'STREAM_OVERLAY'
    });
    expect((await replyTo(page, 'd96-hud-on')).message).toEqual({
        requestId: 'd96-hud-on',
        sessionId,
        type: 'STREAM_ACK'
    });
    expect((await broadcasts(page)).slice(-1)[0]?.message).toMatchObject({
        stream: {
            captureStrategy: 'virtual',
            overlayMode: 'pinned',
            sessionId,
            stage: 'live'
        }
    });

    const overlay = page.locator('#streamOverlay');

    await expect(overlay).toBeVisible({ timeout: 5_000 });
    await expect(overlay).toContainText('Dish');
    await expect(overlay).toContainText('VP9 \u00b7 Virtual');

    // Verify 2 Hz telemetry populates numeric FPS while video remains live.
    await expect
        .poll(async () => (await overlay.textContent()) ?? '', {
            timeout: 5_000
        })
        .toMatch(/FPS \d+\.\d/u);

    const overlayBox = await overlay.boundingBox();
    const viewport = page.viewportSize();

    expect(overlayBox).not.toBeNull();
    expect(viewport).not.toBeNull();

    if (overlayBox !== null && viewport !== null) {
        expect(overlayBox.x).toBeGreaterThanOrEqual(viewport.width * 0.04);
        expect(overlayBox.y).toBeGreaterThanOrEqual(viewport.height * 0.04);
    }

    // Stream offer count stays 1: live HUD toggle never interrupts or restarts playback.
    expect(
        (await sentMessages(page)).filter(
            (entry) => entry.message['type'] === 'STREAM_OFFER'
        )
    ).toHaveLength(1);

    // Toggle Telemetry HUD off live: HUD hides immediately while video keeps playing.
    await deliver(page, 'sender-1', {
        overlayMode: 'off',
        requestId: 'd96-hud-off',
        type: 'STREAM_OVERLAY'
    });
    expect((await replyTo(page, 'd96-hud-off')).message).toEqual({
        requestId: 'd96-hud-off',
        sessionId,
        type: 'STREAM_ACK'
    });
    expect((await broadcasts(page)).slice(-1)[0]?.message).toMatchObject({
        stream: {
            captureStrategy: 'virtual',
            overlayMode: 'off',
            sessionId,
            stage: 'live'
        }
    });
    await expect(overlay).toBeHidden();
    await expect(page.locator('#screen')).toBeHidden();

    // Clean close with reason 'appExited' tears down immediately with zero error line.
    await stopLoopbackSender(page);
    await deliver(page, 'sender-1', {
        reason: 'appExited',
        type: 'STOP'
    });

    await expectClosed(page);
    await expect(overlay).toBeHidden();
    await expect(page.locator('#status')).toBeEmpty();
    expect(
        (await broadcasts(page)).every(
            (entry) => entry.message['streamFailure'] === null
        )
    ).toBe(true);
    guards.assertClean();
});

for (const reason of ['stopped', 'closed'] as const) {
    test(`closes cleanly and immediately from live playback on STOP reason ${reason} with zero failure banner`, async ({
        page
    }) => {
        const guards = await openReceiver(page);

        await page.evaluate((namespace) => {
            window.__testCast?.setSenders(['sender-1']);
            window.__testCast?.emit('ready', {});
            window.__testCast?.deliver(namespace, 'sender-1', {
                captureStrategy: 'mirror',
                mode: 'webcodecs-dc',
                present: 'immediate',
                render: 'auto',
                requestId: 'd96-clean-start',
                type: 'STREAM_START'
            });
        }, DISH_NAMESPACE);

        const offer = await replyTo(page, 'd96-clean-start');
        const offerSdp =
            typeof offer.message['sdp'] === 'string'
                ? offer.message['sdp']
                : '';
        const sessionId =
            typeof offer.message['sessionId'] === 'string'
                ? offer.message['sessionId']
                : '';

        await startLoopbackVp9Sender(page, offerSdp, sessionId);
        await expect(page.locator('#screen')).toBeHidden({ timeout: 10_000 });
        await expect(page.locator('#streamOverlay')).toBeHidden();

        await stopLoopbackSender(page);
        await deliver(page, 'sender-1', { reason, type: 'STOP' });

        await expectClosed(page);
        await expect(page.locator('#streamOverlay')).toBeHidden();
        await expect(page.locator('#status')).toBeEmpty();
        expect(
            (await broadcasts(page)).every(
                (entry) => entry.message['streamFailure'] === null
            )
        ).toBe(true);
        guards.assertClean();
    });
}

test('distinguishes STOP reason failed from clean endings by showing the failure line and waiting the grace window', async ({
    page
}) => {
    const guards = await openReceiver(page);

    await page.evaluate((namespace) => {
        window.__testCast?.setSenders(['sender-1']);
        window.__testCast?.emit('ready', {});
        window.__testCast?.deliver(namespace, 'sender-1', {
            captureStrategy: 'virtual',
            mode: 'webcodecs-dc',
            requestId: 'd96-fail-start',
            type: 'STREAM_START'
        });
    }, DISH_NAMESPACE);

    const offer = await replyTo(page, 'd96-fail-start');
    const sessionId =
        typeof offer.message['sessionId'] === 'string'
            ? offer.message['sessionId']
            : '';

    await deliver(page, 'sender-1', { reason: 'failed', type: 'STOP' });

    await expect(page.locator('#screen')).toBeVisible();
    await expect(page.locator('#status')).toHaveText(
        "Couldn't show the screen"
    );
    expect(await page.evaluate(() => window.__testCast?.stops())).toBe(0);
    expect((await broadcasts(page)).slice(-1)[0]?.message).toMatchObject({
        phase: 'ready',
        stream: null,
        streamFailure: {
            message: null,
            reason: 'sender-failed',
            sessionId
        }
    });
    guards.assertClean();
});
