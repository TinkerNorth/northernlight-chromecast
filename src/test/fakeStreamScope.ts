import type { StatsReportLike } from '../domain/webrtcStats';
import type {
    StreamAudioBufferLike,
    StreamAudioBufferSourceNodeLike,
    StreamAudioContextLike,
    StreamAudioDataCopyOptionsLike,
    StreamAudioDataLike,
    StreamAudioDecoderConfigLike,
    StreamAudioDecoderLike,
    StreamAudioDestinationLike,
    StreamAudioHandle,
    StreamCanvasHandle,
    StreamDataChannelLike,
    StreamGpuAdapterLike,
    StreamGpuDeviceLike,
    StreamIceCandidateLike,
    StreamMediaStreamLike,
    StreamMediaTrackLike,
    StreamMstgLike,
    StreamMstgWriterLike,
    StreamPeerConnectionLike,
    StreamRtpReceiverLike,
    StreamScope,
    StreamStagePort,
    StreamTransceiverLike,
    StreamVideoDecoderConfigLike,
    StreamVideoDecoderLike,
    StreamVideoFrameLike,
    StreamVideoHandle,
    StreamWebGl2ContextLike,
    StreamWebGpuContextLike,
    VideoFrameMetadataLike,
    VideoPlaybackQualityLike
} from '../stream/types';

export interface FakeDataChannelInit {
    readonly maxPacketLifeTime?: number;
    readonly maxRetransmits?: number;
    readonly ordered?: boolean;
}

export interface FakeDataChannel extends StreamDataChannelLike {
    readonly closed: () => boolean;
    readonly emitMessage: (data: unknown) => void;
    readonly emitOpen: () => void;
    readonly init: FakeDataChannelInit | undefined;
    readonly sent: (ArrayBufferView | string)[];
    setCloseThrows: (throws: boolean) => void;
    setReadyState: (state: string) => void;
    setSendThrows: (throws: boolean) => void;
}

/**
 * Create an in-memory RTCDataChannel fake.
 * @param label - Channel label.
 * @param initialState - Initial readyState (default 'connecting').
 * @param init - Optional channel init options passed to createDataChannel.
 * @returns Controllable FakeDataChannel.
 */
export function createFakeDataChannel(
    label: string,
    initialState = 'connecting',
    init?: FakeDataChannelInit
): FakeDataChannel {
    const sent: (ArrayBufferView | string)[] = [];
    let closeCount = 0;
    let closeThrows = false;
    let readyState = initialState;
    let sendThrows = false;

    const channel: FakeDataChannel = {
        binaryType: 'blob',
        close: (): void => {
            closeCount += 1;
            readyState = 'closed';

            if (closeThrows) {
                throw new Error('channel close failed');
            }
        },
        closed: (): boolean => closeCount > 0,
        emitMessage: (data: unknown): void => {
            channel.onmessage?.({ data });
        },
        emitOpen: (): void => {
            readyState = 'open';
            channel.onopen?.();
        },
        init,
        label,
        ...init,
        onmessage: null,
        onopen: null,
        get readyState(): string {
            return readyState;
        },
        send: (data: ArrayBufferView | string): void => {
            if (sendThrows) {
                throw new Error('channel send failed');
            }

            sent.push(data);
        },
        sent,
        setCloseThrows: (throws: boolean): void => {
            closeThrows = throws;
        },
        setReadyState: (state: string): void => {
            readyState = state;
        },
        setSendThrows: (throws: boolean): void => {
            sendThrows = throws;
        }
    };

    return channel;
}

export interface FakePeerConnection extends StreamPeerConnectionLike {
    readonly addedIce: (RTCIceCandidateInit | null | undefined)[];
    readonly channels: FakeDataChannel[];
    readonly closed: () => boolean;
    readonly emitDataChannel: (channel: StreamDataChannelLike) => void;
    readonly emitIceCandidate: (
        candidate: StreamIceCandidateLike | null
    ) => void;
    readonly emitTrack: (
        track: StreamMediaTrackLike,
        receiver?: StreamRtpReceiverLike
    ) => void;
    readonly remoteAnswers: { readonly sdp: string; readonly type: 'answer' }[];
    readonly setConnectionState: (state: string | undefined) => void;
    readonly setIceConnectionState: (state: string | undefined) => void;
    readonly setOfferResult: (result: { readonly sdp?: string }) => void;
    readonly setStats: (stats: StatsReportLike) => void;
    readonly transceivers: {
        readonly direction: 'recvonly';
        readonly kind: 'audio' | 'video';
        readonly receiver: StreamRtpReceiverLike;
    }[];
}

export interface FakePeerConnectionOptions {
    readonly createDataChannelThrows?: Error | undefined;
    readonly offerSdp?: string | undefined;
    readonly offerThrows?: Error | undefined;
    readonly receiver?: StreamRtpReceiverLike | undefined;
}

/**
 * Create an in-memory RTCPeerConnection fake.
 * @param options - Optional offer overrides and receiver hint surface.
 * @returns Controllable FakePeerConnection.
 */
