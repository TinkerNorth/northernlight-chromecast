import { expect, test } from '@playwright/test';
import {
    DHPP_KIND_PING,
    DHPP_KIND_PONG,
    DHPP_MAGIC_0,
    DHPP_MAGIC_1,
    DHPP_MAGIC_2,
    DHPP_MAGIC_3,
    DHPP_PACKET_BYTES
} from '../src/domain/dhpp';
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
    openReceiver,
    replyTo,
    sentMessages,
    useReceiverServer,
    expectClosed
} from './receiver.helpers';

declare global {
    interface Window {
        /** Both ends of 'video-u', the receiver's first, and what arrived. */
        __videoU?: {
            readonly arrived: number[];
            readonly ends: RTCDataChannel[];
        };
    }
}

useReceiverServer();

test('streams live WebCodecs-over-DataChannel (DHWC + DHPP) in webgl2 mode and tears down on bound sender disconnect', async ({
    page
}) => {
    const guards = await openReceiver(page);

    await page.evaluate((namespace) => {
        window.__testCast?.setSenders(['sender-1', 'sender-2']);
        window.__testCast?.emit('ready', {});
        window.__testCast?.deliver(namespace, 'sender-1', {
            mode: 'webcodecs-dc',
            present: 'immediate',
            render: 'webgl2',
            requestId: 'wc-start',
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

    const offerMessage = (await sentMessages(page)).find(
        (entry) => entry.message['type'] === 'STREAM_OFFER'
    );
    const offerSdp =
        typeof offerMessage?.message['sdp'] === 'string'
            ? offerMessage.message['sdp']
            : '';
    const sessionId =
        typeof offerMessage?.message['sessionId'] === 'string'
            ? offerMessage.message['sessionId']
            : '';

    expect(offerSdp.length).toBeGreaterThan(0);
    expect(sessionId).toBe('s-1');

    await page.evaluate(
        async ({ constants, namespace, sdp, sid }) => {
            const canvas = document.createElement('canvas');

            canvas.width = 320;
            canvas.height = 180;

            const ctx = canvas.getContext('2d');
            const senderPc = new RTCPeerConnection({ iceServers: [] });
            let videoDc: RTCDataChannel | null = null;
            let stopped = false;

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

                channel.binaryType = 'arraybuffer';

                if (channel.label === 'video') {
                    videoDc = channel;
                } else if (channel.label === 'clock') {
                    channel.onmessage = (msgEvent): void => {
                        if (!(msgEvent.data instanceof ArrayBuffer)) {
                            return;
                        }

                        const input = new DataView(msgEvent.data);

                        if (
                            msgEvent.data.byteLength <
                                constants.dhppPacketBytes ||
                            input.getUint8(0) !== constants.dhppMagic0 ||
                            input.getUint8(1) !== constants.dhppMagic1 ||
                            input.getUint8(2) !== constants.dhppMagic2 ||
                            input.getUint8(3) !== constants.dhppMagic3 ||
                            input.getUint8(4) !== constants.dhppPing
                        ) {
                            return;
                        }

                        const pong = new Uint8Array(constants.dhppPacketBytes);
                        const out = new DataView(pong.buffer);

                        out.setUint8(0, constants.dhppMagic0);
                        out.setUint8(1, constants.dhppMagic1);
                        out.setUint8(2, constants.dhppMagic2);
                        out.setUint8(3, constants.dhppMagic3);
                        out.setUint8(4, constants.dhppPong);
                        out.setUint32(8, input.getUint32(8, true), true);
                        out.setFloat64(16, input.getFloat64(16, true), true);
                        out.setFloat64(24, performance.now(), true);

                        if (channel.readyState === 'open') {
                            channel.send(pong);
                        }
                    };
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

                    view.setUint8(0, constants.dhwcMagic0);
                    view.setUint8(1, constants.dhwcMagic1);
                    view.setUint8(2, constants.dhwcMagic2);
                    view.setUint8(3, constants.dhwcMagic3);
                    view.setUint8(4, constants.vp9CodecId);
                    view.setUint8(
                        5,
                        chunk.type === 'key' ? constants.flagKey : 0
                    );
                    view.setUint8(6, 0);
                    view.setUint8(7, 1);
                    view.setUint32(8, frameId, true);
                    view.setUint32(12, payload.byteLength, true);
                    view.setFloat64(16, performance.now(), true);
                    packet.set(payload, constants.dhwcHeaderBytes);
                    videoDc.send(packet);
                }
            });

            encoder.configure({
                bitrate: 1_000_000,
                codec: 'vp09.00.41.08',
                framerate: 30,
                height: 180,
                latencyMode: 'realtime',
                width: 320
            });

            await senderPc.setRemoteDescription({ sdp, type: 'offer' });

            const answer = await senderPc.createAnswer();

            await senderPc.setLocalDescription(answer);
            window.__testCast?.deliver(namespace, 'sender-1', {
                requestId: 'wc-answer',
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
                        frameCounter % 2 === 0 ? '#182436' : '#263850';
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                    ctx.fillStyle = '#4ade80';
                    ctx.fillRect((frameCounter * 13) % 280, 30, 40, 120);
                }

                const vf = new VideoFrame(canvas, {
                    timestamp: frameCounter * 33_333
                });

                try {
                    encoder.encode(vf, { keyFrame: frameCounter % 15 === 0 });
                } finally {
                    vf.close();
                }

                frameCounter += 1;
            }, 33);

            Reflect.set(window, '__stopWcSender', () => {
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
                dhppMagic0: DHPP_MAGIC_0,
                dhppMagic1: DHPP_MAGIC_1,
                dhppMagic2: DHPP_MAGIC_2,
                dhppMagic3: DHPP_MAGIC_3,
                dhppPacketBytes: DHPP_PACKET_BYTES,
                dhppPing: DHPP_KIND_PING,
                dhppPong: DHPP_KIND_PONG,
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

    await expect(page.locator('#screen')).toBeHidden({ timeout: 10_000 });
    await expect(
        page.locator('#streamStage > canvas.streamSurface')
    ).toBeVisible({ timeout: 10_000 });
    await expect
        .poll(
            async () =>
                page.evaluate(() => {
                    const canvas = document.querySelector(
                        '#streamStage > canvas.streamSurface'
                    );

                    if (!(canvas instanceof HTMLCanvasElement)) {
                        return null;
                    }

                    return { height: canvas.height, width: canvas.width };
                }),
            { timeout: 10_000 }
        )
        .toEqual({ height: 180, width: 320 });

    await expect
        .poll(
            async () => {
                await page.evaluate((namespace) => {
                    window.__testCast?.deliver(namespace, 'sender-1', {
                        requestId: 'wc-stats',
                        type: 'STREAM_STATS'
                    });
                }, DISH_NAMESPACE);

                const all = await sentMessages(page);
                const latest = [...all]
                    .reverse()
                    .find(
                        (entry) => entry.message['type'] === 'STREAM_METRICS'
                    );
                const metrics = latest?.message['metrics'];

                if (typeof metrics !== 'object' || metrics === null) {
                    return false;
                }

                const decoded: unknown = Reflect.get(metrics, 'framesDecoded');
                const render: unknown = Reflect.get(metrics, 'render');
                const rtt: unknown = Reflect.get(metrics, 'rttMs');

                return (
                    latest?.message['mode'] === 'webcodecs-dc' &&
                    latest.message['state'] === 'connected' &&
                    render === 'webgl2' &&
                    typeof decoded === 'number' &&
                    decoded > 0 &&
                    typeof rtt === 'number'
                );
            },
            { timeout: 15_000 }
        )
        .toBe(true);

    await page.evaluate((namespace) => {
        const stopFn: unknown = Reflect.get(window, '__stopWcSender');

        if (typeof stopFn === 'function') {
            Reflect.apply(stopFn, window, []);
        }

        window.__testCast?.setSenders(['sender-2']);
        window.__testCast?.emit('senderdisconnected', {
            reason: 'unknown',
            senderId: 'sender-1'
        });
        window.__testCast?.deliver(namespace, 'sender-2', {
            requestId: 'stats-after-disconnect',
            type: 'STREAM_STATS'
        });
    }, DISH_NAMESPACE);

    await expect(page.locator('#screen')).toBeVisible();
    await expect(page.locator('#status')).toHaveText('Connection lost');
    await expect(page.locator('#streamStage')).toBeHidden();

    await expect
        .poll(async () => {
            const all = await sentMessages(page);

            return all.some(
                (entry) =>
                    entry.message['type'] === 'STREAM_METRICS' &&
                    entry.message['requestId'] === 'stats-after-disconnect' &&
                    entry.message['state'] === 'idle'
            );
        })
        .toBe(true);

    guards.assertClean();
});

test('streams WebCodecs DC with render auto, unordered video-u, pinned HUD, STREAM_KEYFRAME on timeout and mid-stream 320x180 to 640x360 switch', async ({
    page
}) => {
    const guards = await openReceiver(page);

    await page.evaluate((namespace) => {
        window.__testCast?.setSenders(['sender-1']);
        window.__testCast?.emit('ready', {});
        window.__testCast?.deliver(namespace, 'sender-1', {
            mode: 'webcodecs-dc',
            overlay: 'pinned',
            present: 'immediate',
            render: 'auto',
            requestId: 'wc-v05-start',
            type: 'STREAM_START',
            unorderedVideo: true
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

    const offerMessage = (await sentMessages(page)).find(
        (entry) => entry.message['type'] === 'STREAM_OFFER'
    );
    const offerSdp =
        typeof offerMessage?.message['sdp'] === 'string'
            ? offerMessage.message['sdp']
            : '';
    const sessionId =
        typeof offerMessage?.message['sessionId'] === 'string'
            ? offerMessage.message['sessionId']
            : '';

    expect(offerSdp.length).toBeGreaterThan(0);
    expect(sessionId).toBe('s-1');

    await page.evaluate(
        async ({ constants, namespace, sdp, sid }) => {
            const canvas = document.createElement('canvas');

            canvas.width = 320;
            canvas.height = 180;

            const ctx = canvas.getContext('2d');
            const senderPc = new RTCPeerConnection({ iceServers: [] });
            let forceNextKey = true;
            let stopped = false;
            let videoDc: RTCDataChannel | null = null;
            let videoUDc: RTCDataChannel | null = null;

            const encodePacket = (
                flags: number,
                chunkIdx: number,
                chunkCount: number,
                frameId: number,
                payload: Uint8Array
            ): Uint8Array<ArrayBuffer> => {
                const packet = new Uint8Array(
                    constants.dhwcHeaderBytes + payload.byteLength
                );
                const view = new DataView(packet.buffer);

                view.setUint8(0, constants.dhwcMagic0);
                view.setUint8(1, constants.dhwcMagic1);
                view.setUint8(2, constants.dhwcMagic2);
                view.setUint8(3, constants.dhwcMagic3);
                view.setUint8(4, constants.vp9CodecId);
                view.setUint8(5, flags);
                view.setUint8(6, chunkIdx);
                view.setUint8(7, chunkCount);
                view.setUint32(8, frameId, true);
                view.setUint32(12, payload.byteLength, true);
                view.setFloat64(16, performance.now(), true);
                packet.set(payload, constants.dhwcHeaderBytes);

                return packet;
            };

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

                channel.binaryType = 'arraybuffer';

                if (channel.label === 'video') {
                    videoDc = channel;
                } else if (channel.label === 'video-u') {
                    videoUDc = channel;
                } else if (channel.label === 'clock') {
                    channel.onmessage = (msgEvent): void => {
                        if (!(msgEvent.data instanceof ArrayBuffer)) {
                            return;
                        }

                        const input = new DataView(msgEvent.data);

                        if (
                            msgEvent.data.byteLength <
                                constants.dhppPacketBytes ||
                            input.getUint8(0) !== constants.dhppMagic0 ||
                            input.getUint8(1) !== constants.dhppMagic1 ||
                            input.getUint8(2) !== constants.dhppMagic2 ||
                            input.getUint8(3) !== constants.dhppMagic3 ||
                            input.getUint8(4) !== constants.dhppPing
                        ) {
                            return;
                        }

                        const pong = new Uint8Array(constants.dhppPacketBytes);
                        const out = new DataView(pong.buffer);

                        out.setUint8(0, constants.dhppMagic0);
                        out.setUint8(1, constants.dhppMagic1);
                        out.setUint8(2, constants.dhppMagic2);
                        out.setUint8(3, constants.dhppMagic3);
                        out.setUint8(4, constants.dhppPong);
                        out.setUint32(8, input.getUint32(8, true), true);
                        out.setFloat64(16, input.getFloat64(16, true), true);
                        out.setFloat64(24, performance.now(), true);

                        if (channel.readyState === 'open') {
                            channel.send(pong);
                        }
                    };
                }
            };

            let encodedSeq = 0;
            const encoder = new VideoEncoder({
                error: (): void => undefined,
                output: (chunk): void => {
                    if (stopped) {
                        return;
                    }

                    const isKey = chunk.type === 'key';
                    const target =
                        !isKey && videoUDc?.readyState === 'open'
                            ? videoUDc
                            : videoDc;

                    if (target?.readyState !== 'open') {
                        return;
                    }

                    const payload = new Uint8Array(chunk.byteLength);

                    chunk.copyTo(payload);

                    const frameId = encodedSeq;

                    encodedSeq += 1;
                    target.send(
                        encodePacket(
                            isKey ? constants.flagKey : 0,
                            0,
                            1,
                            frameId,
                            payload
                        )
                    );
                }
            });

            encoder.configure({
                bitrate: 1_000_000,
                codec: 'vp09.00.41.08',
                framerate: 30,
                height: 180,
                latencyMode: 'realtime',
                width: 320
            });

            await senderPc.setRemoteDescription({ sdp, type: 'offer' });

            const answer = await senderPc.createAnswer();

            await senderPc.setLocalDescription(answer);
            window.__testCast?.deliver(namespace, 'sender-1', {
                requestId: 'wc-v05-answer',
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
                    videoUDc?.readyState !== 'open' ||
                    encoder.state !== 'configured'
                ) {
                    return;
                }

                if (ctx !== null) {
                    ctx.fillStyle =
                        frameCounter % 2 === 0 ? '#122030' : '#243a54';
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                    ctx.fillStyle = '#38bdf8';
                    ctx.fillRect(
                        (frameCounter * 17) % Math.max(1, canvas.width - 40),
                        24,
                        40,
                        Math.max(40, canvas.height - 48)
                    );
                }

                const vf = new VideoFrame(canvas, {
                    timestamp: frameCounter * 33_333
                });
                const keyFrame = forceNextKey || frameCounter % 30 === 0;

                forceNextKey = false;

                try {
                    encoder.encode(vf, { keyFrame });
                } finally {
                    vf.close();
                }

                frameCounter += 1;
            }, 33);

            Reflect.set(window, '__sendIncompleteUnordered', () => {
                if (videoUDc?.readyState !== 'open') {
                    return false;
                }

                videoUDc.send(
                    encodePacket(0, 0, 2, 900_000, new Uint8Array([1, 2, 3, 4]))
                );

                return true;
            });

            Reflect.set(window, '__switchResolution640', () => {
                canvas.width = 640;
                canvas.height = 360;
                encoder.configure({
                    bitrate: 2_000_000,
                    codec: 'vp09.00.41.08',
                    framerate: 30,
                    height: 360,
                    latencyMode: 'realtime',
                    width: 640
                });
                forceNextKey = true;
            });

            Reflect.set(window, '__stopV05Sender', () => {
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
                dhppMagic0: DHPP_MAGIC_0,
                dhppMagic1: DHPP_MAGIC_1,
                dhppMagic2: DHPP_MAGIC_2,
                dhppMagic3: DHPP_MAGIC_3,
                dhppPacketBytes: DHPP_PACKET_BYTES,
                dhppPing: DHPP_KIND_PING,
                dhppPong: DHPP_KIND_PONG,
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

    await expect(page.locator('#screen')).toBeHidden({ timeout: 10_000 });
    await expect(
        page.locator('#streamStage > video.streamSurface')
    ).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('#streamOverlay')).toBeVisible({
        timeout: 10_000
    });

    let decodedBeforeSwitch = 0;

    await expect
        .poll(
            async () => {
                await page.evaluate((namespace) => {
                    window.__testCast?.deliver(namespace, 'sender-1', {
                        requestId: 'v05-stats-1',
                        type: 'STREAM_STATS'
                    });
                }, DISH_NAMESPACE);

                const all = await sentMessages(page);
                const latest = [...all]
                    .reverse()
                    .find(
                        (entry) =>
                            entry.message['type'] === 'STREAM_METRICS' &&
                            entry.message['requestId'] === 'v05-stats-1'
                    );
                const metrics = latest?.message['metrics'];

                if (typeof metrics !== 'object' || metrics === null) {
                    return false;
                }

                const decoded: unknown = Reflect.get(metrics, 'framesDecoded');
                const render: unknown = Reflect.get(metrics, 'render');
                const unordered: unknown = Reflect.get(
                    metrics,
                    'unorderedVideo'
                );
                const fw: unknown = Reflect.get(metrics, 'frameWidth');
                const fh: unknown = Reflect.get(metrics, 'frameHeight');
                const playbackDropped: unknown = Reflect.get(
                    metrics,
                    'videoPlaybackDropped'
                );
                const playbackTotal: unknown = Reflect.get(
                    metrics,
                    'videoPlaybackTotal'
                );

                if (typeof decoded === 'number') {
                    decodedBeforeSwitch = decoded;
                }

                return (
                    render === 'mstg' &&
                    unordered === true &&
                    fw === 320 &&
                    fh === 180 &&
                    typeof decoded === 'number' &&
                    decoded > 0 &&
                    typeof playbackDropped === 'number' &&
                    typeof playbackTotal === 'number'
                );
            },
            { timeout: 15_000 }
        )
        .toBe(true);

    await expect(page.locator('#streamOverlay')).toContainText('WC-DC U');
    await expect(page.locator('#streamOverlay')).toContainText('MSTG');
    await expect(page.locator('#streamOverlay')).toContainText('320x180');
    expect(
        await page.locator('#streamOverlay script, #streamOverlay img').count()
    ).toBe(0);

    // Send chunk 0 of a 2-chunk frame on 'video-u' without chunk 1 -> receiver emits STREAM_KEYFRAME.
    const sentIncomplete = await page.evaluate((): boolean => {
        const fn: unknown = Reflect.get(window, '__sendIncompleteUnordered');

        if (typeof fn !== 'function') {
            return false;
        }

        const result: unknown = Reflect.apply(fn, window, []);

        return result === true;
    });

    expect(sentIncomplete).toBe(true);

    await expect
        .poll(
            async () =>
                (await sentMessages(page)).some(
                    (entry) =>
                        entry.senderId === 'sender-1' &&
                        entry.message['type'] === 'STREAM_KEYFRAME' &&
                        entry.message['reason'] === 'reassembly-timeout' &&
                        entry.message['frameId'] === 900_000 &&
                        entry.message['sessionId'] === 's-1'
                ),
            { timeout: 5000 }
        )
        .toBe(true);

    // Reconfigure sender encoder mid-stream from 320x180 -> 640x360 with a new keyframe.
    await page.evaluate(() => {
        const fn: unknown = Reflect.get(window, '__switchResolution640');

        if (typeof fn === 'function') {
            Reflect.apply(fn, window, []);
        }
    });

    await expect
        .poll(
            async () => {
                await page.evaluate((namespace) => {
                    window.__testCast?.deliver(namespace, 'sender-1', {
                        requestId: 'v05-stats-2',
                        type: 'STREAM_STATS'
                    });
                }, DISH_NAMESPACE);

                const all = await sentMessages(page);
                const latest = [...all]
                    .reverse()
                    .find(
                        (entry) =>
                            entry.message['type'] === 'STREAM_METRICS' &&
                            entry.message['requestId'] === 'v05-stats-2'
                    );
                const metrics = latest?.message['metrics'];

                if (typeof metrics !== 'object' || metrics === null) {
                    return false;
                }

                const decoded: unknown = Reflect.get(metrics, 'framesDecoded');
                const fw: unknown = Reflect.get(metrics, 'frameWidth');
                const fh: unknown = Reflect.get(metrics, 'frameHeight');

                return (
                    fw === 640 &&
                    fh === 360 &&
                    typeof decoded === 'number' &&
                    decoded > decodedBeforeSwitch
                );
            },
            { timeout: 15_000 }
        )
        .toBe(true);

    await expect
        .poll(
            async () =>
                page.evaluate(() => {
                    const video = document.querySelector(
                        '#streamStage > video.streamSurface'
                    );

                    if (!(video instanceof HTMLVideoElement)) {
                        return null;
                    }

                    return {
                        height: video.videoHeight,
                        width: video.videoWidth
                    };
                }),
            { timeout: 10_000 }
        )
        .toEqual({ height: 360, width: 640 });
    await expect(page.locator('#streamOverlay')).toContainText('640x360');

    await page.evaluate((namespace) => {
        const stopFn: unknown = Reflect.get(window, '__stopV05Sender');

        if (typeof stopFn === 'function') {
            Reflect.apply(stopFn, window, []);
        }

        window.__testCast?.deliver(namespace, 'sender-1', {
            requestId: 'v05-stop',
            type: 'STREAM_STOP'
        });
    }, DISH_NAMESPACE);

    await expect(page.locator('#streamOverlay')).toBeHidden();
    await expectClosed(page);
    guards.assertClean();
});

test('a video-u of the receiver keeps its order and resends for 80 ms, at both ends', async ({
    page
}) => {
    await page.addInitScript(() => {
        const arrived: number[] = [];
        const ends: RTCDataChannel[] = [];
        const { prototype } = RTCPeerConnection;
        const create: unknown = Reflect.get(prototype, 'createDataChannel');

        window.__videoU = { arrived, ends };

        /**
         * Create a channel as the browser does, and keep hold of 'video-u':
         * the receiver shows its channels to nobody.
         * @param args - Label and options.
         * @returns The channel.
         */
        function createDataChannel(
            this: RTCPeerConnection,
            ...args: unknown[]
        ): unknown {
            const channel: unknown =
                typeof create === 'function'
                    ? Reflect.apply(create, this, args)
                    : undefined;

            if (
                channel instanceof RTCDataChannel &&
                channel.label === 'video-u'
            ) {
                ends.push(channel);
                channel.addEventListener('message', ({ data }) => {
                    if (data instanceof ArrayBuffer) {
                        arrived.push(new DataView(data).getUint32(0));
                    }
                });
            }

            return channel;
        }

        Reflect.set(prototype, 'createDataChannel', createDataChannel);
    });

    const guards = await openReceiver(page);

    await page.evaluate(() => {
        window.__testCast?.setSenders(['sender-1']);
        window.__testCast?.emit('ready', {});
    });
    await deliver(page, 'sender-1', {
        mode: 'webcodecs-dc',
        requestId: 'start',
        type: 'STREAM_START',
        unorderedVideo: true
    });

    const { message: offer } = await replyTo(page, 'start');
    const answer = await page.evaluate(async (sdp) => {
        const pc = new RTCPeerConnection({ iceServers: [] });
        const gathered = new Promise<void>((resolve) => {
            pc.onicecandidate = ({ candidate }): void => {
                if (candidate === null) {
                    resolve();
                }
            };
        });

        pc.ondatachannel = ({ channel }): void => {
            if (channel.label !== 'video-u') {
                return;
            }

            let sent = 0;

            window.__videoU?.ends.push(channel);
            window.setInterval(() => {
                const message = new DataView(new ArrayBuffer(1200));

                message.setUint32(0, sent);
                sent += 1;
                channel.send(message);
            }, 5);
        };
        await pc.setRemoteDescription({ sdp, type: 'offer' });
        await pc.setLocalDescription(await pc.createAnswer());
        await gathered;

        return pc.localDescription?.sdp ?? '';
    }, String(offer['sdp']));

    await deliver(page, 'sender-1', {
        requestId: 'answer',
        sdp: answer,
        sessionId: offer['sessionId'],
        type: 'STREAM_ANSWER'
    });

    const arrived = async (): Promise<number[]> =>
        page.evaluate(() => window.__videoU?.arrived ?? []);

    await expect
        .poll(async () => (await arrived()).length, { timeout: 10_000 })
        .toBeGreaterThan(200);
    expect(
        await page.evaluate(() =>
            window.__videoU?.ends.map(
                ({ maxPacketLifeTime, maxRetransmits, ordered }) => ({
                    maxPacketLifeTime,
                    maxRetransmits,
                    ordered
                })
            )
        )
    ).toEqual([
        { maxPacketLifeTime: 80, maxRetransmits: null, ordered: true },
        { maxPacketLifeTime: 80, maxRetransmits: null, ordered: true }
    ]);

    const numbers = await arrived();

    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
    guards.assertClean();
});
