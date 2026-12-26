import { expect, test, type Page } from '@playwright/test';
import { DISH_NAMESPACE } from '../src/domain/protocol';
import {
    STREAM_STALL_FAIL_AFTER_MS,
    STREAM_START_TIMEOUT_MS
} from '../src/domain/receiverState';
import { STREAM_STALL_AFTER_MS } from '../src/domain/streamLiveness';
import {
    openReceiver,
    sentMessages,
    useReceiverServer,
    expectClosed
} from './receiver.helpers';

useReceiverServer();

/**
 * Read the STATUS messages the receiver has broadcast to every sender.
 * @param page - Playwright page.
 * @returns Broadcast messages in order.
 */
async function broadcastStatuses(
    page: Page
): Promise<Readonly<Record<string, unknown>>[]> {
    return page.evaluate(() =>
        (window.__testCast?.broadcasts() ?? []).map((entry) => entry.message)
    );
}

/**
 * Read the stage of the stream in the last broadcast STATUS.
 * @param page - Playwright page.
 * @returns The stage, or null when the last status describes no stream.
 */
async function lastStreamStage(page: Page): Promise<unknown> {
    const last = (await broadcastStatuses(page)).slice(-1)[0];
    const stream: unknown = last?.['stream'];

    return typeof stream === 'object' && stream !== null
        ? Reflect.get(stream, 'stage')
        : null;
}

/**
 * Start a webrtc-media stream from sender-1 and wait for the receiver's offer.
 * @param page - Playwright page.
 * @returns The offer SDP and its session id.
 */
async function requestMediaStream(
    page: Page
): Promise<{ readonly sdp: string; readonly sessionId: string }> {
    await page.evaluate((namespace) => {
        window.__testCast?.setSenders(['sender-1']);
        window.__testCast?.emit('ready', {});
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
                (await sentMessages(page)).some(
                    (entry) => entry.message['type'] === 'STREAM_OFFER'
                ),
            { timeout: 10_000 }
        )
        .toBe(true);

    const offer = (await sentMessages(page)).find(
        (entry) => entry.message['type'] === 'STREAM_OFFER'
    );
    const sdp: unknown = offer?.message['sdp'];
    const sessionId: unknown = offer?.message['sessionId'];

    return {
        sdp: typeof sdp === 'string' ? sdp : '',
        sessionId: typeof sessionId === 'string' ? sessionId : ''
    };
}

/**
 * Answer the receiver's offer from an in-page loopback sender that sends a
 * canvas video track and answers the receiver's meta pings until it is told
 * to go quiet (window.__setSenderQuiet), like a sender that vanished without
 * closing its connection.
 * @param page - Playwright page.
 * @param offer - The receiver's offer.
 * @param offer.sdp - Offer SDP.
 * @param offer.sessionId - Stream session id.
 */
async function answerFromLoopbackSender(
    page: Page,
    offer: { readonly sdp: string; readonly sessionId: string }
): Promise<void> {
    await page.evaluate(
        async ({ namespace, sdp, sid }) => {
            const canvas = document.createElement('canvas');

            canvas.width = 320;
            canvas.height = 180;

            const ctx = canvas.getContext('2d');
            let frameIndex = 0;
            let quiet = false;
            const drawTimer = window.setInterval(() => {
                if (ctx !== null && !quiet) {
                    ctx.fillStyle =
                        frameIndex % 2 === 0 ? '#112233' : '#224466';
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                    frameIndex += 1;
                }
            }, 33);
            const stream = canvas.captureStream(30);
            const senderPc = new RTCPeerConnection({ iceServers: [] });

            senderPc.onicecandidate = (event): void => {
                const candidate = event.candidate;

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
                const channel = event.channel;

                if (channel.label !== 'meta') {
                    return;
                }

                channel.onmessage = (message): void => {
                    if (quiet || typeof message.data !== 'string') {
                        return;
                    }

                    const parsed: unknown = JSON.parse(message.data);

                    if (
                        typeof parsed === 'object' &&
                        parsed !== null &&
                        Reflect.get(parsed, 't') === 'ping'
                    ) {
                        const pingId: unknown = Reflect.get(parsed, 'id');
                        const pingT0: unknown = Reflect.get(parsed, 't0');

                        channel.send(
                            JSON.stringify({
                                id: pingId,
                                senderNowMs: performance.now(),
                                t: 'pong',
                                t0: pingT0
                            })
                        );
                    }
                };
            };

            await senderPc.setRemoteDescription({ sdp, type: 'offer' });

            const senders = stream
                .getVideoTracks()
                .map((track) => senderPc.addTrack(track, stream));
            const tracks = stream.getVideoTracks();
            const answer = await senderPc.createAnswer();

            await senderPc.setLocalDescription(answer);
            window.__testCast?.deliver(namespace, 'sender-1', {
                requestId: 'media-answer',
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
                        const candidate = entry.message['candidate'];
                        const sdpMid = entry.message['sdpMid'];
                        const sdpMLineIndex = entry.message['sdpMLineIndex'];

                        void senderPc.addIceCandidate(
                            typeof candidate === 'string'
                                ? {
                                      candidate,
                                      sdpMid:
                                          typeof sdpMid === 'string'
                                              ? sdpMid
                                              : null,
                                      sdpMLineIndex:
                                          typeof sdpMLineIndex === 'number'
                                              ? sdpMLineIndex
                                              : null
                                  }
                                : null
                        );
                    }
                }
            }, 20);

            Reflect.set(window, '__setSenderQuiet', (next: boolean) => {
                quiet = next;
                senders.forEach((sender, index) => {
                    void sender.replaceTrack(
                        next ? null : (tracks[index] ?? null)
                    );
                });
            });
            Reflect.set(window, '__stopLoopbackSender', () => {
                window.clearInterval(drawTimer);
                window.clearInterval(icePump);
                senderPc.close();
            });
        },
        { namespace: DISH_NAMESPACE, sdp: offer.sdp, sid: offer.sessionId }
    );
}

