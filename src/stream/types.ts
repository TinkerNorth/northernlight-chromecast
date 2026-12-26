import type {
    ResolvedAudioRenderMode,
    StreamHealth,
    StreamIceOutgoing,
    StreamKeyframeOutgoing,
    StreamMode,
    StreamPresentMode,
    StreamRenderMode,
    StreamState,
    WebCodecsAudioRenderMode,
    WebCodecsDcMetrics,
    WebCodecsRenderMode,
    WebGpuAdapterInfo,
    WebRtcMediaMetrics
} from '../domain/protocol';
import type { StatsReportLike } from '../domain/webrtcStats';

export interface StreamIceInput {
    readonly candidate: string | null;
    readonly sdpMid: string | null;
    readonly sdpMLineIndex: number | null;
}

export interface StreamStartRequest {
    readonly audio: boolean;
    readonly audioRender: WebCodecsAudioRenderMode;
    readonly dcAudio: boolean;
    readonly frameKeepalive: boolean;
    readonly hintMs: number | null;
    readonly mode: StreamMode;
    readonly onHealth: (health: StreamHealth) => void;
    readonly onIceCandidate: (candidate: StreamIceOutgoing) => void;
    readonly onKeyframeRequest: (request: StreamKeyframeOutgoing) => void;
    readonly onRendering: () => void;
    readonly present: StreamPresentMode;
    readonly render: StreamRenderMode;
    readonly sessionId: string;
    readonly unorderedVideo: boolean;
    readonly videoSyncDelayMs: number;
}

export interface StreamOfferResult {
    readonly sdp: string;
    readonly sessionId: string;
}

export interface StreamMetricsSnapshot {
    readonly metrics: WebCodecsDcMetrics | WebRtcMediaMetrics | null;
    readonly mode: StreamMode | null;
    readonly sessionId: string | null;
    readonly state: StreamState;
}

export interface StreamEnginePort {
    readonly addIceCandidate: (
        sessionId: string,
        candidate: StreamIceInput
    ) => Promise<void>;
    readonly applyAnswer: (sessionId: string, sdp: string) => Promise<void>;
    readonly getMetrics: () => Promise<StreamMetricsSnapshot>;
    readonly setSyncDelay: (videoSyncDelayMs: number) => void;
    readonly start: (request: StreamStartRequest) => Promise<StreamOfferResult>;
    readonly stop: () => void;
}

export interface ActiveStreamSession {
    readonly addIceCandidate: (candidate: StreamIceInput) => Promise<void>;
    readonly applyAnswer: (sdp: string) => Promise<void>;
    readonly getMetrics: () => Promise<StreamMetricsSnapshot>;
    readonly sessionId: string;
    readonly setSyncDelay: (videoSyncDelayMs: number) => void;
    readonly stop: () => void;
}

export interface VideoPlaybackQualityLike {
    readonly droppedVideoFrames: number;
    readonly totalVideoFrames: number;
}

export interface VideoFrameMetadataLike {
    readonly expectedDisplayTime?: number;
    readonly presentationTime?: number;
    readonly receiveTime?: number;
    readonly rtpTimestamp?: number;
}

export interface StreamVideoHandle {
    readonly cancelVideoFrameCallback: (handle: number) => void;
    readonly getPlaybackQuality: () => VideoPlaybackQualityLike | null;
    readonly hasRvfc: () => boolean;
    readonly onFirstPicture: (listener: () => void) => void;
    readonly pause: () => void;
    readonly play: () => Promise<void>;
    readonly requestVideoFrameCallback: (
        callback: (now: number, metadata: VideoFrameMetadataLike) => void
    ) => number;
    readonly setSrcObject: (stream: unknown) => void;
    readonly unmount: () => void;
}

export interface StreamAudioHandle {
    readonly pause: () => void;
    readonly play: () => Promise<void>;
    readonly setSrcObject: (stream: unknown) => void;
    readonly unmount: () => void;
}

export interface StreamCanvasHandle {
    readonly getContext: (contextId: string, options?: object) => unknown;
    readonly getHeight: () => number;
    readonly getWidth: () => number;
    readonly resize: (width: number, height: number) => void;
    readonly unmount: () => void;
}

/**
 * Where sessions put their elements. There is no way to clear it: a mount can
 * only be undone through the handle it returned.
 */
export interface StreamStagePort {
    readonly mountAudio: () => StreamAudioHandle;
    readonly mountCanvas: () => StreamCanvasHandle;
    readonly mountVideo: (muted: boolean) => StreamVideoHandle;
}

export interface StreamVideoFrameLike {
    readonly clone: () => StreamVideoFrameLike;
    readonly close: () => void;
    readonly codedHeight?: number | undefined;
    readonly codedWidth?: number | undefined;
    readonly displayHeight: number;
    readonly displayWidth: number;
    readonly timestamp: number;
}