export function createFakePeerConnection(
    options: FakePeerConnectionOptions = {}
): FakePeerConnection {
    const addedIce: (RTCIceCandidateInit | null | undefined)[] = [];
    const channels: FakeDataChannel[] = [];
    const remoteAnswers: { readonly sdp: string; readonly type: 'answer' }[] =
        [];
    const transceivers: {
        readonly direction: 'recvonly';
        readonly kind: 'audio' | 'video';
        readonly receiver: StreamRtpReceiverLike;
    }[] = [];
    let closed = false;
    let connectionState: string | undefined = 'connecting';
    let iceConnectionState: string | undefined = 'checking';
    let offerResult: { readonly sdp?: string } =
        options.offerSdp === undefined
            ? { sdp: 'v=0\r\n;fake-offer' }
            : { sdp: options.offerSdp };
    let stats: StatsReportLike = new Map<string, unknown>();

    const pc: FakePeerConnection = {
        addedIce,
        addIceCandidate: async (candidate): Promise<void> => {
            addedIce.push(candidate);

            return Promise.resolve();
        },
        addTransceiver: (kind, init): StreamTransceiverLike => {
            const receiver: StreamRtpReceiverLike =
                kind === 'video' && options.receiver !== undefined
                    ? options.receiver
                    : { jitterBufferTarget: null, playoutDelayHint: null };

            transceivers.push({ direction: init.direction, kind, receiver });

            return { receiver };
        },
        channels,
        close: (): void => {
            closed = true;
            connectionState = 'closed';
        },
        closed: (): boolean => closed,
        get connectionState(): string | undefined {
            return connectionState;
        },
        createDataChannel: (label, init): StreamDataChannelLike => {
            if (options.createDataChannelThrows !== undefined) {
                throw options.createDataChannelThrows;
            }

            const channel = createFakeDataChannel(label, 'connecting', init);

            channels.push(channel);

            return channel;
        },
        createOffer: async (): Promise<{ readonly sdp?: string }> => {
            if (options.offerThrows !== undefined) {
                return Promise.reject(options.offerThrows);
            }

            return Promise.resolve(offerResult);
        },
        emitDataChannel: (channel): void => {
            pc.ondatachannel?.({ channel });
        },
        emitIceCandidate: (candidate): void => {
            pc.onicecandidate?.({ candidate });
        },
        emitTrack: (track, receiver): void => {
            pc.ontrack?.(
                receiver === undefined ? { track } : { receiver, track }
            );
        },
        getStats: async (): Promise<StatsReportLike> => Promise.resolve(stats),
        get iceConnectionState(): string | undefined {
            return iceConnectionState;
        },
        onconnectionstatechange: null,
        ondatachannel: null,
        onicecandidate: null,
        oniceconnectionstatechange: null,
        ontrack: null,
        remoteAnswers,
        setConnectionState: (state): void => {
            connectionState = state;
        },
        setIceConnectionState: (state): void => {
            iceConnectionState = state;
        },
        setLocalDescription: async (): Promise<void> => Promise.resolve(),
        setOfferResult: (result): void => {
            offerResult = result;
        },
        setRemoteDescription: async (description): Promise<void> => {
            remoteAnswers.push(description);

            return Promise.resolve();
        },
        setStats: (next): void => {
            stats = next;
        },
        transceivers
    };

    return pc;
}

export interface FakeVideoFrame extends StreamVideoFrameLike {
    readonly closedCount: () => number;
    readonly clones: FakeVideoFrame[];
}

export interface FakeAudioDataOptions {
    readonly copyThrows?: boolean | undefined;
    readonly duration?: number | undefined;
    readonly numberOfChannels?: number | undefined;
    readonly numberOfFrames?: number | undefined;
    readonly sampleRate?: number | undefined;
}

export interface FakeAudioData extends StreamAudioDataLike {
    readonly closedCount: () => number;
    readonly clones: FakeAudioData[];
    readonly copiedPlanes: StreamAudioDataCopyOptionsLike[];
}

/**
 * Create a fake WebCodecs AudioData tracking close(), clone() and copyTo() calls.
 * @param timestamp - Frame timestamp in microseconds.
 * @param options - Optional channel, frame, rate and error overrides.
 * @returns Controllable FakeAudioData.
 */
export function createFakeAudioData(
    timestamp: number,
    options: FakeAudioDataOptions = {}
): FakeAudioData {
    const clones: FakeAudioData[] = [];
    const copiedPlanes: StreamAudioDataCopyOptionsLike[] = [];
    const numberOfChannels = options.numberOfChannels ?? 2;
    const numberOfFrames = options.numberOfFrames ?? 960;
    const sampleRate = options.sampleRate ?? 48_000;
    const duration =
        options.duration ??
        Math.round((numberOfFrames / Math.max(1, sampleRate)) * 1_000_000);
    let closes = 0;

    return {
        clone: (): FakeAudioData => {
            const copy = createFakeAudioData(timestamp, options);

            clones.push(copy);

            return copy;
        },
        clones,
        close: (): void => {
            closes += 1;
        },
        closedCount: (): number => closes,
        copiedPlanes,
        copyTo: (
            destination: Float32Array,
            copyOptions: StreamAudioDataCopyOptionsLike
        ): void => {
            if (options.copyThrows === true) {
                throw new Error('copyTo failed');
            }

            copiedPlanes.push(copyOptions);
            destination.fill((copyOptions.planeIndex + 1) * 0.1);
        },
        duration,
        numberOfChannels,
        numberOfFrames,
        sampleRate,
        timestamp
    };
}

export interface FakeVideoFrameOptions {
    readonly codedHeight?: number | undefined;
    readonly codedWidth?: number | undefined;
}

/**
 * Create a fake WebCodecs VideoFrame tracking close() and clone() calls.
 * @param timestamp - Frame timestamp in microseconds.
 * @param displayWidth - Frame display width.
 * @param displayHeight - Frame display height.
 * @param options - Optional coded width and height overrides.
 * @returns Controllable FakeVideoFrame.
 */
export function createFakeVideoFrame(
    timestamp: number,
    displayWidth = 1920,
    displayHeight = 1080,
    options: FakeVideoFrameOptions = {}
): FakeVideoFrame {
    const clones: FakeVideoFrame[] = [];
    let closes = 0;

    return {
        clone: (): FakeVideoFrame => {
            const copy = createFakeVideoFrame(
                timestamp,
                displayWidth,
                displayHeight,
                options
            );

            clones.push(copy);

            return copy;
        },
        clones,
        close: (): void => {
            closes += 1;
        },
        closedCount: (): number => closes,
        ...(options.codedHeight !== undefined
            ? { codedHeight: options.codedHeight }
            : {}),
        ...(options.codedWidth !== undefined
            ? { codedWidth: options.codedWidth }
            : {}),
        displayHeight,
        displayWidth,
        timestamp
    };
}

export interface FakeWebGl2Bundle {
    readonly gl: StreamWebGl2ContextLike;
    readonly lostCount: () => number;
    readonly ops: string[];
    readonly setLost: (isLost: boolean) => void;
}

export interface FakeWebGl2Options {
    readonly failFragment?: boolean | undefined;
    readonly failLink?: boolean | undefined;
    readonly failVertex?: boolean | undefined;
    readonly loseExtension?: boolean | undefined;
    readonly nullInfoLog?: boolean | undefined;
}

/**
 * Create an in-memory WebGL2RenderingContext fake.
 * @param options - Optional compile/link failure flags.
 * @returns Fake WebGL2 context and operation log.
 */
