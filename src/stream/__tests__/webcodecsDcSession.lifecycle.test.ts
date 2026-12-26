import { describe, expect, test } from 'vitest';
import { DHWC_CODEC_ID, DHWC_FLAG, encodeDhwcChunk } from '../../domain/dhwc';
import {
    createFakeStage,
    createFakeStreamEnv,
    createFakeWebGl2
} from '../../test/fakeStreamScope';
import { startWebCodecsDcSession } from '../webcodecsDcSession';
import {
    dcRequest,
    flush,
    ThrowingPeerConnection,
    ThrowingVideoDecoder
} from './webcodecsDcSession.helpers';

describe('startWebCodecsDcSession', () => {
    test('rejects when RTCPeerConnection, VideoDecoder, EncodedVideoChunk or renderer is unavailable', async () => {
        const stage = createFakeStage();
        const baseRequest = {
            audio: false,
            audioRender: 'auto' as const,
            dcAudio: false,
            frameKeepalive: false,
            hintMs: null,
            mode: 'webcodecs-dc' as const,
            onHealth: (): void => undefined,
            onIceCandidate: (): void => undefined,
            onKeyframeRequest: (): void => undefined,
            onRendering: (): void => undefined,
            present: 'immediate' as const,
            render: '2d' as const,
            sessionId: 's-1',
            unorderedVideo: false,
            videoSyncDelayMs: 0
        };

        await expect(
            startWebCodecsDcSession(
                createFakeStreamEnv({ noPeerConnection: true }).scope,
                stage.port,
                baseRequest
            )
        ).rejects.toMatchObject({
            message: 'WebRTC is not supported on this device',
            name: 'NotSupportedError'
        });

        await expect(
            startWebCodecsDcSession(
                createFakeStreamEnv({ noVideoDecoder: true }).scope,
                stage.port,
                baseRequest
            )
        ).rejects.toMatchObject({
            message: 'VideoDecoder is not supported on this device',
            name: 'NotSupportedError'
        });

        await expect(
            startWebCodecsDcSession(
                createFakeStreamEnv({ noEncodedVideoChunk: true }).scope,
                stage.port,
                baseRequest
            )
        ).rejects.toMatchObject({
            message: 'VideoDecoder is not supported on this device',
            name: 'NotSupportedError'
        });

        await expect(
            startWebCodecsDcSession(createFakeStreamEnv().scope, stage.port, {
                ...baseRequest,
                render: 'video'
            })
        ).rejects.toMatchObject({
            message: 'Unsupported WebCodecs renderer: video',
            name: 'NotSupportedError'
        });
    });

    test('releases the renderer, audio pipeline and decoder when a setup step throws after the renderer exists', async () => {
        const decoderEnv = createFakeStreamEnv();
        const decoderStage = createFakeStage();

        await expect(
            startWebCodecsDcSession(
                { ...decoderEnv.scope, VideoDecoder: ThrowingVideoDecoder },
                decoderStage.port,
                dcRequest({ audio: true, audioRender: 'webaudio' })
            )
        ).rejects.toThrow('VideoDecoder construction failed');
        expect(decoderStage.surfaceUnmounts()).toBe(1);
        expect(decoderEnv.audioContexts[0]?.closeCalls()).toBe(1);

        const pcEnv = createFakeStreamEnv();
        const pcStage = createFakeStage();

        await expect(
            startWebCodecsDcSession(
                { ...pcEnv.scope, RTCPeerConnection: ThrowingPeerConnection },
                pcStage.port,
                dcRequest()
            )
        ).rejects.toThrow('RTCPeerConnection construction failed');
        expect(pcEnv.decoders[0]?.closedCount()).toBe(1);
        expect(pcStage.surfaceUnmounts()).toBe(1);

        const dcEnv = createFakeStreamEnv({
            pcOptions: {
                createDataChannelThrows: new Error('too many channels')
            }
        });
        const dcStage = createFakeStage();

        await expect(
            startWebCodecsDcSession(dcEnv.scope, dcStage.port, dcRequest())
        ).rejects.toThrow('too many channels');
        expect(dcEnv.pcs[0]?.closed()).toBe(true);
        expect(dcEnv.decoders[0]?.closedCount()).toBe(1);
        expect(dcStage.surfaceUnmounts()).toBe(1);
    });
    test('handles offer failure, unsupported decoder configs and stop during async configure', async () => {
        const offerFailEnv = createFakeStreamEnv({
            pcOptions: { offerThrows: new Error('sdp failed') }
        });
        const stage = createFakeStage();

        await expect(
            startWebCodecsDcSession(offerFailEnv.scope, stage.port, {
                audio: false,
                audioRender: 'auto',
                dcAudio: false,
                frameKeepalive: false,
                hintMs: null,
                mode: 'webcodecs-dc',
                onHealth: () => undefined,
                onIceCandidate: () => undefined,
                onKeyframeRequest: () => undefined,
                onRendering: () => undefined,
                present: 'immediate',
                render: '2d',
                sessionId: 's-offer-fail',
                unorderedVideo: false,
                videoSyncDelayMs: 0
            })
        ).rejects.toThrow('sdp failed');
        expect(offerFailEnv.decoders[0]?.closedCount()).toBe(1);

        const supportHolder: {
            resolve: ((v: { supported: boolean }) => void) | null;
        } = { resolve: null };
        const stopMidConfigEnv = createFakeStreamEnv({
            isConfigSupported: async () =>
                new Promise((resolve) => {
                    supportHolder.resolve = resolve;
                })
        });
        const stopMid = await startWebCodecsDcSession(
            stopMidConfigEnv.scope,
            stage.port,
            {
                audio: false,
                audioRender: 'auto',
                dcAudio: false,
                frameKeepalive: false,
                hintMs: null,
                mode: 'webcodecs-dc',
                onHealth: () => undefined,
                onIceCandidate: () => undefined,
                onKeyframeRequest: () => undefined,
                onRendering: () => undefined,
                present: 'immediate',
                render: '2d',
                sessionId: 's-mid',
                unorderedVideo: false,
                videoSyncDelayMs: 0
            }
        );
        const videoDc = stopMidConfigEnv.pcs[0]?.channels.find(
            (ch) => ch.label === 'video'
        );

        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_ANNEXB,
                    flags: DHWC_FLAG.KEY,
                    frameId: 1,
                    hostDrawMs: 1
                },
                new Uint8Array([1])
            )
        );
        stopMid.session.stop();
        supportHolder.resolve?.({ supported: true });
        await flush();

        const unsupportedEnv = createFakeStreamEnv({
            isConfigSupported: async () => Promise.resolve({ supported: false })
        });
        const unsup = await startWebCodecsDcSession(
            unsupportedEnv.scope,
            stage.port,
            {
                audio: false,
                audioRender: 'auto',
                dcAudio: false,
                frameKeepalive: false,
                hintMs: null,
                mode: 'webcodecs-dc',
                onHealth: () => undefined,
                onIceCandidate: () => undefined,
                onKeyframeRequest: () => undefined,
                onRendering: () => undefined,
                present: 'immediate',
                render: '2d',
                sessionId: 's-unsup',
                unorderedVideo: false,
                videoSyncDelayMs: 0
            }
        );

        unsupportedEnv.pcs[0]?.channels
            .find((ch) => ch.label === 'video')
            ?.emitMessage(
                encodeDhwcChunk(
                    {
                        chunkCount: 1,
                        chunkIdx: 0,
                        codec: DHWC_CODEC_ID.VP9,
                        flags: DHWC_FLAG.KEY,
                        frameId: 1,
                        hostDrawMs: 1
                    },
                    new Uint8Array([1])
                )
            );
        await flush();
        expect(unsupportedEnv.decoders[0]?.configs).toEqual([]);
        expect((await unsup.session.getMetrics()).metrics).toMatchObject({
            codec: null
        });
        unsupportedEnv.decoders[0]?.setState('closed');
        unsup.session.stop();
    });

    test.each(['auto', 'mstg', 'webgl2', '2d'] as const)(
        'does not call or await navigator.gpu.requestAdapter on STREAM_START when render is %s',
        async (render) => {
            let adapterCalls = 0;
            const glBundle = createFakeWebGl2();
            const env = createFakeStreamEnv({
                gpu: {
                    getPreferredCanvasFormat: () => 'bgra8unorm',
                    requestAdapter: async (): Promise<never> => {
                        adapterCalls += 1;

                        return new Promise<never>(() => {
                            // Intentionally pending to catch any blocking await.
                        });
                    }
                }
            });
            const stage = createFakeStage({
                canvasContext: (id) => {
                    if (id === 'webgl2') {
                        return glBundle.gl;
                    }

                    return id === '2d'
                        ? { drawImage: (): void => undefined }
                        : null;
                }
            });
            const waitTick = async (): Promise<'stalled'> => {
                await flush();

                return 'stalled';
            };
            const result = await Promise.race([
                startWebCodecsDcSession(
                    env.scope,
                    stage.port,
                    dcRequest({ render })
                ),
                waitTick()
            ]);

            expect(adapterCalls).toBe(0);
            expect(result).not.toBe('stalled');

            if (result !== 'stalled') {
                expect(result.offer.sdp.length).toBeGreaterThan(0);
                expect(
                    (await result.session.getMetrics()).metrics
                ).toMatchObject({ webgpuAdapter: null });
                result.session.stop();
            }
        }
    );

    test('reports start-failed or unsupported immediately when mstg video.play() rejects, and ignores rejections after stop', async () => {
        const autoplayReports: string[] = [];
        const autoplayEnv = createFakeStreamEnv();
        const autoplayStage = createFakeStage({
            play: async () =>
                Promise.reject(
                    Object.assign(new Error('autoplay blocked'), {
                        name: 'NotAllowedError'
                    })
                )
        });
        const autoplaySession = await startWebCodecsDcSession(
            autoplayEnv.scope,
            autoplayStage.port,
            dcRequest({
                onHealth: (health) => {
                    autoplayReports.push(health);
                },
                render: 'mstg'
            })
        );

        await flush();
        expect(autoplayReports).toEqual(['start-failed']);
        autoplaySession.session.stop();

        const unsupReports: string[] = [];
        const unsupEnv = createFakeStreamEnv();
        const unsupStage = createFakeStage({
            play: async () =>
                Promise.reject(
                    Object.assign(new Error('video unsupported'), {
                        name: 'NotSupportedError'
                    })
                )
        });
        const unsupSession = await startWebCodecsDcSession(
            unsupEnv.scope,
            unsupStage.port,
            dcRequest({
                onHealth: (health) => {
                    unsupReports.push(health);
                },
                render: 'mstg'
            })
        );

        await flush();
        expect(unsupReports).toEqual(['unsupported']);
        unsupSession.session.stop();

        const rejectHolder: { reject: ((reason: unknown) => void) | null } = {
            reject: null
        };
        const stoppedReports: string[] = [];
        const stoppedEnv = createFakeStreamEnv();
        const stoppedStage = createFakeStage({
            play: async () =>
                new Promise<void>((_resolve, reject) => {
                    rejectHolder.reject = reject;
                })
        });
        const stoppedSession = await startWebCodecsDcSession(
            stoppedEnv.scope,
            stoppedStage.port,
            dcRequest({
                onHealth: (health) => {
                    stoppedReports.push(health);
                },
                render: 'mstg'
            })
        );

        stoppedSession.session.stop();
        rejectHolder.reject?.(new Error('late reject after stop'));
        await flush();
        expect(stoppedReports).toEqual([]);
    });
});
