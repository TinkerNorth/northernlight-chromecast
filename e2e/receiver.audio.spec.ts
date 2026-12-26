import { expect, test, type Page } from '@playwright/test';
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
    DHWA_CODEC_ID,
    DHWA_FLAG,
    DHWA_HEADER_BYTES,
    DHWA_MAGIC_0,
    DHWA_MAGIC_1,
    DHWA_MAGIC_2,
    DHWA_MAGIC_3
} from '../src/domain/dhwa';
import {
    DHWC_CODEC_ID,
    DHWC_FLAG,
    DHWC_HEADER_BYTES,
    DHWC_MAGIC_0,
    DHWC_MAGIC_1,
    DHWC_MAGIC_2,
    DHWC_MAGIC_3
} from '../src/domain/dhwc';
import {
    DISH_NAMESPACE,
    type ResolvedAudioRenderMode,
    type WebCodecsAudioRenderMode
} from '../src/domain/protocol';
import {
    openReceiver,
    sentMessages,
    useReceiverServer,
    expectClosed
} from './receiver.helpers';

useReceiverServer();

/**
 * Run a full real-Chromium WebCodecs-over-DataChannel loopback session with
 * live VP9 video (DHWC) and live Opus stereo audio (DHWA) over the unordered
 * 'audio' DataChannel, verifying decoded audio metrics and clean teardown.
 * @param page - Playwright page.
 * @param requestedAudioRender - Requested audioRender option on STREAM_START.
 * @param expectedAudioRender - Expected resolved audioRender reported in STREAM_METRICS.
 */