/**
 * Tell the in-page loopback sender to go quiet or to come back.
 * @param page - Playwright page.
 * @param quiet - Whether the sender stops sending frames and answering pings.
 */
async function setSenderQuiet(page: Page, quiet: boolean): Promise<void> {
    await page.evaluate((next) => {
        const setQuiet: unknown = Reflect.get(window, '__setSenderQuiet');

        if (typeof setQuiet === 'function') {
            Reflect.apply(setQuiet, window, [next]);
        }
    }, quiet);
}

test('tells every sender its status and sets the Cast application state as its life cycle moves', async ({
    page
}) => {
    const guards = await openReceiver(page);

    expect(await broadcastStatuses(page)).toEqual([]);

    await page.evaluate(() => {
        window.__testCast?.setSenders(['sender-1']);
        window.__testCast?.emit('ready', {});
    });

    expect(await broadcastStatuses(page)).toEqual([
        {
            display: { height: 720, width: 1280 },
            phase: 'ready',
            protocol: 1,
            requestId: null,
            stream: null,
            streamFailure: null,
            type: 'STATUS',
            version: expect.any(String)
        }
    ]);
    expect(
        await page.evaluate(() => window.__testCast?.applicationStates())
    ).toEqual(['']);

    await page.evaluate((namespace) => {
        window.__testCast?.deliver(namespace, 'sender-1', {
            requestId: 'ping-1',
            type: 'PING'
        });
    }, DISH_NAMESPACE);

    expect(await broadcastStatuses(page)).toHaveLength(1);
    expect((await sentMessages(page)).slice(-1)[0]?.message).toMatchObject({
        phase: 'ready',
        requestId: 'ping-1',
        stream: null,
        streamFailure: null
    });
    guards.assertClean();
});