export function createFakeWebGl2(
    options: FakeWebGl2Options = {}
): FakeWebGl2Bundle {
    const ops: string[] = [];
    let isContextLost = false;
    let lost = 0;

    const gl: StreamWebGl2ContextLike = {
        activeTexture: (): void => {
            ops.push('activeTexture');
        },
        attachShader: (): void => {
            ops.push('attachShader');
        },
        bindTexture: (): void => {
            ops.push('bindTexture');
        },
        bindVertexArray: (): void => {
            ops.push('bindVertexArray');
        },
        CLAMP_TO_EDGE: 33_071,
        COMPILE_STATUS: 35_713,
        compileShader: (): void => {
            ops.push('compileShader');
        },
        createProgram: (): unknown => ({ kind: 'program' }),
        createShader: (type: number): unknown => ({ kind: 'shader', type }),
        createTexture: (): unknown => {
            ops.push('createTexture');

            return { kind: 'texture' };
        },
        createVertexArray: (): unknown => ({ kind: 'vao' }),
        deleteProgram: (): void => {
            ops.push('deleteProgram');
        },
        deleteShader: (): void => {
            ops.push('deleteShader');
        },
        deleteTexture: (): void => {
            ops.push('deleteTexture');
        },
        deleteVertexArray: (): void => {
            ops.push('deleteVertexArray');
        },
        drawArrays: (): void => {
            ops.push('drawArrays');
        },
        FRAGMENT_SHADER: 35_632,
        getExtension: (name: string): unknown => {
            if (
                name === 'WEBGL_lose_context' &&
                options.loseExtension !== false
            ) {
                return {
                    loseContext: (): void => {
                        lost += 1;
                    }
                };
            }

            return null;
        },
        getProgramInfoLog: (): string | null =>
            options.nullInfoLog === true ? null : 'link failed',
        getProgramParameter: (): unknown => options.failLink !== true,
        getShaderInfoLog: (): string | null =>
            options.nullInfoLog === true ? null : 'compile failed',
        getShaderParameter: (shader: unknown): unknown => {
            const type: unknown =
                typeof shader === 'object' && shader !== null
                    ? Reflect.get(shader, 'type')
                    : 0;

            if (type === 35_633 && options.failVertex === true) {
                return false;
            }

            if (type === 35_632 && options.failFragment === true) {
                return false;
            }

            return true;
        },
        getUniformLocation: (): unknown => ({ kind: 'uniform' }),
        isContextLost: (): boolean => isContextLost,
        LINEAR: 9729,
        LINK_STATUS: 35_714,
        linkProgram: (): void => {
            ops.push('linkProgram');
        },
        RGBA: 6408,
        shaderSource: (): void => {
            ops.push('shaderSource');
        },
        texImage2D: (): void => {
            ops.push('texImage2D');
        },
        texParameteri: (): void => {
            ops.push('texParameteri');
        },
        TEXTURE_2D: 3553,
        TEXTURE_MAG_FILTER: 10_240,
        TEXTURE_MIN_FILTER: 10_241,
        TEXTURE_WRAP_S: 10_242,
        TEXTURE_WRAP_T: 10_243,
        TEXTURE0: 33_984,
        TRIANGLES: 4,
        uniform1i: (): void => {
            ops.push('uniform1i');
        },
        UNSIGNED_BYTE: 5121,
        useProgram: (): void => {
            ops.push('useProgram');
        },
        VERTEX_SHADER: 35_633,
        viewport: (_x, _y, width, height): void => {
            ops.push(`viewport:${width}x${height}`);
        }
    };

    return {
        gl,
        lostCount: (): number => lost,
        ops,
        setLost: (isLost): void => {
            isContextLost = isLost;
        }
    };
}

export interface FakeWebGpuBundle {
    readonly adapter: StreamGpuAdapterLike;
    readonly context: StreamWebGpuContextLike;
    readonly destroyedCount: () => number;
    readonly device: StreamGpuDeviceLike;
    readonly loseDevice: () => void;
    readonly ops: string[];
    readonly unconfiguredCount: () => number;
}

/**
 * Create an in-memory WebGPU adapter, device and canvas context fake.
 * @param withUnconfigure - Whether the context exposes unconfigure().
 * @returns Fake WebGPU bundle.
 */
export function createFakeWebGpu(withUnconfigure = true): FakeWebGpuBundle {
    const ops: string[] = [];
    let destroyed = 0;
    let resolveLost: () => void = (): void => undefined;
    let unconfigured = 0;

    const device: StreamGpuDeviceLike = {
        createBindGroup: (): unknown => ({ kind: 'bindGroup' }),
        createCommandEncoder: () => ({
            beginRenderPass: () => ({
                draw: (vertices: number): void => {
                    ops.push(`draw:${vertices}`);
                },
                end: (): void => {
                    ops.push('passEnd');
                },
                setBindGroup: (): void => {
                    ops.push('setBindGroup');
                },
                setPipeline: (): void => {
                    ops.push('setPipeline');
                }
            }),
            finish: (): unknown => ({ kind: 'cmdBuf' })
        }),
        createRenderPipeline: () => ({
            getBindGroupLayout: (): unknown => ({ kind: 'layout' })
        }),
        createSampler: (): unknown => ({ kind: 'sampler' }),
        createShaderModule: (): unknown => ({ kind: 'module' }),
        destroy: (): void => {
            destroyed += 1;
        },
        importExternalTexture: (): unknown => {
            ops.push('importExternalTexture');

            return { kind: 'extTex' };
        },
        lost: new Promise<void>((resolve) => {
            resolveLost = resolve;
        }),
        queue: {
            submit: (): void => {
                ops.push('submit');
            }
        }
    };
    const adapter: StreamGpuAdapterLike = {
        info: {
            architecture: 'rdna',
            description: 'Fake GPU',
            device: 'fake-0',
            isFallbackAdapter: false,
            vendor: 'tinkernorth'
        },
        isFallbackAdapter: false,
        requestDevice: async (): Promise<StreamGpuDeviceLike> =>
            Promise.resolve(device)
    };
    const context: StreamWebGpuContextLike = {
        configure: (): void => {
            ops.push('configure');
        },
        getCurrentTexture: () => ({
            createView: (): unknown => ({ kind: 'view' })
        }),
        ...(withUnconfigure
            ? {
                  unconfigure: (): void => {
                      unconfigured += 1;
                  }
              }
            : {})
    };

    return {
        adapter,
        context,
        destroyedCount: (): number => destroyed,
        device,
        loseDevice: (): void => {
            resolveLost();
        },
        ops,
        unconfiguredCount: (): number => unconfigured
    };
}

