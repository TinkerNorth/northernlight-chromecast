import { describe, expect, test } from 'vitest';
import {
    DHPP_KIND_PING,
    DHPP_KIND_PONG,
    encodeClockPacket
} from '../../domain/dhpp';
import {
    chunkDhwcFrame,
    DHWC_CODEC_ID,
    DHWC_FLAG,
    encodeDhwcChunk
} from '../../domain/dhwc';
import {
    createFakeDataChannel,
    createFakeStage,
    createFakeStreamEnv,
    createFakeVideoFrame,
    createFakeWebGpu
} from '../../test/fakeStreamScope';
import { startWebCodecsDcSession } from '../webcodecsDcSession';
import { dcRequest, flush } from './webcodecsDcSession.helpers';

describe('startWebCodecsDcSession', () => {
    test('decodes DHWC chunks, syncs DHPP clock, renders immediate frames, always closes frames and reports metrics', async () => {
        const env = createFakeStreamEnv();
        const stage = createFakeStage();
        let renderingCalls = 0;
        const started = await startWebCodecsDcSession(env.scope, stage.port, {
            audio: false,
            audioRender: 'auto',
            dcAudio: false,
            frameKeepalive: false,
            hintMs: null,
            mode: 'webcodecs-dc',
            onHealth: () => undefined,
            onIceCandidate: () => undefined,
            onKeyframeRequest: () => undefined,
            onRendering: () => {
                renderingCalls += 1;
            },
            present: 'immediate',
            render: '2d',
            sessionId: 's-dc-1',
            unorderedVideo: false,
            videoSyncDelayMs: 0
        });
        const pc = env.pcs[0];
        const decoder = env.decoders[0];
        const videoDc = pc?.channels.find((ch) => ch.label === 'video');
        const clockDc = pc?.channels.find((ch) => ch.label === 'clock');

        expect(videoDc?.binaryType).toBe('arraybuffer');
        expect(clockDc?.binaryType).toBe('arraybuffer');

        clockDc?.emitOpen();

        for (let tick = 0; tick < 17; tick += 1) {
            env.fireIntervals();
        }

        expect(clockDc?.sent.length).toBeGreaterThanOrEqual(16);

        clockDc?.setSendThrows(true);
        env.fireIntervals();
        clockDc?.setSendThrows(false);
        clockDc?.setReadyState('closed');
        env.fireIntervals();
        clockDc?.setReadyState('open');

        clockDc?.emitMessage('ignored-text');
        clockDc?.emitMessage(
            encodeClockPacket({
                clientT0Ms: 998,
                hostNowMs: 5000,
                kind: DHPP_KIND_PING,
                seq: 1
            })
        );
        clockDc?.emitMessage(
            encodeClockPacket({
                clientT0Ms: 998,
                hostNowMs: 5000,
                kind: DHPP_KIND_PONG,
                seq: 1
            })
        );

        videoDc?.emitMessage('not-binary');
        videoDc?.emitMessage(new Uint8Array([1, 2, 3]));

        const deltaBeforeKey = encodeDhwcChunk(
            {
                chunkCount: 1,
                chunkIdx: 0,
                codec: DHWC_CODEC_ID.H264_AVCC,
                flags: 0,
                frameId: 0,
                hostDrawMs: 5001
            },
            new Uint8Array([1])
        );

        videoDc?.emitMessage(deltaBeforeKey);

        const descMsg = encodeDhwcChunk(
            {
                chunkCount: 1,
                chunkIdx: 0,
                codec: DHWC_CODEC_ID.H264_AVCC,
                flags: DHWC_FLAG.DESC,
                frameId: 0,
                hostDrawMs: 5002
            },
            new Uint8Array([0x01, 0x64, 0x00, 0x2a])
        );

        videoDc?.emitMessage(descMsg);

        const keyChunks = chunkDhwcFrame(
            {
                codec: DHWC_CODEC_ID.H264_AVCC,
                flags: DHWC_FLAG.KEY,
                frameId: 1,
                hostDrawMs: 5003,
                payload: new Uint8Array([10, 11, 12, 13, 14])
            },
            3
        );

        videoDc?.emitMessage(keyChunks[0]);

        for (let idx = 2; idx <= 20; idx += 1) {
            videoDc?.emitMessage(
                encodeDhwcChunk(
                    {
                        chunkCount: 1,
                        chunkIdx: 0,
                        codec: DHWC_CODEC_ID.H264_AVCC,
                        flags: 0,
                        frameId: idx,
                        hostDrawMs: 5003 + idx
                    },
                    new Uint8Array([idx])
                )
            );
        }

        videoDc?.emitMessage(keyChunks[1]);
        await flush();

        expect(decoder?.configs).toHaveLength(1);
        expect(decoder?.decodedChunks.length).toBeGreaterThanOrEqual(1);

        decoder?.setDecodeQueueSize(2);
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: 0,
                    frameId: 1,
                    hostDrawMs: 5005
                },
                new Uint8Array([99])
            )
        );
        // Deltas 2 to 20 came with the keyframe, more than the decoder takes.
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: DHWC_FLAG.KEY,
                    frameId: 24,
                    hostDrawMs: 5009
                },
                new Uint8Array([24])
            )
        );
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: 0,
                    frameId: 25,
                    hostDrawMs: 5010
                },
                new Uint8Array([25])
            )
        );

        decoder?.setDecodeThrows(true);
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_AVCC,
                    flags: 0,
                    frameId: 26,
                    hostDrawMs: 5011
                },
                new Uint8Array([26])
            )
        );
        decoder?.setDecodeThrows(false);

        const f1 = createFakeVideoFrame(0, 1920, 1080);
        const f2 = createFakeVideoFrame(7000, 1920, 1080);
        const fUntracked = createFakeVideoFrame(999_999, 0, 0);

        env.advanceTime(4);
        decoder?.emitOutput(f1);
        env.advanceTime(16);
        decoder?.emitOutput(f2);
        decoder?.emitOutput(fUntracked);
        env.fireRaf();

        expect(renderingCalls).toBe(1);
        expect(f1.closedCount()).toBe(1);
        expect(f2.closedCount()).toBe(1);
        expect(fUntracked.closedCount()).toBe(1);

        await started.session.applyAnswer('v=0\r\n;answer');
        await started.session.addIceCandidate({
            candidate: null,
            sdpMid: null,
            sdpMLineIndex: null
        });
        pc?.setConnectionState('connected');

        const metrics = await started.session.getMetrics();

        expect(Object.isFrozen(metrics)).toBe(true);
        expect(metrics.mode).toBe('webcodecs-dc');
        expect(metrics.state).toBe('connected');
        expect(metrics.metrics).toMatchObject({
            codec: 'h264_avcc',
            frameHeight: 1080,
            framesDecoded: 3,
            frameWidth: 1920,
            keyframeRequests: 1,
            present: 'immediate',
            qMax: 2,
            render: '2d',
            rttMs: 2,
            unorderedVideo: false,
            videoPlaybackDropped: null,
            videoPlaybackTotal: null
        });

        const beforeBurst = await started.session.getMetrics();
        const decodeP50BeforeBurst =
            beforeBurst.metrics !== null && 'decodeP50Ms' in beforeBurst.metrics
                ? beforeBurst.metrics.decodeP50Ms
                : null;
        const firstBurstChunkIndex = env.encodedVideoChunks.length;

        for (let frameId = 30; frameId <= 160; frameId += 1) {
            videoDc?.emitMessage(
                encodeDhwcChunk(
                    {
                        chunkCount: 1,
                        chunkIdx: 0,
                        codec: DHWC_CODEC_ID.H264_AVCC,
                        flags: frameId === 30 ? DHWC_FLAG.KEY : 0,
                        frameId,
                        hostDrawMs: 5000 + frameId
                    },
                    new Uint8Array([1])
                )
            );
        }

        // Frame 30's timestamp was evicted past capacity 120: emitting it does not record a decode sample.
        const evictedTimestamp =
            env.encodedVideoChunks[firstBurstChunkIndex]?.timestamp ??
            Number.NaN;

        env.advanceTime(500);
        decoder?.emitOutput(createFakeVideoFrame(evictedTimestamp, 1920, 1080));

        const afterEvicted = await started.session.getMetrics();
        const decodeP50AfterEvicted =
            afterEvicted.metrics !== null &&
            'decodeP50Ms' in afterEvicted.metrics
                ? afterEvicted.metrics.decodeP50Ms
                : null;

        expect(decodeP50AfterEvicted).toBe(decodeP50BeforeBurst);

        const remoteVideoDc = createFakeDataChannel('video', 'open');
        const remoteClockDc = createFakeDataChannel('clock', 'open');
        const remoteOtherDc = createFakeDataChannel('other', 'open');

        remoteVideoDc.setCloseThrows(true);
        pc?.emitDataChannel(remoteVideoDc);
        pc?.emitDataChannel(remoteClockDc);
        pc?.emitDataChannel(remoteOtherDc);

        decoder?.setCloseThrows(true);
        started.session.stop();
        started.session.stop();

        const lateFrame = createFakeVideoFrame(777);

        decoder?.emitOutput(lateFrame);
        expect(lateFrame.closedCount()).toBe(1);

        expect(await started.session.getMetrics()).toEqual({
            metrics: null,
            mode: 'webcodecs-dc',
            sessionId: 's-dc-1',
            state: 'closed'
        });
    });

    test('counts a frame whose render throws as dropped without escaping the decoder callback or stopping the raf presenter', async () => {
        const drawn: unknown[] = [];
        let drawThrows = true;
        const stage = createFakeStage({
            canvasContext: (contextId: string): unknown =>
                contextId === '2d'
                    ? {
                          drawImage: (image: unknown): void => {
                              if (drawThrows) {
                                  throw new Error('canvas context lost');
                              }

                              drawn.push(image);
                          }
                      }
                    : null
        });
        const immediateEnv = createFakeStreamEnv();
        const immediate = await startWebCodecsDcSession(
            immediateEnv.scope,
            stage.port,
            dcRequest({ present: 'immediate' })
        );
        const lost = createFakeVideoFrame(0, 640, 360);

        expect(() => {
            immediateEnv.decoders[0]?.emitOutput(lost);
        }).not.toThrow();
        expect(lost.closedCount()).toBe(1);
        expect((await immediate.session.getMetrics()).metrics).toMatchObject({
            framesDecoded: 1,
            framesDropped: 1
        });
        immediate.session.stop();

        const rafEnv = createFakeStreamEnv();
        const raf = await startWebCodecsDcSession(
            rafEnv.scope,
            stage.port,
            dcRequest({ present: 'raf' })
        );
        const first = createFakeVideoFrame(0, 640, 360);
        const second = createFakeVideoFrame(16_667, 640, 360);

        rafEnv.decoders[0]?.emitOutput(first);
        expect(() => {
            rafEnv.fireRaf();
        }).not.toThrow();
        expect(first.closedCount()).toBe(1);

        drawThrows = false;
        rafEnv.decoders[0]?.emitOutput(second);
        rafEnv.fireRaf();
        expect(second.closedCount()).toBe(1);
        expect(drawn).toEqual([second]);
        expect((await raf.session.getMetrics()).metrics).toMatchObject({
            framesDecoded: 2,
            framesDropped: 1
        });
        raf.session.stop();
    });
    test('supports raf latest-frame-wins presentation, pending-frame cleanup, decoder errors and config edge cases', async () => {
        const health: string[] = [];
        let configStep = 0;
        const gpuBundle = createFakeWebGpu();
        const env = createFakeStreamEnv({
            gpu: {
                getPreferredCanvasFormat: () => 'bgra8unorm',
                requestAdapter: async () => Promise.resolve(gpuBundle.adapter)
            },
            isConfigSupported: async (_config) => {
                configStep += 1;

                if (configStep === 1) {
                    return Promise.reject(new Error('hw probe failed'));
                }

                if (configStep === 2) {
                    return Promise.resolve({ supported: false });
                }

                return Promise.resolve({ supported: true });
            }
        });
        const stage = createFakeStage({
            canvasContext: (id) => (id === 'webgpu' ? gpuBundle.context : null)
        });
        const started = await startWebCodecsDcSession(env.scope, stage.port, {
            audio: false,
            audioRender: 'auto',
            dcAudio: false,
            frameKeepalive: false,
            hintMs: null,
            mode: 'webcodecs-dc',
            onHealth: (value): void => {
                health.push(value);
            },
            onIceCandidate: () => undefined,
            onKeyframeRequest: () => undefined,
            onRendering: () => undefined,
            present: 'raf',
            render: 'webgpu',
            sessionId: 's-raf',
            unorderedVideo: false,
            videoSyncDelayMs: 0
        });
        const pc = env.pcs[0];
        const decoder = env.decoders[0];
        const videoDc = pc?.channels.find((ch) => ch.label === 'video');
        const clockDc = pc?.channels.find((ch) => ch.label === 'clock');

        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.HEVC_AVCC,
                    flags: DHWC_FLAG.KEY,
                    frameId: 2,
                    hostDrawMs: 11
                },
                new Uint8Array([1])
            )
        );
        await flush();

        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: DHWC_FLAG.KEY,
                    frameId: 3,
                    hostDrawMs: 12
                },
                new Uint8Array([1])
            )
        );

        for (let idx = 4; idx <= 22; idx += 1) {
            videoDc?.emitMessage(
                encodeDhwcChunk(
                    {
                        chunkCount: 1,
                        chunkIdx: 0,
                        codec: DHWC_CODEC_ID.VP9,
                        flags: 0,
                        frameId: idx,
                        hostDrawMs: 12 + idx
                    },
                    new Uint8Array([idx])
                )
            );
        }

        await flush();

        // Keyframe 3 and the 19 deltas that waited behind it are all decoded.
        expect(decoder?.decodedChunks).toHaveLength(20);

        const fSuperseded = createFakeVideoFrame(0);
        const fPresented = createFakeVideoFrame(4000);

        decoder?.emitOutput(fSuperseded);
        decoder?.emitOutput(fPresented);
        expect(fSuperseded.closedCount()).toBe(1);
        expect(fPresented.closedCount()).toBe(0);

        env.fireRaf();
        expect(fPresented.closedCount()).toBe(1);

        clockDc?.emitMessage(
            encodeClockPacket({
                clientT0Ms: 998,
                hostNowMs: 10,
                kind: DHPP_KIND_PONG,
                seq: 1
            })
        );

        const fPendingOnStop = createFakeVideoFrame(5000);

        decoder?.emitOutput(fPendingOnStop);

        // Exhaust MAX_DECODER_RECOVERIES (5) so the 6th error marks the session failed.
        for (let errIdx = 0; errIdx <= 5; errIdx += 1) {
            const activeDecoder = env.decoders[env.decoders.length - 1];

            activeDecoder?.emitError(new Error(`hardware fault ${errIdx}`));
        }

        expect(fPendingOnStop.closedCount()).toBe(1);

        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: 0,
                    frameId: 30,
                    hostDrawMs: 50
                },
                new Uint8Array([1])
            )
        );

        const failedMetrics = await started.session.getMetrics();

        expect(health).toEqual(['decoder-failed']);
        expect(failedMetrics.metrics).toMatchObject({
            codec: null,
            fps: null,
            present: 'raf',
            render: 'webgpu'
        });

        const savedVideoMsg = videoDc?.onmessage;
        const savedClockMsg = clockDc?.onmessage;
        const savedClockOpen = clockDc?.onopen;
        const savedOnDc = pc?.ondatachannel;

        started.session.stop();

        // Late error after stop on an earlier decoder is ignored cleanly.
        decoder?.emitError(new Error('late error after stop'));
        savedVideoMsg?.({ data: new Uint8Array(0) });
        savedClockMsg?.({ data: new Uint8Array(0) });
        savedClockOpen?.();
        savedOnDc?.({ channel: createFakeDataChannel('video') });
    });

    test('probes prefer-hardware across all codec level candidates before falling back to no-preference or prefer-software', async () => {
        const recorded: [string, string | undefined][] = [];
        const env = createFakeStreamEnv({
            isConfigSupported: async (config) => {
                recorded.push([config.codec, config.hardwareAcceleration]);

                const supported =
                    (config.codec === 'avc1.64002a' &&
                        config.hardwareAcceleration === 'prefer-hardware') ||
                    (config.codec === 'avc1.640034' &&
                        config.hardwareAcceleration === 'no-preference');

                return Promise.resolve({ config, supported });
            }
        });
        const stage = createFakeStage();
        const started = await startWebCodecsDcSession(
            env.scope,
            stage.port,
            dcRequest()
        );
        const videoDc = env.pcs[0]?.channels.find((ch) => ch.label === 'video');

        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.H264_ANNEXB,
                    flags: DHWC_FLAG.KEY,
                    frameId: 1,
                    hostDrawMs: 100
                },
                new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65])
            )
        );
        await flush();

        expect(recorded).toEqual([
            ['avc1.640034', 'prefer-hardware'],
            ['avc1.64002a', 'prefer-hardware']
        ]);
        expect(env.decoders[0]?.configs[0]).toMatchObject({
            codec: 'avc1.64002a',
            hardwareAcceleration: 'prefer-hardware'
        });
        started.session.stop();

        const fullOrder: [string, string | undefined][] = [];
        const fullEnv = createFakeStreamEnv({
            isConfigSupported: async (config) => {
                fullOrder.push([config.codec, config.hardwareAcceleration]);

                return Promise.resolve({ supported: false });
            }
        });
        const fullSession = await startWebCodecsDcSession(
            fullEnv.scope,
            createFakeStage().port,
            dcRequest()
        );

        fullEnv.pcs[0]?.channels
            .find((ch) => ch.label === 'video')
            ?.emitMessage(
                encodeDhwcChunk(
                    {
                        chunkCount: 1,
                        chunkIdx: 0,
                        codec: DHWC_CODEC_ID.H264_ANNEXB,
                        flags: DHWC_FLAG.KEY,
                        frameId: 1,
                        hostDrawMs: 100
                    },
                    new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65])
                )
            );
        await flush();

        expect(fullOrder).toEqual([
            ['avc1.640034', 'prefer-hardware'],
            ['avc1.64002a', 'prefer-hardware'],
            ['avc1.640034', 'no-preference'],
            ['avc1.64002a', 'no-preference'],
            ['avc1.640034', 'prefer-software'],
            ['avc1.64002a', 'prefer-software']
        ]);
        fullSession.session.stop();
    });
});