export interface StreamCanvas2dContextLike {
    readonly drawImage: (
        image: unknown,
        dx: number,
        dy: number,
        dw: number,
        dh: number
    ) => void;
}

export interface StreamWebGl2ContextLike {
    readonly CLAMP_TO_EDGE: number;
    readonly COMPILE_STATUS: number;
    readonly FRAGMENT_SHADER: number;
    readonly LINEAR: number;
    readonly LINK_STATUS: number;
    readonly RGBA: number;
    readonly TEXTURE0: number;
    readonly TEXTURE_2D: number;
    readonly TEXTURE_MAG_FILTER: number;
    readonly TEXTURE_MIN_FILTER: number;
    readonly TEXTURE_WRAP_S: number;
    readonly TEXTURE_WRAP_T: number;
    readonly TRIANGLES: number;
    readonly UNSIGNED_BYTE: number;
    readonly VERTEX_SHADER: number;
    readonly activeTexture: (texture: number) => void;
    readonly attachShader: (program: unknown, shader: unknown) => void;
    readonly bindTexture: (target: number, texture: unknown) => void;
    readonly bindVertexArray: (vao: unknown) => void;
    readonly compileShader: (shader: unknown) => void;
    readonly createProgram: () => unknown;
    readonly createShader: (type: number) => unknown;
    readonly createTexture: () => unknown;
    readonly createVertexArray: () => unknown;
    readonly deleteProgram: (program: unknown) => void;
    readonly deleteShader: (shader: unknown) => void;
    readonly deleteTexture: (texture: unknown) => void;
    readonly deleteVertexArray: (vao: unknown) => void;
    readonly drawArrays: (mode: number, first: number, count: number) => void;
    readonly getExtension: (name: string) => unknown;
    readonly getProgramInfoLog: (program: unknown) => string | null;
    readonly getProgramParameter: (program: unknown, pname: number) => unknown;
    readonly getShaderInfoLog: (shader: unknown) => string | null;
    readonly getShaderParameter: (shader: unknown, pname: number) => unknown;
    readonly getUniformLocation: (program: unknown, name: string) => unknown;
    readonly isContextLost: () => boolean;
    readonly linkProgram: (program: unknown) => void;
    readonly shaderSource: (shader: unknown, source: string) => void;
    readonly texImage2D: (
        target: number,
        level: number,
        internalformat: number,
        format: number,
        type: number,
        source: unknown
    ) => void;
    readonly texParameteri: (
        target: number,
        pname: number,
        param: number
    ) => void;
    readonly uniform1i: (location: unknown, value: number) => void;
    readonly useProgram: (program: unknown) => void;
    readonly viewport: (
        x: number,
        y: number,
        width: number,
        height: number
    ) => void;
}

export interface StreamGpuRenderPassLike {
    readonly draw: (vertexCount: number) => void;
    readonly end: () => void;
    readonly setBindGroup: (index: number, bindGroup: unknown) => void;
    readonly setPipeline: (pipeline: unknown) => void;
}

export interface StreamGpuCommandEncoderLike {
    readonly beginRenderPass: (descriptor: object) => StreamGpuRenderPassLike;
    readonly finish: () => unknown;
}

export interface StreamGpuPipelineLike {
    readonly getBindGroupLayout: (index: number) => unknown;
}

export interface StreamGpuDeviceLike {
    readonly createBindGroup: (descriptor: object) => unknown;
    readonly createCommandEncoder: () => StreamGpuCommandEncoderLike;
    readonly createRenderPipeline: (
        descriptor: object
    ) => StreamGpuPipelineLike;
    readonly createSampler: (descriptor: object) => unknown;
    readonly createShaderModule: (descriptor: object) => unknown;
    readonly destroy: () => void;
    readonly importExternalTexture: (descriptor: object) => unknown;
    readonly lost: Promise<unknown>;
    readonly queue: {
        readonly submit: (commandBuffers: readonly unknown[]) => void;
    };
}

export interface StreamGpuAdapterLike {
    readonly info?: {
        readonly architecture?: string;
        readonly description?: string;
        readonly device?: string;
        readonly isFallbackAdapter?: boolean;
        readonly vendor?: string;
    };
    readonly isFallbackAdapter?: boolean;
    readonly requestDevice: () => Promise<StreamGpuDeviceLike>;
}

export interface StreamGpuLike {
    readonly getPreferredCanvasFormat: () => string;
    readonly requestAdapter: (
        options?: object
    ) => Promise<StreamGpuAdapterLike | null>;
}

export interface StreamWebGpuContextLike {
    readonly configure: (configuration: object) => void;
    readonly getCurrentTexture: () => { readonly createView: () => unknown };
    readonly unconfigure?: () => void;
}