export interface FakeAudioHandle extends StreamAudioHandle {
    readonly pauseCalls: () => number;
    readonly playCalls: () => number;
    readonly srcObjects: unknown[];
    readonly unmounted: () => boolean;
}

export interface FakeStageBundle {
    readonly audioHandles: FakeAudioHandle[];
    readonly drawnFrames: unknown[];
    readonly emitFirstPicture: () => void;
    readonly emitRvfc: (now: number, meta: VideoFrameMetadataLike) => void;
    readonly pauseCalls: () => number;
    readonly playCalls: () => number;
    readonly port: StreamStagePort;
    readonly rvfcCallbacks: readonly ((
        now: number,
        meta: VideoFrameMetadataLike
    ) => void)[];
    readonly setPlaybackQuality: (
        quality: VideoPlaybackQualityLike | null
    ) => void;
    readonly srcObjects: unknown[];
    /** How often a video or canvas was taken off the stage. */
    readonly surfaceUnmounts: () => number;
}

export interface FakeStageOptions {
    readonly canvasContext?: ((contextId: string) => unknown) | undefined;
    readonly hasRvfc?: boolean | undefined;
    readonly play?: (() => Promise<void>) | undefined;
}

/**
 * Create an in-memory StreamStagePort fake for session and renderer tests.
 * @param options - Optional canvas context factory and rVFC support toggle.
 * @returns Controllable FakeStageBundle.
 */
export function createFakeStage(
    options: FakeStageOptions = {}
): FakeStageBundle {
    const audioHandles: FakeAudioHandle[] = [];
    const drawnFrames: unknown[] = [];
    const rvfcCallbacks: ((
        now: number,
        meta: VideoFrameMetadataLike
    ) => void)[] = [];
    const srcObjects: unknown[] = [];
    let firstPictureCb: (() => void) | null = null;
    let height = 0;
    let nextRvfcId = 1;
    let pauses = 0;
    let playbackQuality: VideoPlaybackQualityLike | null = null;
    let plays = 0;
    let rvfcCb: ((now: number, meta: VideoFrameMetadataLike) => void) | null =
        null;
    let surfaceUnmounts = 0;
    let width = 0;

    const canvas: StreamCanvasHandle = {
        getContext: (contextId: string): unknown => {
            if (options.canvasContext !== undefined) {
                return options.canvasContext(contextId);
            }

            if (contextId === '2d') {
                return {
                    drawImage: (image: unknown): void => {
                        drawnFrames.push(image);
                    }
                };
            }

            return null;
        },
        getHeight: (): number => height,
        getWidth: (): number => width,
        resize: (nextWidth: number, nextHeight: number): void => {
            width = nextWidth;
            height = nextHeight;
        },
        unmount: (): void => {
            surfaceUnmounts += 1;
        }
    };
    const video: StreamVideoHandle = {
        cancelVideoFrameCallback: (): void => {
            rvfcCb = null;
        },
        getPlaybackQuality: (): VideoPlaybackQualityLike | null =>
            playbackQuality,
        hasRvfc: (): boolean => options.hasRvfc !== false,
        onFirstPicture: (listener): void => {
            firstPictureCb = listener;
        },
        pause: (): void => {
            pauses += 1;
        },
        play: async (): Promise<void> => {
            plays += 1;

            if (options.play !== undefined) {
                return options.play();
            }

            return Promise.resolve();
        },
        requestVideoFrameCallback: (onFrame): number => {
            rvfcCb = onFrame;
            rvfcCallbacks.push(onFrame);

            const id = nextRvfcId;

            nextRvfcId += 1;

            return id;
        },
        setSrcObject: (stream: unknown): void => {
            srcObjects.push(stream);
        },
        unmount: (): void => {
            surfaceUnmounts += 1;
        }
    };

    return {
        audioHandles,
        drawnFrames,
        emitFirstPicture: (): void => {
            const listener = firstPictureCb;

            firstPictureCb = null;
            listener?.();
        },
        emitRvfc: (now, meta): void => {
            const listener = rvfcCb;

            rvfcCb = null;
            listener?.(now, meta);
        },
        pauseCalls: (): number => pauses,
        playCalls: (): number => plays,
        port: {
            mountAudio: (): StreamAudioHandle => {
                const audioSrcObjects: unknown[] = [];
                let audioPauses = 0;
                let audioPlays = 0;
                let isUnmounted = false;
                const handle: FakeAudioHandle = {
                    pause: (): void => {
                        audioPauses += 1;
                    },
                    pauseCalls: (): number => audioPauses,
                    play: async (): Promise<void> => {
                        audioPlays += 1;

                        return Promise.resolve();
                    },
                    playCalls: (): number => audioPlays,
                    setSrcObject: (stream: unknown): void => {
                        audioSrcObjects.push(stream);
                    },
                    srcObjects: audioSrcObjects,
                    unmount: (): void => {
                        isUnmounted = true;
                    },
                    unmounted: (): boolean => isUnmounted
                };

                audioHandles.push(handle);

                return handle;
            },
            mountCanvas: (): StreamCanvasHandle => canvas,
            mountVideo: (): StreamVideoHandle => video
        },
        rvfcCallbacks,
        setPlaybackQuality: (quality): void => {
            playbackQuality = quality;
        },
        srcObjects,
        surfaceUnmounts: (): number => surfaceUnmounts
    };
}

export interface FakeAudioDecoderInstance {
    readonly closedCount: () => number;
    readonly configs: StreamAudioDecoderConfigLike[];
    readonly decodedChunks: unknown[];
    readonly emitError: (error: unknown) => void;
    readonly emitOutput: (data: StreamAudioDataLike) => void;
    readonly setCloseThrows: (throws: boolean) => void;
    readonly setDecodeThrows: (throws: boolean) => void;
    readonly setState: (state: string) => void;
}

export interface FakeEncodedAudioChunkRecord {
    readonly data: Uint8Array;
    readonly timestamp: number;
    readonly type: 'delta' | 'key';
}

export interface FakeAudioBufferSourceInstance {
    readonly connectedTo: unknown[];
    readonly disconnectCalls: () => number;
    readonly emitEnded: () => void;
    readonly onended: () => StreamAudioBufferSourceNodeLike['onended'];
    readonly startedAt: number[];
    readonly stopCalls: () => number;
}

