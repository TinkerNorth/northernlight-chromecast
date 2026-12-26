import type { Page } from '@playwright/test';

/** One ICE candidate as STREAM_ICE carries it. */
export interface SenderCandidate {
    readonly candidate: string;
    readonly sdpMid: string | null;
    readonly sdpMLineIndex: number | null;
}

export interface SenderAnswer {
    readonly sdp: string;
    readonly videoCodec: string;
}

/**
 * Answer a receiver's webrtc-media offer the way a native sender does, from
 * inside a page: one sending video track in H.264 alone when the offer has
 * it, one sending Opus track, every local candidate already in the answer, and
 * a pong for every ping on the meta channel. Nothing here signals: the caller
 * carries the offer, the answer and the candidates.
 * @param page - Page that plays the sender.
 * @param offerSdp - The receiver's offer.
 * @returns The answer SDP and the video codec it settled on.
 */
export async function answerOffer(
    page: Page,
    offerSdp: string
): Promise<SenderAnswer> {
    return page.evaluate(async (sdp) => {
        const canvas = document.createElement('canvas');

        canvas.width = 640;
        canvas.height = 360;

        const ctx = canvas.getContext('2d');
        let frameIndex = 0;
        let drawTimer = 0;
        const draw = (): void => {
            if (ctx !== null) {
                ctx.fillStyle = frameIndex % 2 === 0 ? '#112233' : '#224466';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                ctx.fillStyle = '#00f5d4';
                ctx.fillRect((frameIndex * 11) % 600, 80, 40, 200);
            }
        };
        const show = (picture: 'moving' | 'none' | 'still'): void => {
            window.clearInterval(drawTimer);

            if (picture === 'moving') {
                drawTimer = window.setInterval(() => {
                    frameIndex += 1;
                    draw();
                }, 33);
            } else if (picture === 'still') {
                drawTimer = window.setInterval(draw, 1000);
            }
        };

        draw();
        show('moving');

        const audioContext = new AudioContext({ sampleRate: 48_000 });
        const tone = audioContext.createOscillator();
        const sink = audioContext.createMediaStreamDestination();

        tone.connect(sink);
        tone.start();

        let answeredPings = 0;
        const pc = new RTCPeerConnection({ iceServers: [] });
        const stream = canvas.captureStream(30);

        for (const track of sink.stream.getAudioTracks()) {
            stream.addTrack(track);
        }

        pc.ondatachannel = (event): void => {
            const { channel } = event;

            channel.onmessage = (message): void => {
                if (
                    channel.label !== 'meta' ||
                    typeof message.data !== 'string'
                ) {
                    return;
                }

                const ping: unknown = JSON.parse(message.data);

                if (
                    typeof ping === 'object' &&
                    ping !== null &&
                    Reflect.get(ping, 't') === 'ping'
                ) {
                    const id: unknown = Reflect.get(ping, 'id');
                    const t0: unknown = Reflect.get(ping, 't0');

                    answeredPings += 1;
                    channel.send(
                        JSON.stringify({
                            id,
                            senderNowMs: performance.now(),
                            t: 'pong',
                            t0
                        })
                    );
                }
            };
        };
        await pc.setRemoteDescription({ sdp, type: 'offer' });

        for (const track of stream.getTracks()) {
            pc.addTrack(track, stream);
        }

        for (const transceiver of pc.getTransceivers()) {
            const kind = transceiver.receiver.track.kind;
            const wanted = kind === 'video' ? 'video/H264' : 'audio/opus';
            const only = (
                RTCRtpSender.getCapabilities(kind)?.codecs ?? []
            ).filter((codec) => codec.mimeType === wanted);

            if (only.length > 0 && sdp.includes(wanted.slice(6))) {
                transceiver.setCodecPreferences(only);
            }
        }

        const gathered = new Promise<void>((resolve) => {
            pc.onicecandidate = (event): void => {
                if (event.candidate === null) {
                    resolve();
                }
            };
        });

        await pc.setLocalDescription(await pc.createAnswer());

        for (const { sender } of pc.getTransceivers()) {
            const parameters = sender.getParameters();
            const codec = parameters.codecs.find(({ mimeType }) =>
                ['audio/opus', 'video/H264'].includes(mimeType)
            );

            if (codec !== undefined) {
                await sender.setParameters({
                    ...parameters,
                    encodings: parameters.encodings.map((encoding) => ({
                        ...encoding,
                        codec
                    }))
                });
            }
        }

        await gathered;

        const answer = pc.localDescription?.sdp ?? '';
        const video = answer.slice(answer.indexOf('m=video'));
        const payloadType = /^m=video \d+ \S+ (\d+)/u.exec(video)?.[1] ?? '';
        const videoCodec =
            new RegExp(`^a=rtpmap:${payloadType} ([^/]+)/`, 'mu').exec(
                video
            )?.[1] ?? '';

        Reflect.set(
            window,
            '__addSenderCandidate',
            async (candidate: RTCIceCandidateInit) => {
                await pc.addIceCandidate(candidate);
            }
        );
        Reflect.set(window, '__answeredPings', () => answeredPings);
        Reflect.set(window, '__showPicture', show);
        Reflect.set(window, '__stopSender', () => {
            window.clearInterval(drawTimer);
            pc.close();
            void audioContext.close();
        });

        return { sdp: answer, videoCodec };
    }, offerSdp);
}

