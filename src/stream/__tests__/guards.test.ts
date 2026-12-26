import { describe, expect, test } from 'vitest';
import { isNotSupportedError } from '../../domain/report';
import {
    createFakePeerConnection,
    createFakeStreamEnv,
    createFakeWebGl2,
    createFakeWebGpu
} from '../../test/fakeStreamScope';
import {
    applyReceiverLatencyHint,
    closeMstgWriter,
    hasMethod,
    isAudioContextCtor,
    isAudioDecoderStatic,
    isAudioMstgCtor,
    isCanvas2dContext,
    isEncodedAudioChunkCtor,
    isEncodedVideoChunkCtor,
    isGpuLike,
    isMediaStreamCtor,
    isMstgCtor,
    isMstgWriterSaturated,
    isPeerConnectionCtor,
    isVideoDecoderStatic,
    isWebGl2Context,
    isWebGpuContext,
    mapPeerState,
    probeWebGpuAdapter,
    readRenderAttachmentUsage,
    readWebGpuAdapterInfo,
    releaseWebGl2Context,
    toBinaryBytes,
    unsupportedError
} from '../guards';
import type { StreamRtpReceiverLike } from '../types';

describe('stream runtime guards', () => {
    test('validates constructors, canvas contexts, WebGPU surface and binary buffers', () => {
        expect(hasMethod({ run: () => undefined }, 'run')).toBe(true);
        expect(hasMethod(null, 'run')).toBe(false);
        expect(hasMethod({}, 'run')).toBe(false);

        const fn = (): void => undefined;

        expect(isPeerConnectionCtor(fn)).toBe(true);
        expect(isPeerConnectionCtor(null)).toBe(false);
        expect(isMediaStreamCtor(fn)).toBe(true);
        expect(isEncodedVideoChunkCtor(fn)).toBe(true);
        expect(isEncodedAudioChunkCtor(fn)).toBe(true);
        expect(isEncodedAudioChunkCtor(null)).toBe(false);
        expect(isAudioContextCtor(fn)).toBe(true);
        expect(isAudioContextCtor(undefined)).toBe(false);
        expect(isMstgCtor(fn)).toBe(true);
        expect(isAudioMstgCtor(fn)).toBe(true);
        expect(isAudioMstgCtor({})).toBe(false);

        const fakeDecoderStatic = Object.assign((): void => undefined, {
            isConfigSupported: async () => Promise.resolve({ supported: true })
        });

        expect(isVideoDecoderStatic(fakeDecoderStatic)).toBe(true);
        expect(isVideoDecoderStatic(fn)).toBe(false);
        expect(isVideoDecoderStatic({})).toBe(false);
        expect(isAudioDecoderStatic(fakeDecoderStatic)).toBe(true);
        expect(isAudioDecoderStatic(fn)).toBe(false);
        expect(isAudioDecoderStatic({})).toBe(false);

        expect(isCanvas2dContext({ drawImage: fn })).toBe(true);
        expect(isCanvas2dContext({})).toBe(false);

        const glBundle = createFakeWebGl2();

        expect(isWebGl2Context(glBundle.gl)).toBe(true);
        expect(isWebGl2Context({})).toBe(false);
        expect(isWebGl2Context(null)).toBe(false);

        const gpuBundle = createFakeWebGpu();

        expect(
            isGpuLike({
                getPreferredCanvasFormat: () => 'bgra8unorm',
                requestAdapter: async () => Promise.resolve(gpuBundle.adapter)
            })
        ).toBe(true);
        expect(isGpuLike({})).toBe(false);

        expect(isWebGpuContext(gpuBundle.context)).toBe(true);
        expect(isWebGpuContext({})).toBe(false);

        expect(readRenderAttachmentUsage({ RENDER_ATTACHMENT: 32 })).toBe(32);
        expect(readRenderAttachmentUsage({ RENDER_ATTACHMENT: 'bad' })).toBe(
            0x10
        );
        expect(readRenderAttachmentUsage(null)).toBe(0x10);

        const buf = new Uint8Array([1, 2, 3]).buffer;
        const u8 = new Uint8Array([4, 5]);
        const view = new DataView(buf, 1, 2);

        expect([...(toBinaryBytes(buf) ?? [])]).toEqual([1, 2, 3]);
        expect(toBinaryBytes(u8)).toBe(u8);
        expect([...(toBinaryBytes(view) ?? [])]).toEqual([2, 3]);
        expect(toBinaryBytes('text')).toBeNull();
        expect(isMstgWriterSaturated({ desiredSize: 1 }, 0)).toBe(false);
        expect(isMstgWriterSaturated({ desiredSize: 1 }, 2)).toBe(true);
        expect(isMstgWriterSaturated({ desiredSize: 0 }, 0)).toBe(true);
        expect(isMstgWriterSaturated({ desiredSize: null }, 0)).toBe(false);
    });

    test('closeMstgWriter swallows close rejections', async () => {
        await expect(
            closeMstgWriter({
                close: async () => Promise.reject(new Error('already closed'))
            })
        ).resolves.toBeUndefined();
    });

    test('probes WebGPU adapter safely across missing, null, valid, fallback and throwing runtimes', async () => {
        const noGpu = createFakeStreamEnv();

        expect(await probeWebGpuAdapter(noGpu.scope)).toEqual({
            architecture: '',
            available: false,
            description: '',
            device: '',
            isFallbackAdapter: false,
            reason: 'navigator.gpu missing',
            vendor: ''
        });

        const nullAdapter = createFakeStreamEnv({
            gpu: {
                getPreferredCanvasFormat: () => 'bgra8unorm',
                requestAdapter: async () => Promise.resolve(null)
            }
        });

        expect(await probeWebGpuAdapter(nullAdapter.scope)).toEqual({
            architecture: '',
            available: false,
            description: '',
            device: '',
            isFallbackAdapter: false,
            reason: 'requestAdapter returned null',
            vendor: ''
        });

        const throwingGpu = createFakeStreamEnv({
            gpu: {
                getPreferredCanvasFormat: () => 'bgra8unorm',
                requestAdapter: async () =>
                    Promise.reject(new Error('gpu blocked'))
            }
        });

        expect((await probeWebGpuAdapter(throwingGpu.scope)).reason).toBe(
            'gpu blocked'
        );

        const gpuBundle = createFakeWebGpu();
        const validGpu = createFakeStreamEnv({
            gpu: {
                getPreferredCanvasFormat: () => 'bgra8unorm',
                requestAdapter: async () => Promise.resolve(gpuBundle.adapter)
            }
        });

        expect(await probeWebGpuAdapter(validGpu.scope)).toEqual({
            architecture: 'rdna',
            available: true,
            description: 'Fake GPU',
            device: 'fake-0',
            isFallbackAdapter: false,
            reason: null,
            vendor: 'tinkernorth'
        });

        expect(
            readWebGpuAdapterInfo({
                isFallbackAdapter: true,
                requestDevice: async () => Promise.resolve(gpuBundle.device)
            })
        ).toEqual({
            architecture: '',
            available: true,
            description: '',
            device: '',
            isFallbackAdapter: true,
            reason: null,
            vendor: ''
        });

        expect(
            readWebGpuAdapterInfo({
                info: { isFallbackAdapter: true },
                requestDevice: async () => Promise.resolve(gpuBundle.device)
            }).isFallbackAdapter
        ).toBe(true);
    });

    test('names what this device cannot do the way the platform does, so the receiver reports it as unsupported', () => {
        const error = unsupportedError('VideoDecoder is not supported');

        expect(error).toBeInstanceOf(Error);
        expect(error.name).toBe('NotSupportedError');
        expect(error.message).toBe('VideoDecoder is not supported');
        expect(isNotSupportedError(error)).toBe(true);
    });

    test('applies receiver latency hints, maps peer states and releases WebGL2 contexts safely', () => {
        const receiver: StreamRtpReceiverLike = {
            jitterBufferTarget: null,
            playoutDelayHint: null
        };

        applyReceiverLatencyHint(receiver, null);
        expect(receiver.playoutDelayHint).toBeNull();

        applyReceiverLatencyHint(receiver, 25);
        expect(receiver.playoutDelayHint).toBe(0.025);
        expect(receiver.jitterBufferTarget).toBe(25);

        const bareReceiver: StreamRtpReceiverLike = {};

        expect(() => {
            applyReceiverLatencyHint(bareReceiver, 10);
        }).not.toThrow();

        const throwingReceiver: StreamRtpReceiverLike = {};

        Object.defineProperty(throwingReceiver, 'playoutDelayHint', {
            configurable: true,
            set: () => {
                throw new Error('unsupported');
            }
        });
        Object.defineProperty(throwingReceiver, 'jitterBufferTarget', {
            configurable: true,
            set: () => {
                throw new Error('unsupported');
            }
        });
        expect(() => {
            applyReceiverLatencyHint(throwingReceiver, 5);
        }).not.toThrow();

        const pc = createFakePeerConnection();

        pc.setConnectionState('connected');
        expect(mapPeerState(pc)).toBe('connected');
        pc.setConnectionState('failed');
        expect(mapPeerState(pc)).toBe('failed');
        pc.setConnectionState('disconnected');
        expect(mapPeerState(pc)).toBe('failed');
        pc.setConnectionState('closed');
        expect(mapPeerState(pc)).toBe('closed');
        pc.setConnectionState('connecting');
        expect(mapPeerState(pc)).toBe('connecting');
        pc.setConnectionState(undefined);
        pc.setIceConnectionState('completed');
        expect(mapPeerState(pc)).toBe('connected');
        pc.setIceConnectionState(undefined);
        expect(mapPeerState(pc)).toBe('connecting');

        const withLose = createFakeWebGl2({ loseExtension: true });

        releaseWebGl2Context(withLose.gl);
        expect(withLose.lostCount()).toBe(1);

        const withoutLose = createFakeWebGl2({ loseExtension: false });

        expect(() => {
            releaseWebGl2Context(withoutLose.gl);
        }).not.toThrow();

        const nonCallableLose = createFakeWebGl2();
        const patchedGl = {
            ...nonCallableLose.gl,
            getExtension: (): unknown => ({ loseContext: 'not-fn' })
        };

        expect(() => {
            releaseWebGl2Context(patchedGl);
        }).not.toThrow();
    });
});