export interface StreamMstgWriterLike {
    readonly close: () => Promise<void>;
    readonly desiredSize?: number | null | undefined;
    readonly write: (frame: StreamVideoFrameLike) => Promise<void>;
}

export interface StreamMstgLike {
    readonly stop: () => void;
    readonly writable: { readonly getWriter: () => StreamMstgWriterLike };
}

export type StreamMstgCtor = new (options: {
    readonly kind: 'video';
}) => StreamMstgLike;

export interface StreamMediaTrackLike {
    readonly kind: string;
    readonly stop?: () => void;
}

export interface StreamMediaStreamLike {
    readonly addTrack: (track: StreamMediaTrackLike) => void;
    readonly getTracks: () => readonly StreamMediaTrackLike[];
}

export type StreamMediaStreamCtor = new (
    tracks?: readonly unknown[]
) => StreamMediaStreamLike;

export interface StreamDataChannelLike {
    binaryType: string;
    readonly close: () => void;
    readonly label: string;
    readonly maxPacketLifeTime?: number | null;
    readonly maxRetransmits?: number | null;
    onmessage: ((event: { readonly data: unknown }) => void) | null;
    onopen: (() => void) | null;
    readonly ordered?: boolean;
    readonly readyState: string;
    readonly send: (data: ArrayBufferView | string) => void;
}

export interface StreamRtpReceiverLike {
    jitterBufferTarget?: number | null;
    playoutDelayHint?: number | null;
}

export interface StreamTransceiverLike {
    readonly receiver: StreamRtpReceiverLike;
}

export interface StreamIceCandidateLike {
    readonly candidate: string;
    readonly sdpMid?: string | null;
    readonly sdpMLineIndex?: number | null;
}

export interface StreamPeerConnectionLike {
    readonly addIceCandidate: (
        candidate?: RTCIceCandidateInit | null
    ) => Promise<void>;
    readonly addTransceiver: (
        kind: 'audio' | 'video',
        init: { readonly direction: 'recvonly' }
    ) => StreamTransceiverLike;
    readonly close: () => void;
    readonly connectionState?: string | undefined;
    readonly createDataChannel: (
        label: string,
        init?: {
            readonly maxPacketLifeTime?: number;
            readonly maxRetransmits?: number;
            readonly ordered?: boolean;
        }
    ) => StreamDataChannelLike;
    readonly createOffer: () => Promise<{ readonly sdp?: string }>;
    readonly getStats: () => Promise<StatsReportLike>;
    readonly iceConnectionState?: string | undefined;
    onconnectionstatechange: (() => void) | null;
    ondatachannel:
        ((event: { readonly channel: StreamDataChannelLike }) => void) | null;
    onicecandidate:
        | ((event: {
              readonly candidate: StreamIceCandidateLike | null;
          }) => void)
        | null;
    oniceconnectionstatechange: (() => void) | null;
    ontrack:
        | ((event: {
              readonly receiver?: StreamRtpReceiverLike;
              readonly track: StreamMediaTrackLike;
          }) => void)
        | null;
    readonly setLocalDescription: (description: {
        readonly sdp?: string;
        readonly type: 'offer';
    }) => Promise<void>;
    readonly setRemoteDescription: (description: {
        readonly sdp: string;
        readonly type: 'answer';
    }) => Promise<void>;
}

export type StreamPeerConnectionCtor = new (configuration: {
    readonly iceServers: readonly unknown[];
}) => StreamPeerConnectionLike;

export interface StreamVideoDecoderConfigLike {
    readonly codec: string;
    readonly description?: Uint8Array;
    readonly hardwareAcceleration?: string;
    readonly optimizeForLatency?: boolean;
}

export interface StreamVideoDecoderLike {
    readonly close: () => void;
    readonly configure: (config: StreamVideoDecoderConfigLike) => void;
    readonly decode: (chunk: unknown) => void;
    readonly decodeQueueSize: number;
    readonly reset: () => void;
    readonly state: string;
}

export interface StreamVideoDecoderStatic {
    new (init: {
        readonly error: (error: unknown) => void;
        readonly output: (frame: StreamVideoFrameLike) => void;
    }): StreamVideoDecoderLike;
    readonly isConfigSupported: (
        config: StreamVideoDecoderConfigLike
    ) => Promise<{
        readonly config?: StreamVideoDecoderConfigLike;
        readonly supported?: boolean;
    }>;
}

export type StreamEncodedVideoChunkCtor = new (init: {
    readonly data: Uint8Array;
    readonly timestamp: number;
    readonly type: 'delta' | 'key';
}) => unknown;

export interface StreamAudioDataCopyOptionsLike {
    readonly format?: string;
    readonly planeIndex: number;
}

export interface StreamAudioDataLike {
    readonly clone: () => StreamAudioDataLike;
    readonly close: () => void;
    readonly copyTo: (
        destination: Float32Array,
        options: StreamAudioDataCopyOptionsLike
    ) => void;
    readonly duration: number;
    readonly numberOfChannels: number;
    readonly numberOfFrames: number;
    readonly sampleRate: number;
    readonly timestamp: number;
}