test('ends a stream that renders nothing within its start bound and names why on the TV and to senders', async ({
    page
}) => {
    test.setTimeout(STREAM_START_TIMEOUT_MS + 25_000);

    const guards = await openReceiver(page);
    const offer = await requestMediaStream(page);

    expect(offer.sessionId).toBe('s-1');
    expect(await lastStreamStage(page)).toBe('starting');
    await expect(page.locator('#status')).toHaveText('Starting…');

    await expect(page.locator('#status')).toHaveText(
        "Couldn't show the screen",
        { timeout: STREAM_START_TIMEOUT_MS + 5_000 }
    );
    await expect(page.locator('#screen')).toBeVisible();
    await expect(page.locator('#streamStage')).toBeHidden();
    expect((await broadcastStatuses(page)).slice(-1)).toEqual([
        {
            display: { height: 720, width: 1280 },
            phase: 'ready',
            protocol: 1,
            requestId: null,
            stream: null,
            streamFailure: {
                message: null,
                reason: 'start-timeout',
                sessionId: 's-1'
            },
            type: 'STATUS',
            version: expect.any(String)
        }
    ]);
    expect(
        (
            await page.evaluate(() => window.__testCast?.applicationStates())
        )?.slice(-1)
    ).toEqual(["Couldn't show the screen"]);

    await page.evaluate((namespace) => {
        window.__testCast?.deliver(namespace, 'sender-1', {
            requestId: 'acknowledge',
            type: 'STREAM_STOP'
        });
    }, DISH_NAMESPACE);
    await expect(page.locator('#status')).toHaveText(
        "Couldn't show the screen"
    );
    guards.assertClean();
});

test('marks a live stream stalled when its sender goes quiet and live again when it answers', async ({
    page
}) => {
    test.setTimeout(STREAM_STALL_AFTER_MS + 40_000);
    expect(STREAM_STALL_AFTER_MS).toBeLessThan(STREAM_STALL_FAIL_AFTER_MS);

    const guards = await openReceiver(page);
    const offer = await requestMediaStream(page);

    await answerFromLoopbackSender(page, offer);
    await expect.poll(async () => lastStreamStage(page)).toBe('live');
    await expect(page.locator('#screen')).toBeHidden();

    await page.waitForFunction(
        () =>
            (window.__testCast?.sent() ?? []).filter(
                (entry) => entry.message['type'] === 'STREAM_ACK'
            ).length > 0
    );
    await expect
        .poll(
            async () => {
                await page.evaluate((namespace) => {
                    window.__testCast?.deliver(namespace, 'sender-1', {
                        requestId: 'rtt',
                        type: 'STREAM_STATS'
                    });
                }, DISH_NAMESPACE);

                const metrics = (await sentMessages(page))
                    .filter((entry) => entry.message['requestId'] === 'rtt')
                    .slice(-1)[0]?.message['metrics'];

                const rttMs: unknown =
                    typeof metrics === 'object' && metrics !== null
                        ? Reflect.get(metrics, 'rttMs')
                        : null;

                return rttMs;
            },
            { timeout: 10_000 }
        )
        .not.toBeNull();

    await setSenderQuiet(page, true);
    await expect
        .poll(async () => lastStreamStage(page), {
            timeout: STREAM_STALL_AFTER_MS + 8_000
        })
        .toBe('stalled');
    await expect(page.locator('#screen')).toBeVisible();
    await expect(page.locator('#status')).toHaveText('Connection lost');

    await setSenderQuiet(page, false);
    await expect
        .poll(async () => lastStreamStage(page), { timeout: 8_000 })
        .toBe('live');
    await expect(page.locator('#screen')).toBeHidden();

    await page.evaluate((namespace) => {
        const stopSender: unknown = Reflect.get(window, '__stopLoopbackSender');

        if (typeof stopSender === 'function') {
            Reflect.apply(stopSender, window, []);
        }

        window.__testCast?.deliver(namespace, 'sender-1', {
            requestId: 'media-stop',
            type: 'STREAM_STOP'
        });
    }, DISH_NAMESPACE);
    await expectClosed(page);
    guards.assertClean();
});