async function verifyWebCodecsAudioLoopback(
    page: Page,
    requestedAudioRender: WebCodecsAudioRenderMode,
    expectedAudioRender: ResolvedAudioRenderMode
): Promise<void> {
    const guards = await openReceiver(page);

    await page.evaluate(
        ({ audioRender, namespace }) => {
            window.__testCast?.setSenders(['sender-1']);
            window.__testCast?.emit('ready', {});
            window.__testCast?.deliver(namespace, 'sender-1', {
                audio: true,
                audioRender,
                mode: 'webcodecs-dc',
                present: 'immediate',
                render: '2d',
                requestId: `wc-audio-${audioRender}`,
                type: 'STREAM_START'
            });
        },
        {
            audioRender: requestedAudioRender,
            namespace: DISH_NAMESPACE
        }
    );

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
            let audioDc: RTCDataChannel | null = null;
            let stopped = false;
            let videoDc: RTCDataChannel | null = null;

            const buildDhwa = (
                flags: number,
                frameId: number,
                hostCaptureMs: number,
                payload: Uint8Array
            ): Uint8Array<ArrayBuffer> => {
                const packet = new Uint8Array(
                    constants.dhwaHeaderBytes + payload.byteLength
                );
                const view = new DataView(packet.buffer);

                view.setUint8(0, constants.dhwaMagic0);
                view.setUint8(1, constants.dhwaMagic1);
                view.setUint8(2, constants.dhwaMagic2);
                view.setUint8(3, constants.dhwaMagic3);
                view.setUint8(4, constants.opusCodecId);
                view.setUint8(5, flags);
                view.setUint8(6, 2);
                view.setUint8(7, 0);
                view.setUint16(8, 48_000, true);
                view.setUint16(10, payload.byteLength, true);
                view.setUint32(12, frameId, true);
                view.setFloat64(16, hostCaptureMs, true);
                packet.set(payload, constants.dhwaHeaderBytes);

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
                } else if (channel.label === 'audio') {
                    audioDc = channel;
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

            let encodedVideoSeq = 0;
            const videoEncoder = new VideoEncoder({
                error: (): void => undefined,
                output: (chunk): void => {
                    if (stopped || videoDc?.readyState !== 'open') {
                        return;
                    }

                    const payload = new Uint8Array(chunk.byteLength);

                    chunk.copyTo(payload);

                    const frameId = encodedVideoSeq;

                    encodedVideoSeq += 1;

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

            videoEncoder.configure({
                bitrate: 1_000_000,
                codec: 'vp09.00.41.08',
                framerate: 30,
                height: 180,
                latencyMode: 'realtime',
                width: 320
            });

            let encodedAudioSeq = 0;
            let sentAudioDesc = false;
            const audioEncoder = new AudioEncoder({
                error: (): void => undefined,
                output: (chunk, metadata): void => {
                    if (stopped || audioDc?.readyState !== 'open') {
                        return;
                    }

                    const desc = metadata?.decoderConfig?.description;

                    if (!sentAudioDesc && desc !== undefined) {
                        let descBytes: Uint8Array | null = null;

                        if (desc instanceof ArrayBuffer) {
                            descBytes = new Uint8Array(desc);
                        } else if (ArrayBuffer.isView(desc)) {
                            descBytes = new Uint8Array(
                                desc.buffer,
                                desc.byteOffset,
                                desc.byteLength
                            );
                        }

                        if (descBytes !== null && descBytes.byteLength > 0) {
                            sentAudioDesc = true;
                            audioDc.send(
                                buildDhwa(
                                    constants.dhwaFlagDesc,
                                    0,
                                    performance.now(),
                                    descBytes
                                )
                            );
                        }
                    }

                    const payload = new Uint8Array(chunk.byteLength);

                    chunk.copyTo(payload);

                    const frameId = encodedAudioSeq;

                    encodedAudioSeq += 1;
                    audioDc.send(
                        buildDhwa(
                            chunk.type === 'key' ? constants.dhwaFlagKey : 0,
                            frameId,
                            performance.now(),
                            payload
                        )
                    );
                }
            });

            audioEncoder.configure({
                bitrate: 128_000,
                codec: 'opus',
                numberOfChannels: 2,
                sampleRate: 48_000
            });

            await senderPc.setRemoteDescription({ sdp, type: 'offer' });

            const answer = await senderPc.createAnswer();

            await senderPc.setLocalDescription(answer);
            window.__testCast?.deliver(namespace, 'sender-1', {
                requestId: 'wc-audio-answer',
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

            let videoCounter = 0;
            const videoTimer = window.setInterval(() => {
                if (
                    stopped ||
                    videoDc?.readyState !== 'open' ||
                    videoEncoder.state !== 'configured'
                ) {
                    return;
                }

                if (ctx !== null) {
                    ctx.fillStyle =
                        videoCounter % 2 === 0 ? '#182436' : '#263850';
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                    ctx.fillStyle = '#38bdf8';
                    ctx.fillRect((videoCounter * 13) % 280, 30, 40, 120);
                }

                const vf = new VideoFrame(canvas, {
                    timestamp: videoCounter * 33_333
                });

                try {
                    videoEncoder.encode(vf, {
                        keyFrame: videoCounter % 15 === 0
                    });
                } finally {
                    vf.close();
                }

                videoCounter += 1;
            }, 33);

            let audioCounter = 0;
            const audioTimer = window.setInterval(() => {
                if (
                    stopped ||
                    audioDc?.readyState !== 'open' ||
                    audioEncoder.state !== 'configured'
                ) {
                    return;
                }

                const framesPerChunk = 960;
                const samples = new Float32Array(framesPerChunk * 2);

                for (let idx = 0; idx < framesPerChunk; idx += 1) {
                    const sample =
                        Math.sin(
                            (2 *
                                Math.PI *
                                440 *
                                (audioCounter * framesPerChunk + idx)) /
                                48_000
                        ) * 0.1;

                    samples[idx] = sample;
                    samples[framesPerChunk + idx] = sample;
                }

                const audioData = new AudioData({
                    data: samples,
                    format: 'f32-planar',
                    numberOfChannels: 2,
                    numberOfFrames: framesPerChunk,
                    sampleRate: 48_000,
                    timestamp: audioCounter * 20_000
                });

                try {
                    audioEncoder.encode(audioData);
                } finally {
                    audioData.close();
                }

                audioCounter += 1;
            }, 20);

            Reflect.set(window, '__stopWcAudioSender', () => {
                stopped = true;
                window.clearInterval(videoTimer);
                window.clearInterval(audioTimer);
                window.clearInterval(icePump);

                if (videoEncoder.state !== 'closed') {
                    videoEncoder.close();
                }

                if (audioEncoder.state !== 'closed') {
                    audioEncoder.close();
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
                dhwaFlagDesc: DHWA_FLAG.DESC,
                dhwaFlagKey: DHWA_FLAG.KEY,
                dhwaHeaderBytes: DHWA_HEADER_BYTES,
                dhwaMagic0: DHWA_MAGIC_0,
                dhwaMagic1: DHWA_MAGIC_1,
                dhwaMagic2: DHWA_MAGIC_2,
                dhwaMagic3: DHWA_MAGIC_3,
                dhwcHeaderBytes: DHWC_HEADER_BYTES,
                dhwcMagic0: DHWC_MAGIC_0,
                dhwcMagic1: DHWC_MAGIC_1,
                dhwcMagic2: DHWC_MAGIC_2,
                dhwcMagic3: DHWC_MAGIC_3,
                flagKey: DHWC_FLAG.KEY,
                opusCodecId: DHWA_CODEC_ID.OPUS,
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
            async () => {
                await page.evaluate((namespace) => {
                    window.__testCast?.deliver(namespace, 'sender-1', {
                        requestId: 'wc-audio-stats',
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

                const audioFrames: unknown = Reflect.get(
                    metrics,
                    'audioFramesDecoded'
                );
                const audioCodec: unknown = Reflect.get(metrics, 'audioCodec');
                const audioChannels: unknown = Reflect.get(
                    metrics,
                    'audioChannels'
                );
                const audioRender: unknown = Reflect.get(
                    metrics,
                    'audioRender'
                );
                const audioError: unknown = Reflect.get(metrics, 'audioError');

                return (
                    latest?.message['mode'] === 'webcodecs-dc' &&
                    latest.message['state'] === 'connected' &&
                    typeof audioFrames === 'number' &&
                    audioFrames > 0 &&
                    audioCodec === 'opus' &&
                    audioChannels === 2 &&
                    audioRender === expectedAudioRender &&
                    audioError === null
                );
            },
            { timeout: 15_000 }
        )
        .toBe(true);

    await page.evaluate((namespace) => {
        const stopFn: unknown = Reflect.get(window, '__stopWcAudioSender');

        if (typeof stopFn === 'function') {
            Reflect.apply(stopFn, window, []);
        }

        window.__testCast?.deliver(namespace, 'sender-1', {
            requestId: 'wc-audio-stop',
            type: 'STREAM_STOP'
        });
    }, DISH_NAMESPACE);

    await expectClosed(page);
    guards.assertClean();
}

test('streams live WebCodecs Opus audio (DHWA) over loopback DataChannel with audioRender auto resolving to mstg', async ({
    page
}) => {
    await verifyWebCodecsAudioLoopback(page, 'auto', 'mstg');
});

test('streams live WebCodecs Opus audio (DHWA) over loopback DataChannel with audioRender webaudio', async ({
    page
}) => {
    await verifyWebCodecsAudioLoopback(page, 'webaudio', 'webaudio');
});
