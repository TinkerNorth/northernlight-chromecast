import { expect, test } from '@playwright/test';
import {
    DHWA_CODEC_ID,
    DHWA_FLAG,
    DHWA_HEADER_BYTES,
    DHWA_MAGIC_0,
    DHWA_MAGIC_1,
    DHWA_MAGIC_2,
    DHWA_MAGIC_3
} from '../src/domain/dhwa';
import { DISH_NAMESPACE } from '../src/domain/protocol';
import {
    openReceiver,
    sentMessages,
    useReceiverServer,
    expectClosed
} from './receiver.helpers';

useReceiverServer();

test('streams live WebRTC Media over loopback PeerConnection, enforces ownership, reports STREAM_METRICS and closes on STREAM_STOP', async ({
    page
}) => {
    const guards = await openReceiver(page);

    await page.evaluate((namespace) => {
        window.__testCast?.setSenders(['sender-1', 'sender-2']);
        window.__testCast?.emit('ready', {});
        window.__testCast?.deliver(namespace, 'sender-1', {
            audio: false,
            hintMs: 0,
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
        async ({ namespace, sdp, sid }) => {
            const canvas = document.createElement('canvas');

            canvas.width = 320;
            canvas.height = 180;

            const ctx = canvas.getContext('2d');
            let frameIndex = 0;
            let metaChannel: RTCDataChannel | null = null;
            const drawTick = (): void => {
                if (ctx !== null) {
                    ctx.fillStyle =
                        frameIndex % 2 === 0 ? '#112233' : '#224466';
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                    ctx.fillStyle = '#00f5d4';
                    ctx.fillRect((frameIndex * 11) % 280, 40, 40, 100);
                }

                const drawMs = performance.now();

                if (metaChannel?.readyState === 'open') {
                    metaChannel.send(
                        JSON.stringify({
                            drawMs,
                            frameIdx: frameIndex,
                            rtpTs: null,
                            t: 'frame'
                        })
                    );
                }

                frameIndex += 1;
            };

            drawTick();

            const drawTimer = window.setInterval(drawTick, 33);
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
                if (event.channel.label !== 'meta') {
                    return;
                }

                metaChannel = event.channel;
                metaChannel.onmessage = (msgEvent): void => {
                    if (typeof msgEvent.data !== 'string') {
                        return;
                    }

                    const parsed: unknown = JSON.parse(msgEvent.data);

                    if (
                        typeof parsed === 'object' &&
                        parsed !== null &&
                        Reflect.get(parsed, 't') === 'ping'
                    ) {
                        const pingId: unknown = Reflect.get(parsed, 'id');
                        const pingT0: unknown = Reflect.get(parsed, 't0');

                        metaChannel?.send(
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

            for (const track of stream.getVideoTracks()) {
                senderPc.addTrack(track, stream);
            }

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

            Reflect.set(window, '__stopMediaSender', () => {
                window.clearInterval(drawTimer);
                window.clearInterval(icePump);

                for (const track of stream.getTracks()) {
                    track.stop();
                }

                senderPc.close();
            });
        },
        { namespace: DISH_NAMESPACE, sdp: offerSdp, sid: sessionId }
    );

    await expect(page.locator('#screen')).toBeHidden({ timeout: 10_000 });
    await expect(
        page.locator('#streamStage > video.streamSurface')
    ).toBeVisible({ timeout: 10_000 });

    await expect
        .poll(
            async () => {
                await page.evaluate((namespace) => {
                    window.__testCast?.deliver(namespace, 'sender-1', {
                        requestId: 'media-stats',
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
                const rtt: unknown = Reflect.get(metrics, 'rttMs');
                const hasTelemetryKeys =
                    'e2eP95Ms' in metrics &&
                    'e2eMinMs' in metrics &&
                    'presE2eP50Ms' in metrics &&
                    'audioPlayoutDelayMs' in metrics &&
                    'audioJbMinDelayMs' in metrics &&
                    'audioPacketsReceived' in metrics &&
                    'audioPacketsLost' in metrics &&
                    'audioConcealedSamples' in metrics;

                return (
                    latest?.message['state'] === 'connected' &&
                    typeof decoded === 'number' &&
                    decoded > 0 &&
                    typeof rtt === 'number' &&
                    hasTelemetryKeys
                );
            },
            { timeout: 15_000 }
        )
        .toBe(true);

    await page.evaluate((namespace) => {
        window.__testCast?.deliver(namespace, 'sender-1', {
            requestId: 'media-sync',
            type: 'STREAM_SYNC_DELAY',
            videoSyncDelayMs: 40
        });
        window.__testCast?.deliver(namespace, 'sender-2', {
            mode: 'webrtc-media',
            requestId: 'hijack-attempt',
            type: 'STREAM_START'
        });
        window.__testCast?.deliver(namespace, 'sender-1', {
            requestId: 'media-stop',
            type: 'STREAM_STOP'
        });

        const stopFn: unknown = Reflect.get(window, '__stopMediaSender');

        if (typeof stopFn === 'function') {
            Reflect.apply(stopFn, window, []);
        }
    }, DISH_NAMESPACE);

    const finalMessages = await sentMessages(page);

    expect(
        finalMessages.some(
            (entry) =>
                entry.senderId === 'sender-1' &&
                entry.message['type'] === 'STREAM_ACK' &&
                entry.message['requestId'] === 'media-sync'
        )
    ).toBe(true);

    expect(
        finalMessages.some(
            (entry) =>
                entry.senderId === 'sender-2' &&
                entry.message['type'] === 'ERROR' &&
                entry.message['requestId'] === 'hijack-attempt'
        )
    ).toBe(true);
    expect(
        finalMessages.some(
            (entry) =>
                entry.senderId === 'sender-1' &&
                entry.message['type'] === 'STATUS' &&
                entry.message['phase'] === 'ready' &&
                entry.message['requestId'] === 'media-stop'
        )
    ).toBe(true);
    await expectClosed(page);
    guards.assertClean();
});

test('streams hybrid webrtc-media video with dcAudio Opus DHWA over unordered audio DC, pinned HUD and live STREAM_SYNC_DELAY', async ({
    page
}) => {
    const guards = await openReceiver(page);

    await page.evaluate((namespace) => {
        window.__testCast?.setSenders(['sender-1']);
        window.__testCast?.emit('ready', {});
        window.__testCast?.deliver(namespace, 'sender-1', {
            audio: true,
            audioRender: 'auto',
            dcAudio: true,
            hintMs: 0,
            mode: 'webrtc-media',
            overlay: 'pinned',
            requestId: 'hybrid-start',
            type: 'STREAM_START',
            videoSyncDelayMs: 30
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
            let frameIndex = 0;
            let audioDc: RTCDataChannel | null = null;
            let stopped = false;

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

            const drawTick = (): void => {
                if (ctx !== null) {
                    ctx.fillStyle =
                        frameIndex % 2 === 0 ? '#112233' : '#224466';
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                    ctx.fillStyle = '#00f5d4';
                    ctx.fillRect((frameIndex * 11) % 280, 40, 40, 100);
                }

                frameIndex += 1;
            };

            drawTick();

            const drawTimer = window.setInterval(drawTick, 33);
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
                if (event.channel.label === 'audio') {
                    event.channel.binaryType = 'arraybuffer';
                    audioDc = event.channel;
                } else if (event.channel.label === 'meta') {
                    event.channel.onmessage = (msgEvent): void => {
                        if (typeof msgEvent.data !== 'string') {
                            return;
                        }

                        const parsed: unknown = JSON.parse(msgEvent.data);

                        if (
                            typeof parsed === 'object' &&
                            parsed !== null &&
                            Reflect.get(parsed, 't') === 'ping'
                        ) {
                            const pingId: unknown = Reflect.get(parsed, 'id');
                            const pingT0: unknown = Reflect.get(parsed, 't0');

                            event.channel.send(
                                JSON.stringify({
                                    id: pingId,
                                    senderNowMs: performance.now(),
                                    t: 'pong',
                                    t0: pingT0
                                })
                            );
                        }
                    };
                }
            };

            let encodedAudioSeq = 0;
            const audioEncoder = new AudioEncoder({
                error: (): void => undefined,
                output: (chunk): void => {
                    if (stopped || audioDc?.readyState !== 'open') {
                        return;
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

            for (const track of stream.getVideoTracks()) {
                senderPc.addTrack(track, stream);
            }

            const answer = await senderPc.createAnswer();

            await senderPc.setLocalDescription(answer);
            window.__testCast?.deliver(namespace, 'sender-1', {
                requestId: 'hybrid-answer',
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

            Reflect.set(window, '__stopHybridSender', () => {
                stopped = true;
                window.clearInterval(drawTimer);
                window.clearInterval(audioTimer);
                window.clearInterval(icePump);

                if (audioEncoder.state !== 'closed') {
                    audioEncoder.close();
                }

                for (const track of stream.getTracks()) {
                    track.stop();
                }

                senderPc.close();
            });
        },
        {
            constants: {
                dhwaFlagKey: DHWA_FLAG.KEY,
                dhwaHeaderBytes: DHWA_HEADER_BYTES,
                dhwaMagic0: DHWA_MAGIC_0,
                dhwaMagic1: DHWA_MAGIC_1,
                dhwaMagic2: DHWA_MAGIC_2,
                dhwaMagic3: DHWA_MAGIC_3,
                opusCodecId: DHWA_CODEC_ID.OPUS
            },
            namespace: DISH_NAMESPACE,
            sdp: offerSdp,
            sid: sessionId
        }
    );

    await expect(page.locator('#screen')).toBeHidden({ timeout: 10_000 });
    await expect(page.locator('#streamOverlay')).toBeVisible({
        timeout: 10_000
    });

    await expect
        .poll(
            async () => {
                await page.evaluate((namespace) => {
                    window.__testCast?.deliver(namespace, 'sender-1', {
                        requestId: 'hybrid-stats',
                        type: 'STREAM_STATS'
                    });
                }, DISH_NAMESPACE);

                const all = await sentMessages(page);
                const latest = [...all]
                    .reverse()
                    .find(
                        (entry) =>
                            entry.message['type'] === 'STREAM_METRICS' &&
                            entry.message['requestId'] === 'hybrid-stats'
                    );
                const metrics = latest?.message['metrics'];

                if (typeof metrics !== 'object' || metrics === null) {
                    return false;
                }

                const videoDecoded: unknown = Reflect.get(
                    metrics,
                    'framesDecoded'
                );
                const audioFrames: unknown = Reflect.get(
                    metrics,
                    'audioFramesDecoded'
                );
                const audioCodec: unknown = Reflect.get(metrics, 'audioCodec');
                const audioRender: unknown = Reflect.get(
                    metrics,
                    'audioRender'
                );

                return (
                    latest?.message['mode'] === 'webrtc-media' &&
                    latest.message['state'] === 'connected' &&
                    typeof videoDecoded === 'number' &&
                    videoDecoded > 0 &&
                    typeof audioFrames === 'number' &&
                    audioFrames > 0 &&
                    audioCodec === 'opus' &&
                    audioRender === 'mstg'
                );
            },
            { timeout: 15_000 }
        )
        .toBe(true);

    await expect(page.locator('#streamOverlay')).toContainText('WEBRTC');
    await expect(page.locator('#streamOverlay')).toContainText('OPUS 2.0');
    await expect(page.locator('#streamOverlay')).toContainText('MSTG');

    await page.evaluate((namespace) => {
        window.__testCast?.deliver(namespace, 'sender-1', {
            requestId: 'hybrid-sync',
            type: 'STREAM_SYNC_DELAY',
            videoSyncDelayMs: 60
        });

        const stopFn: unknown = Reflect.get(window, '__stopHybridSender');

        if (typeof stopFn === 'function') {
            Reflect.apply(stopFn, window, []);
        }

        window.__testCast?.deliver(namespace, 'sender-1', {
            requestId: 'hybrid-stop',
            type: 'STREAM_STOP'
        });
    }, DISH_NAMESPACE);

    const finalMessages = await sentMessages(page);

    expect(
        finalMessages.some(
            (entry) =>
                entry.senderId === 'sender-1' &&
                entry.message['type'] === 'STREAM_ACK' &&
                entry.message['requestId'] === 'hybrid-sync'
        )
    ).toBe(true);
    await expectClosed(page);
    guards.assertClean();
});