export interface FakeAudioContextInstance {
    readonly closeCalls: () => number;
    readonly createdBuffers: {
        readonly channels: number;
        readonly data: Float32Array[];
        readonly duration: number;
        readonly length: number;
        readonly sampleRate: number;
    }[];
    readonly destination: StreamAudioDestinationLike;
    readonly resolveResume: () => void;
    readonly resumeCalls: () => number;
    readonly setCurrentTime: (seconds: number) => void;
    readonly setOutputLatency: (seconds: number | undefined) => void;
    readonly setState: (state: string) => void;
    readonly sources: FakeAudioBufferSourceInstance[];
}

export interface FakeMstgRecord {
    readonly kind: 'audio' | 'video';
    readonly resolveWrites: () => void;
    readonly setDesiredSize: (size: number | null | undefined) => void;
    readonly stopped: () => boolean;
    readonly writerClosed: () => boolean;
    readonly written: unknown[];
}

export interface FakeEncodedVideoChunkRecord {
    readonly data: Uint8Array;
    readonly timestamp: number;
    readonly type: 'delta' | 'key';
}

export interface FakeDecoderInstance {
    readonly closedCount: () => number;
    readonly configs: StreamVideoDecoderConfigLike[];
    readonly decodedChunks: unknown[];
    readonly emitError: (error: unknown) => void;
    readonly emitOutput: (frame: StreamVideoFrameLike) => void;
    readonly resetCount: () => number;
    readonly setCloseThrows: (throws: boolean) => void;
    readonly setDecodeQueueSize: (size: number) => void;
    readonly setDecodeThrows: (throws: boolean) => void;
    readonly setResetThrows: (throws: boolean) => void;
    readonly setState: (state: string) => void;
}

export interface FakeStreamEnv {
    readonly advanceTime: (ms: number) => void;
    readonly audioContexts: FakeAudioContextInstance[];
    readonly audioDecoders: FakeAudioDecoderInstance[];
    readonly decoders: FakeDecoderInstance[];
    readonly encodedAudioChunks: FakeEncodedAudioChunkRecord[];
    readonly encodedVideoChunks: FakeEncodedVideoChunkRecord[];
    readonly fireIntervals: () => void;
    readonly fireRaf: () => void;
    readonly fireTimeouts: () => void;
    readonly mstgGenerators: FakeMstgRecord[];
    readonly pcs: FakePeerConnection[];
    readonly scope: StreamScope;
    readonly streams: StreamMediaStreamLike[];
}

export interface FakeStreamEnvOptions {
    readonly audioContextCloseThrows?: boolean | undefined;
    readonly audioContextDeferResume?: boolean | undefined;
    readonly audioContextDestinationThrows?: boolean | undefined;
    readonly audioContextInitialState?: string | undefined;
    readonly audioContextMaxChannels?: number | undefined;
    readonly audioContextOutputLatency?: number | undefined;
    readonly audioContextResumeThrows?: boolean | undefined;
    readonly audioIsConfigSupported?:
        | ((config: StreamAudioDecoderConfigLike) => Promise<{
              readonly config?: StreamAudioDecoderConfigLike;
              readonly supported?: boolean;
          }>)
        | undefined;
    readonly audioMstgCtorThrows?: boolean | undefined;
    readonly audioSourceDisconnectThrows?: boolean | undefined;
    readonly audioSourceStopThrows?: boolean | undefined;
    readonly gpu?: unknown;
    readonly isConfigSupported?:
        | ((config: StreamVideoDecoderConfigLike) => Promise<{
              readonly config?: StreamVideoDecoderConfigLike;
              readonly supported?: boolean;
          }>)
        | undefined;
    readonly mstgCloseThrows?: boolean | undefined;
    readonly mstgDeferWrites?: boolean | undefined;
    readonly mstgDesiredSize?: number | null | undefined;
    readonly mstgWriteThrows?: boolean | undefined;
    readonly noAudioContext?: boolean | undefined;
    readonly noAudioDecoder?: boolean | undefined;
    readonly noEncodedAudioChunk?: boolean | undefined;
    readonly noEncodedVideoChunk?: boolean | undefined;
    readonly noMediaStream?: boolean | undefined;
    readonly noMstg?: boolean | undefined;
    readonly noPeerConnection?: boolean | undefined;
    readonly noVideoDecoder?: boolean | undefined;
    readonly pcOptions?: FakePeerConnectionOptions | undefined;
    readonly videoMstgCtorThrows?: boolean | undefined;
}

interface FakeEnvRecorders {
    readonly audioContexts: FakeAudioContextInstance[];
    readonly audioDecoders: FakeAudioDecoderInstance[];
    readonly decoders: FakeDecoderInstance[];
    readonly encodedAudioChunks: FakeEncodedAudioChunkRecord[];
    readonly encodedVideoChunks: FakeEncodedVideoChunkRecord[];
    readonly mstgGenerators: FakeMstgRecord[];
    readonly options: FakeStreamEnvOptions;
    readonly streams: StreamMediaStreamLike[];
}

interface FakeEncodedChunkInit {
    readonly data: Uint8Array;
    readonly timestamp: number;
    readonly type: 'delta' | 'key';
}

interface FakeVideoDecoderInit {
    readonly error: (error: unknown) => void;
    readonly output: (frame: StreamVideoFrameLike) => void;
}

interface FakeAudioDecoderInit {
    readonly error: (error: unknown) => void;
    readonly output: (data: StreamAudioDataLike) => void;
}

interface FakeConfigSupport<Config> {
    readonly config?: Config;
    readonly supported?: boolean;
}

/**
 * In-memory MediaStream stand-in.
 */
class FakeMediaStream implements StreamMediaStreamLike {
    private readonly tracks: StreamMediaTrackLike[] = [];

    public constructor(
        ctx: FakeEnvRecorders,
        initial?: readonly StreamMediaTrackLike[]
    ) {
        if (initial !== undefined) {
            for (const track of initial) {
                this.tracks.push(track);
            }
        }

        ctx.streams.push(this);
    }

    public addTrack(track: StreamMediaTrackLike): void {
        this.tracks.push(track);
    }

    public getTracks(): readonly StreamMediaTrackLike[] {
        return [...this.tracks];
    }
}

/**
 * In-memory EncodedVideoChunk stand-in.
 */
class FakeEncodedVideoChunk {
    public readonly data: Uint8Array;
    public readonly timestamp: number;
    public readonly type: 'delta' | 'key';