/**
 * Hand one of the receiver's candidates to the in-page sender.
 * @param page - Page that plays the sender.
 * @param candidate - Candidate from the receiver's STREAM_ICE.
 */
export async function addSenderCandidate(
    page: Page,
    candidate: SenderCandidate
): Promise<void> {
    await page.evaluate(async (input) => {
        const add: unknown = Reflect.get(window, '__addSenderCandidate');

        if (typeof add === 'function') {
            await Reflect.apply(add, window, [input]);
        }
    }, candidate);
}

/**
 * Count the clock pings the in-page sender got over the meta channel.
 * @param page - Page that plays the sender.
 * @returns Pings answered so far; 0 while the channel is not open.
 */
export async function countAnsweredPings(page: Page): Promise<number> {
    return page.evaluate(() => {
        const count: unknown = Reflect.get(window, '__answeredPings');

        return typeof count === 'function'
            ? Number(Reflect.apply(count, window, []))
            : Number.NaN;
    });
}

/**
 * Choose what the in-page sender's picture does: move at 30 frames a second,
 * stand still and be sent again once a second, or not be sent at all while
 * the connection stays up.
 * @param page - Page that plays the sender.
 * @param picture - What the picture does from now on.
 */
export async function showPicture(
    page: Page,
    picture: 'moving' | 'none' | 'still'
): Promise<void> {
    await page.evaluate((next) => {
        const show: unknown = Reflect.get(window, '__showPicture');

        if (typeof show === 'function') {
            Reflect.apply(show, window, [next]);
        }
    }, picture);
}

/**
 * Close the in-page sender's connection and stop its picture and sound.
 * @param page - Page that plays the sender.
 */
export async function stopSender(page: Page): Promise<void> {
    await page.evaluate(() => {
        const stop: unknown = Reflect.get(window, '__stopSender');

        if (typeof stop === 'function') {
            Reflect.apply(stop, window, []);
        }
    });
}

/**
 * Read the candidate a STREAM_ICE message from the receiver carries.
 * @param message - Message from the receiver.
 * @returns The candidate, or null for any other message and the end marker.
 */
export function readCandidate(
    message: Readonly<Record<string, unknown>>
): SenderCandidate | null {
    const { candidate, sdpMid, sdpMLineIndex, type } = message;

    if (type !== 'STREAM_ICE' || typeof candidate !== 'string') {
        return null;
    }

    return {
        candidate,
        sdpMid: typeof sdpMid === 'string' ? sdpMid : null,
        sdpMLineIndex: typeof sdpMLineIndex === 'number' ? sdpMLineIndex : null
    };
}
