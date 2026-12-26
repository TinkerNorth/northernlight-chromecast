import { describe, expect, test } from 'vitest';
import { DHWA_CODEC_ID, DHWA_FLAG, encodeDhwaPacket } from '../../domain/dhwa';
import { DHWC_CODEC_ID, DHWC_FLAG, encodeDhwcChunk } from '../../domain/dhwc';
import {
    createFakeAudioData,
    createFakeDataChannel,
    createFakeStage,
    createFakeStreamEnv,
    createFakeVideoFrame
} from '../../test/fakeStreamScope';
import { startWebCodecsDcSession } from '../webcodecsDcSession';
import { flush } from './webcodecsDcSession.helpers';

describe('startWebCodecsDcSession', () => {
    test('creates unordered audio DC when audio is enabled, accepts remote audio DC and reports all 9 audio metrics', async () => {
        const env = createFakeStreamEnv();
        const stage = createFakeStage();
        const started = await startWebCodecsDcSession(env.scope, stage.port, {
            audio: true,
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
            sessionId: 's-audio',
            unorderedVideo: false,
            videoSyncDelayMs: 0
        });
        const pc = env.pcs[0];
        const audioDc = pc?.channels.find((ch) => ch.label === 'audio');
        const audioDecoder = env.audioDecoders[0];

        expect(audioDc).toBeDefined();
        expect(audioDc?.binaryType).toBe('arraybuffer');
        expect(audioDc?.init).toEqual({ maxRetransmits: 0, ordered: false });

        audioDc?.emitMessage('ignored-text');
        audioDc?.emitMessage(new Uint8Array([1, 2, 3]));
        audioDc?.emitMessage(
            encodeDhwaPacket(
                {
                    channels: 2,
                    codec: DHWA_CODEC_ID.OPUS,
                    flags: DHWA_FLAG.KEY,
                    frameId: 1,
                    hostCaptureMs: 5000,
                    sampleRate: 48_000
                },
                new Uint8Array([0xfc, 0x01])
            )
        );
        await flush();

        const remoteAudioDc = createFakeDataChannel('audio', 'open');

        pc?.emitDataChannel(remoteAudioDc);
        remoteAudioDc.emitMessage(
            encodeDhwaPacket(
                {
                    channels: 2,
                    codec: DHWA_CODEC_ID.OPUS,
                    flags: DHWA_FLAG.KEY,
                    frameId: 2,
                    hostCaptureMs: 5020,
                    sampleRate: 48_000
                },
                new Uint8Array([0xfc, 0x02])
            )
        );
        await flush();

        const audioFrame = createFakeAudioData(0);

        audioDecoder?.emitOutput(audioFrame);
        expect(audioFrame.closedCount()).toBe(1);

        const metrics = await started.session.getMetrics();

        expect(metrics.metrics).toMatchObject({
            audioArrivalE2eP50Ms: null,
            audioChannels: 2,
            audioCodec: 'opus',
            audioError: null,
            audioFramesDecoded: 1,
            audioFramesDropped: 0,
            audioOutputLatencyMs: null,
            audioRender: 'mstg'
        });

        const savedAudioMsg = audioDc?.onmessage;

        started.session.stop();
        expect(audioDecoder?.closedCount()).toBe(1);
        expect(stage.audioHandles[0]?.unmounted()).toBe(true);
        savedAudioMsg?.({ data: new Uint8Array(0) });
    });

    test('keeps video streaming alive and records audioError when AudioDecoder is unavailable', async () => {
        const env = createFakeStreamEnv({ noAudioDecoder: true });
        const stage = createFakeStage();
        const started = await startWebCodecsDcSession(env.scope, stage.port, {
            audio: true,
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
            sessionId: 's-audio-degraded',
            unorderedVideo: false,
            videoSyncDelayMs: 0
        });
        const pc = env.pcs[0];
        const videoDc = pc?.channels.find((ch) => ch.label === 'video');
        const audioDc = pc?.channels.find((ch) => ch.label === 'audio');

        audioDc?.emitMessage(
            encodeDhwaPacket(
                {
                    channels: 2,
                    codec: DHWA_CODEC_ID.OPUS,
                    flags: DHWA_FLAG.KEY,
                    frameId: 1,
                    hostCaptureMs: 5000,
                    sampleRate: 48_000
                },
                new Uint8Array([0xfc, 0x01])
            )
        );
        videoDc?.emitMessage(
            encodeDhwcChunk(
                {
                    chunkCount: 1,
                    chunkIdx: 0,
                    codec: DHWC_CODEC_ID.VP9,
                    flags: DHWC_FLAG.KEY,
                    frameId: 1,
                    hostDrawMs: 5000
                },
                new Uint8Array([1])
            )
        );
        await flush();

        const vf = createFakeVideoFrame(16_667);

        env.decoders[0]?.emitOutput(vf);
        expect(vf.closedCount()).toBe(1);

        const metrics = await started.session.getMetrics();

        expect(metrics.metrics).toMatchObject({
            audioArrivalE2eP50Ms: null,
            audioChannels: null,
            audioCodec: null,
            audioDecodeP50Ms: null,
            audioError: 'AudioDecoder is not supported on this device',
            audioFramesDecoded: 0,
            audioFramesDropped: 0,
            audioOutputLatencyMs: null,
            audioRender: null,
            framesDecoded: 1
        });

        started.session.stop();
    });
});