    public constructor(
        ctx: FakeEnvRecorders,
        init: {
            readonly data: Uint8Array;
            readonly timestamp: number;
            readonly type: 'delta' | 'key';
        }
    ) {
        this.data = init.data;
        this.timestamp = init.timestamp;
        this.type = init.type;
        ctx.encodedVideoChunks.push({
            data: init.data,
            timestamp: init.timestamp,
            type: init.type
        });
    }
}

/**
 * In-memory VideoDecoder stand-in.
 */
class FakeVideoDecoder implements StreamVideoDecoderLike {
    private closeCount = 0;
    private closeThrows = false;
    private readonly configs: StreamVideoDecoderConfigLike[] = [];
    private currentState = 'unconfigured';
    private readonly decodedChunks: unknown[] = [];
    private decodeThrows = false;
    private queueSize = 0;
    private resets = 0;
    private resetThrows = false;

    public constructor(
        ctx: FakeEnvRecorders,
        init: {
            readonly error: (error: unknown) => void;
            readonly output: (frame: StreamVideoFrameLike) => void;
        }
    ) {
        ctx.decoders.push({
            closedCount: (): number => this.closeCount,
            configs: this.configs,
            decodedChunks: this.decodedChunks,
            emitError: (error: unknown): void => {
                init.error(error);
            },
            emitOutput: (frame: StreamVideoFrameLike): void => {
                init.output(frame);
            },
            resetCount: (): number => this.resets,
            setCloseThrows: (throws: boolean): void => {
                this.closeThrows = throws;
            },
            setDecodeQueueSize: (size: number): void => {
                this.queueSize = size;
            },
            setDecodeThrows: (throws: boolean): void => {
                this.decodeThrows = throws;
            },
            setResetThrows: (throws: boolean): void => {
                this.resetThrows = throws;
            },
            setState: (state: string): void => {
                this.currentState = state;
            }
        });
    }

    public get decodeQueueSize(): number {
        return this.queueSize;
    }

    public get state(): string {
        return this.currentState;
    }

    public close(): void {
        this.closeCount += 1;
        this.currentState = 'closed';

        if (this.closeThrows) {
            throw new Error('decoder close failed');
        }
    }

    public configure(config: StreamVideoDecoderConfigLike): void {
        this.configs.push(config);
        this.currentState = 'configured';
    }

    public decode(chunk: unknown): void {
        if (this.decodeThrows) {
            throw new Error('decode failed');
        }

        this.decodedChunks.push(chunk);
    }

    public reset(): void {
        this.resets += 1;
        this.queueSize = 0;
        this.currentState = 'unconfigured';

        if (this.resetThrows) {
            throw new Error('decoder reset failed');
        }
    }
}

/**
 * In-memory EncodedAudioChunk stand-in.
 */
class FakeEncodedAudioChunk {
    public readonly data: Uint8Array;
    public readonly timestamp: number;
    public readonly type: 'delta' | 'key';

    public constructor(
        ctx: FakeEnvRecorders,
        init: {
            readonly data: Uint8Array;
            readonly timestamp: number;
            readonly type: 'delta' | 'key';
        }
    ) {
        this.data = init.data;
        this.timestamp = init.timestamp;
        this.type = init.type;
        ctx.encodedAudioChunks.push({
            data: init.data,
            timestamp: init.timestamp,
            type: init.type
        });
    }
}

/**
 * In-memory AudioDecoder stand-in.
 */
class FakeAudioDecoder implements StreamAudioDecoderLike {
    private closeCount = 0;
    private closeThrows = false;
    private readonly configs: StreamAudioDecoderConfigLike[] = [];
    private currentState = 'unconfigured';
    private readonly decodedChunks: unknown[] = [];
    private decodeThrows = false;
    private readonly queueSize = 0;

    public constructor(
        ctx: FakeEnvRecorders,
        init: {
            readonly error: (error: unknown) => void;
            readonly output: (data: StreamAudioDataLike) => void;
        }
    ) {
        ctx.audioDecoders.push({
            closedCount: (): number => this.closeCount,
            configs: this.configs,
            decodedChunks: this.decodedChunks,
            emitError: (error: unknown): void => {
                init.error(error);
            },
            emitOutput: (data: StreamAudioDataLike): void => {
                init.output(data);
            },
            setCloseThrows: (throws: boolean): void => {
                this.closeThrows = throws;
            },
            setDecodeThrows: (throws: boolean): void => {
                this.decodeThrows = throws;
            },
            setState: (state: string): void => {
                this.currentState = state;
            }
        });
    }

    public get decodeQueueSize(): number {
        return this.queueSize;
    }

    public get state(): string {
        return this.currentState;
    }

    public close(): void {
        this.closeCount += 1;
        this.currentState = 'closed';

        if (this.closeThrows) {
            throw new Error('audio decoder close failed');
        }
    }

    public configure(config: StreamAudioDecoderConfigLike): void {
        this.configs.push(config);
        this.currentState = 'configured';
    }

    public decode(chunk: unknown): void {
        if (this.decodeThrows) {
            throw new Error('audio decode failed');
        }

        this.decodedChunks.push(chunk);
    }
}

/**
 * In-memory AudioContext stand-in.
 */
class FakeAudioContext implements StreamAudioContextLike {
    private closeCount = 0;
    private readonly createdBuffers: FakeAudioContextInstance['createdBuffers'] =
        [];
    private currentSec = 0;
    private currentState: string;
    private latencySec: number | undefined;
    private readonly pendingResumes: (() => void)[] = [];
    private resumeCount = 0;
    private readonly sources: FakeAudioBufferSourceInstance[] = [];

    private readonly options: FakeStreamEnvOptions;

    public readonly destination: StreamAudioDestinationLike;

    public constructor(ctx: FakeEnvRecorders) {
        const { options } = ctx;

        this.options = options;
        this.currentState = options.audioContextInitialState ?? 'running';
        this.latencySec = options.audioContextOutputLatency;

        let channelCount = 2;
        const maxChannelCount = options.audioContextMaxChannels ?? 6;

        this.destination = {
            get channelCount(): number {
                return channelCount;
            },
            set channelCount(next: number) {
                if (options.audioContextDestinationThrows === true) {
                    throw new Error('channelCount immutable');
                }

                channelCount = next;
            },
            maxChannelCount
        };

        ctx.audioContexts.push({
            closeCalls: (): number => this.closeCount,
            createdBuffers: this.createdBuffers,
            destination: this.destination,
            resolveResume: (): void => {
                this.currentState = 'running';

                for (const resolve of this.pendingResumes.splice(0)) {
                    resolve();
                }
            },
            resumeCalls: (): number => this.resumeCount,
            setCurrentTime: (seconds: number): void => {
                this.currentSec = seconds;
            },
            setOutputLatency: (seconds: number | undefined): void => {
                this.latencySec = seconds;
            },
            setState: (state: string): void => {
                this.currentState = state;
            },
            sources: this.sources
        });
    }