export interface StreamAudioDecoderConfigLike {
    readonly codec: string;
    readonly description?: Uint8Array;
    readonly numberOfChannels: number;
    readonly sampleRate: number;
}

export interface StreamAudioDecoderLike {
    readonly close: () => void;
    readonly configure: (config: StreamAudioDecoderConfigLike) => void;
    readonly decode: (chunk: unknown) => void;
    readonly decodeQueueSize: number;
    readonly state: string;
}

export interface StreamAudioDecoderStatic {
    new (init: {
        readonly error: (error: unknown) => void;
        readonly output: (data: StreamAudioDataLike) => void;
    }): StreamAudioDecoderLike;
    readonly isConfigSupported: (
        config: StreamAudioDecoderConfigLike
    ) => Promise<{
        readonly config?: StreamAudioDecoderConfigLike;
        readonly supported?: boolean;
    }>;
}

export type StreamEncodedAudioChunkCtor = new (init: {
    readonly data: Uint8Array;
    readonly timestamp: number;
    readonly type: 'delta' | 'key';
}) => unknown;

export interface StreamAudioMstgWriterLike {
    readonly close: () => Promise<void>;
    readonly desiredSize?: number | null | undefined;
    readonly write: (data: StreamAudioDataLike) => Promise<void>;
}

export interface StreamAudioMstgLike {
    readonly stop: () => void;
    readonly writable: { readonly getWriter: () => StreamAudioMstgWriterLike };
}

export type StreamAudioMstgCtor = new (options: {
    readonly kind: 'audio';
}) => StreamAudioMstgLike;

export interface StreamAudioBufferLike {
    readonly duration: number;
    readonly getChannelData: (channel: number) => Float32Array;
    readonly length: number;
    readonly numberOfChannels: number;
    readonly sampleRate: number;
}

export interface StreamAudioBufferSourceNodeLike {
    buffer: StreamAudioBufferLike | null;
    readonly connect: (destination: unknown) => void;
    readonly disconnect: () => void;
    onended: ((this: StreamAudioBufferSourceNodeLike) => void) | null;
    readonly start: (when?: number) => void;
    readonly stop: () => void;
}

export interface StreamAudioDestinationLike {
    channelCount: number;
    readonly maxChannelCount: number;
}

export interface StreamAudioContextLike {
    readonly close: () => Promise<void>;
    readonly createBuffer: (
        numberOfChannels: number,
        length: number,
        sampleRate: number
    ) => StreamAudioBufferLike;
    readonly createBufferSource: () => StreamAudioBufferSourceNodeLike;
    readonly currentTime: number;
    readonly destination: StreamAudioDestinationLike;
    readonly outputLatency?: number | undefined;
    readonly resume: () => Promise<void>;
    readonly state: string;
}

export type StreamAudioContextCtor = new (options?: {
    readonly latencyHint?: 'balanced' | 'interactive' | 'playback';
}) => StreamAudioContextLike;

export interface StreamAudioSink {
    readonly destroy: () => void;
    readonly droppedCount: () => number;
    readonly mode: ResolvedAudioRenderMode;
    readonly outputLatencyMs: () => number | null;
    readonly play: (audioData: StreamAudioDataLike) => void;
}

export interface StreamFrameRenderer {
    readonly destroy: () => void;
    /** Frames that reached the screen so far. */
    readonly drawnCount: () => number;
    readonly droppedCount?: () => number;
    readonly getPlaybackQuality?: () => VideoPlaybackQualityLike | null;
    readonly kind: WebCodecsRenderMode;
    readonly render: (frame: StreamVideoFrameLike) => void;
    readonly webgpuAdapter: WebGpuAdapterInfo | null;
}

export interface StreamScope {
    readonly AudioContext?: unknown;
    readonly AudioDecoder?: unknown;
    readonly cancelAnimationFrame: (id: number) => void;
    readonly clearInterval: (id: number) => void;
    readonly clearTimeout: (id: number) => void;
    readonly EncodedAudioChunk?: unknown;
    readonly EncodedVideoChunk?: unknown;
    readonly GPUTextureUsage?: unknown;
    readonly MediaStream?: unknown;
    readonly MediaStreamTrackGenerator?: unknown;
    readonly navigator: { readonly gpu?: unknown };
    readonly performance: { readonly now: () => number };
    readonly requestAnimationFrame: (
        callback: (time: number) => void
    ) => number;
    readonly RTCPeerConnection?: unknown;
    readonly setInterval: (handler: () => void, timeout: number) => number;
    readonly setTimeout: (handler: () => void, timeout: number) => number;
    readonly VideoDecoder?: unknown;
}