    public get currentTime(): number {
        return this.currentSec;
    }

    public get outputLatency(): number | undefined {
        return this.latencySec;
    }

    public get state(): string {
        return this.currentState;
    }

    public async close(): Promise<void> {
        this.closeCount += 1;
        this.currentState = 'closed';

        if (this.options.audioContextCloseThrows === true) {
            return Promise.reject(new Error('audio context close failed'));
        }

        return Promise.resolve();
    }

    public createBuffer(
        numberOfChannels: number,
        length: number,
        sampleRate: number
    ): StreamAudioBufferLike {
        const data: Float32Array[] = [];

        for (let ch = 0; ch < numberOfChannels; ch += 1) {
            data.push(new Float32Array(length));
        }

        const duration = length / sampleRate;

        this.createdBuffers.push({
            channels: numberOfChannels,
            data,
            duration,
            length,
            sampleRate
        });

        return {
            duration,
            getChannelData: (channel: number): Float32Array =>
                data[channel] ?? new Float32Array(length),
            length,
            numberOfChannels,
            sampleRate
        };
    }

    public createBufferSource(): StreamAudioBufferSourceNodeLike {
        const connectedTo: unknown[] = [];
        const startedAt: number[] = [];
        let disconnectCount = 0;
        let stopCount = 0;

        const node: StreamAudioBufferSourceNodeLike = {
            buffer: null,
            connect: (destination: unknown): void => {
                connectedTo.push(destination);
            },
            disconnect: (): void => {
                disconnectCount += 1;

                if (this.options.audioSourceDisconnectThrows === true) {
                    throw new Error('disconnect failed');
                }
            },
            onended: null,
            start: (when?: number): void => {
                startedAt.push(when ?? 0);
            },
            stop: (): void => {
                stopCount += 1;

                if (this.options.audioSourceStopThrows === true) {
                    throw new Error('stop failed');
                }
            }
        };

        this.sources.push({
            connectedTo,
            disconnectCalls: (): number => disconnectCount,
            emitEnded: (): void => {
                node.onended?.();
            },
            onended: (): StreamAudioBufferSourceNodeLike['onended'] =>
                node.onended,
            startedAt,
            stopCalls: (): number => stopCount
        });

        return node;
    }

    public async resume(): Promise<void> {
        this.resumeCount += 1;

        if (this.options.audioContextResumeThrows === true) {
            return Promise.reject(new Error('resume blocked'));
        }

        if (this.options.audioContextDeferResume === true) {
            return new Promise<void>((resolve) => {
                this.pendingResumes.push(resolve);
            });
        }

        this.currentState = 'running';

        return Promise.resolve();
    }
}

/**
 * In-memory MediaStreamTrackGenerator stand-in.
 */
class FakeMstg implements StreamMstgLike {
    private desiredSize: number | null | undefined;
    private isStopped = false;
    private isWriterClosed = false;
    private readonly pendingResolvers: (() => void)[] = [];
    private readonly written: unknown[] = [];

    public readonly kind: 'audio' | 'video';
    public readonly writable: {
        readonly getWriter: () => StreamMstgWriterLike;
    };

    public constructor(
        ctx: FakeEnvRecorders,
        init: { readonly kind: 'audio' | 'video' }
    ) {
        const { options } = ctx;

        if (init.kind === 'audio' && options.audioMstgCtorThrows === true) {
            throw new Error('audio mstg unsupported');
        }

        if (init.kind === 'video' && options.videoMstgCtorThrows === true) {
            throw new Error('video mstg unsupported');
        }

        this.desiredSize = options.mstgDesiredSize;
        this.kind = init.kind;

        const readDesiredSize = (): number | null | undefined =>
            this.desiredSize;

        this.writable = {
            getWriter: (): StreamMstgWriterLike => ({
                close: async (): Promise<void> => {
                    this.isWriterClosed = true;

                    if (options.mstgCloseThrows === true) {
                        return Promise.reject(new Error('close failed'));
                    }

                    return Promise.resolve();
                },
                get desiredSize(): number | null | undefined {
                    return readDesiredSize();
                },
                write: async (frame: StreamVideoFrameLike): Promise<void> => {
                    this.written.push(frame);

                    if (options.mstgWriteThrows === true) {
                        return Promise.reject(new Error('write failed'));
                    }

                    if (options.mstgDeferWrites === true) {
                        return new Promise<void>((resolve) => {
                            this.pendingResolvers.push(resolve);
                        });
                    }

                    return Promise.resolve();
                }
            })
        };
        ctx.mstgGenerators.push({
            kind: init.kind,
            resolveWrites: (): void => {
                for (const resolve of this.pendingResolvers.splice(0)) {
                    resolve();
                }
            },
            setDesiredSize: (size: number | null | undefined): void => {
                this.desiredSize = size;
            },
            stopped: (): boolean => this.isStopped,
            writerClosed: (): boolean => this.isWriterClosed,
            written: this.written
        });
    }

    public stop(): void {
        this.isStopped = true;
    }
}

/**
 * Create a full deterministic browser StreamScope fake with controllable
 * clocks, rAF, timers, RTCPeerConnection, VideoDecoder, AudioDecoder,
 * AudioContext and MSTG.
 * @param options - Optional feature availability and behaviour hooks.
 * @returns Controllable FakeStreamEnv.
 */
export function createFakeStreamEnv(
    options: FakeStreamEnvOptions = {}
): FakeStreamEnv {
    const audioContexts: FakeAudioContextInstance[] = [];
    const audioDecoders: FakeAudioDecoderInstance[] = [];
    const decoders: FakeDecoderInstance[] = [];
    const encodedAudioChunks: FakeEncodedAudioChunkRecord[] = [];
    const encodedVideoChunks: FakeEncodedVideoChunkRecord[] = [];
    const intervals = new Map<number, () => void>();
    const mstgGenerators: FakeMstgRecord[] = [];
    const pcs: FakePeerConnection[] = [];
    const rafs = new Map<number, (time: number) => void>();
    const streams: StreamMediaStreamLike[] = [];
    const timeouts = new Map<number, () => void>();
    let nextId = 1;
    let nowMs = 1000;

    /**
     * In-memory RTCPeerConnection constructor factory.
     * @returns Fresh FakePeerConnection instance.
     */
    function FakeRtcPeerConnection(): FakePeerConnection {
        const pc = createFakePeerConnection(options.pcOptions);

        pcs.push(pc);

        return pc;
    }

    const ctx: FakeEnvRecorders = {
        audioContexts,
        audioDecoders,
        decoders,
        encodedAudioChunks,
        encodedVideoChunks,
        mstgGenerators,
        options,
        streams
    };

    /**
     * MediaStream constructor stand-in bound to this env.
     * @param initial - Optional initial tracks.
     * @returns Fresh FakeMediaStream.
     */
    function MediaStreamCtor(
        initial?: readonly StreamMediaTrackLike[]
    ): StreamMediaStreamLike {
        return new FakeMediaStream(ctx, initial);
    }

    /**
     * EncodedVideoChunk constructor stand-in bound to this env.
     * @param init - Chunk init dictionary.
     * @returns Fresh FakeEncodedVideoChunk.
     */
    function EncodedVideoChunkCtor(
        init: FakeEncodedChunkInit
    ): FakeEncodedVideoChunk {
        return new FakeEncodedVideoChunk(ctx, init);
    }

    /**
     * EncodedAudioChunk constructor stand-in bound to this env.
     * @param init - Chunk init dictionary.
     * @returns Fresh FakeEncodedAudioChunk.
     */
    function EncodedAudioChunkCtor(
        init: FakeEncodedChunkInit
    ): FakeEncodedAudioChunk {
        return new FakeEncodedAudioChunk(ctx, init);
    }

    /**
     * VideoDecoder constructor stand-in bound to this env.
     * @param init - Decoder output and error callbacks.
     * @returns Fresh FakeVideoDecoder.
     */
    function VideoDecoderCtor(
        init: FakeVideoDecoderInit
    ): StreamVideoDecoderLike {
        return new FakeVideoDecoder(ctx, init);
    }

    /**
     * AudioDecoder constructor stand-in bound to this env.
     * @param init - Decoder output and error callbacks.
     * @returns Fresh FakeAudioDecoder.
     */
    function AudioDecoderCtor(
        init: FakeAudioDecoderInit
    ): StreamAudioDecoderLike {
        return new FakeAudioDecoder(ctx, init);
    }

    /**
     * AudioContext constructor stand-in bound to this env.
     * @returns Fresh FakeAudioContext.
     */
    function AudioContextCtor(): StreamAudioContextLike {
        return new FakeAudioContext(ctx);
    }

    /**
     * MediaStreamTrackGenerator constructor stand-in bound to this env.
     * @param init - Generator init dictionary.
     * @param init.kind - Generator track kind.
     * @returns Fresh FakeMstg.
     */
    function MstgCtor(init: {
        readonly kind: 'audio' | 'video';
    }): StreamMstgLike {
        return new FakeMstg(ctx, init);
    }

    const VideoDecoderStatic = Object.assign(VideoDecoderCtor, {
        isConfigSupported: async (
            config: StreamVideoDecoderConfigLike
        ): Promise<FakeConfigSupport<StreamVideoDecoderConfigLike>> =>
            options.isConfigSupported === undefined
                ? { config, supported: true }
                : options.isConfigSupported(config)
    });
    const AudioDecoderStatic = Object.assign(AudioDecoderCtor, {
        isConfigSupported: async (
            config: StreamAudioDecoderConfigLike
        ): Promise<FakeConfigSupport<StreamAudioDecoderConfigLike>> =>
            options.audioIsConfigSupported === undefined
                ? { config, supported: true }
                : options.audioIsConfigSupported(config)
    });

    const scope: StreamScope = {
        ...(options.noAudioContext === true
            ? {}
            : { AudioContext: AudioContextCtor }),
        ...(options.noAudioDecoder === true
            ? {}
            : { AudioDecoder: AudioDecoderStatic }),
        cancelAnimationFrame: (id: number): void => {
            rafs.delete(id);
        },
        clearInterval: (id: number): void => {
            intervals.delete(id);
        },
        clearTimeout: (id: number): void => {
            timeouts.delete(id);
        },
        ...(options.noEncodedAudioChunk === true
            ? {}
            : { EncodedAudioChunk: EncodedAudioChunkCtor }),
        ...(options.noEncodedVideoChunk === true
            ? {}
            : { EncodedVideoChunk: EncodedVideoChunkCtor }),
        GPUTextureUsage: { RENDER_ATTACHMENT: 0x10 },
        ...(options.noMediaStream === true
            ? {}
            : { MediaStream: MediaStreamCtor }),
        ...(options.noMstg === true
            ? {}
            : { MediaStreamTrackGenerator: MstgCtor }),
        navigator: options.gpu === undefined ? {} : { gpu: options.gpu },
        performance: {
            now: (): number => nowMs
        },
        requestAnimationFrame: (onTick: (time: number) => void): number => {
            const id = nextId;

            nextId += 1;
            rafs.set(id, onTick);

            return id;
        },
        ...(options.noPeerConnection === true
            ? {}
            : { RTCPeerConnection: FakeRtcPeerConnection }),
        setInterval: (handler: () => void): number => {
            const id = nextId;

            nextId += 1;
            intervals.set(id, handler);

            return id;
        },
        setTimeout: (handler: () => void): number => {
            const id = nextId;

            nextId += 1;
            timeouts.set(id, handler);

            return id;
        },
        ...(options.noVideoDecoder === true
            ? {}
            : { VideoDecoder: VideoDecoderStatic })
    };

    return {
        advanceTime: (ms: number): void => {
            nowMs += ms;
        },
        audioContexts,
        audioDecoders,
        decoders,
        encodedAudioChunks,
        encodedVideoChunks,
        fireIntervals: (): void => {
            for (const handler of [...intervals.values()]) {
                handler();
            }
        },
        fireRaf: (): void => {
            const pending = [...rafs.entries()];

            rafs.clear();

            for (const [, onTick] of pending) {
                onTick(nowMs);
            }
        },
        fireTimeouts: (): void => {
            const pending = [...timeouts.entries()];

            timeouts.clear();

            for (const [, handler] of pending) {
                handler();
            }
        },
        mstgGenerators,
        pcs,
        scope,
        streams
    };
}
