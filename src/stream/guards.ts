import type { StreamState, WebGpuAdapterInfo } from '../domain/protocol';
import { describeError } from '../domain/report';
import type {
    StreamAudioContextCtor,
    StreamAudioDecoderStatic,
    StreamAudioMstgCtor,
    StreamCanvas2dContextLike,
    StreamEncodedAudioChunkCtor,
    StreamEncodedVideoChunkCtor,
    StreamGpuAdapterLike,
    StreamGpuLike,
    StreamMediaStreamCtor,
    StreamMstgCtor,
    StreamPeerConnectionCtor,
    StreamPeerConnectionLike,
    StreamRtpReceiverLike,
    StreamScope,
    StreamVideoDecoderStatic,
    StreamWebGl2ContextLike,
    StreamWebGpuContextLike
} from './types';

const GPU_RENDER_ATTACHMENT_FALLBACK = 0x10;

const WEBGL2_METHODS = Object.freeze([
    'activeTexture',
    'attachShader',
    'bindTexture',
    'bindVertexArray',
    'compileShader',
    'createProgram',
    'createShader',
    'createTexture',
    'createVertexArray',
    'deleteProgram',
    'deleteShader',
    'deleteTexture',
    'deleteVertexArray',
    'drawArrays',
    'getExtension',
    'getProgramInfoLog',
    'getProgramParameter',
    'getShaderInfoLog',
    'getShaderParameter',
    'getUniformLocation',
    'isContextLost',
    'linkProgram',
    'shaderSource',
    'texImage2D',
    'texParameteri',
    'uniform1i',
    'useProgram',
    'viewport'
] as const);

/**
 * Build the error for something this device cannot do. It carries the
 * platform's own name for that, NotSupportedError, so the receiver can tell a
 * sender that asking again the same way cannot help.
 * @param message - What is not supported.
 * @returns Error named NotSupportedError.
 */
export function unsupportedError(message: string): Error {
    const error = new Error(message);

    error.name = 'NotSupportedError';

    return error;
}

/**
 * Tell whether an unknown value is a non-null object.
 * @param value - Candidate value.
 * @returns True when value is a non-null object.
 */
function isObject(value: unknown): value is object {
    return typeof value === 'object' && value !== null;
}

/**
 * Tell whether an object exposes a callable method by name.
 * @param value - Candidate object.
 * @param name - Method name.
 * @returns True when value[name] is a function.
 */
export function hasMethod(value: unknown, name: string): boolean {
    return isObject(value) && typeof Reflect.get(value, name) === 'function';
}

/**
 * Tell whether an unknown value is a callable function.
 * @param value - Candidate value.
 * @returns True when typeof value === 'function'.
 */
function isFunction(value: unknown): value is (...args: never[]) => unknown {
    return typeof value === 'function';
}

/**
 * Tell whether a value is a WebCodecs decoder static constructor.
 * @param value - Candidate value.
 * @returns True when callable and exposes isConfigSupported.
 */
function isDecoderStatic(value: unknown): boolean {
    return (
        isFunction(value) && isFunction(Reflect.get(value, 'isConfigSupported'))
    );
}

/**
 * Narrow an unknown constructor value to RTCPeerConnection.
 * @param value - Candidate scope property.
 * @returns True when callable.
 */
export function isPeerConnectionCtor(
    value: unknown
): value is StreamPeerConnectionCtor {
    return isFunction(value);
}

/**
 * Narrow an unknown constructor value to MediaStream.
 * @param value - Candidate scope property.
 * @returns True when callable.
 */
export function isMediaStreamCtor(
    value: unknown
): value is StreamMediaStreamCtor {
    return isFunction(value);
}

/**
 * Narrow an unknown value to the WebCodecs VideoDecoder static constructor.
 * @param value - Candidate scope property.
 * @returns True when callable and exposes isConfigSupported.
 */
export function isVideoDecoderStatic(
    value: unknown
): value is StreamVideoDecoderStatic {
    return isDecoderStatic(value);
}

/**
 * Narrow an unknown value to the WebCodecs EncodedVideoChunk constructor.
 * @param value - Candidate scope property.
 * @returns True when callable.
 */
export function isEncodedVideoChunkCtor(
    value: unknown
): value is StreamEncodedVideoChunkCtor {
    return isFunction(value);
}

/**
 * Narrow an unknown value to MediaStreamTrackGenerator constructor.
 * @param value - Candidate scope property.
 * @returns True when callable.
 */
export function isMstgCtor(value: unknown): value is StreamMstgCtor {
    return isFunction(value);
}

/**
 * Narrow an unknown value to the WebCodecs AudioDecoder static constructor.
 * @param value - Candidate scope property.
 * @returns True when callable and exposes isConfigSupported.
 */
export function isAudioDecoderStatic(
    value: unknown
): value is StreamAudioDecoderStatic {
    return isDecoderStatic(value);
}

/**
 * Narrow an unknown value to the WebCodecs EncodedAudioChunk constructor.
 * @param value - Candidate scope property.
 * @returns True when callable.
 */
export function isEncodedAudioChunkCtor(
    value: unknown
): value is StreamEncodedAudioChunkCtor {
    return isFunction(value);
}

/**
 * Narrow an unknown value to the Web Audio AudioContext constructor.
 * @param value - Candidate scope property.
 * @returns True when callable.
 */
export function isAudioContextCtor(
    value: unknown
): value is StreamAudioContextCtor {
    return isFunction(value);
}

/**
 * Narrow an unknown value to the audio MediaStreamTrackGenerator constructor.
 * @param value - Candidate scope property.
 * @returns True when callable.
 */
export function isAudioMstgCtor(value: unknown): value is StreamAudioMstgCtor {
    return isFunction(value);
}

/**
 * Narrow a canvas rendering context to 2D.
 * @param value - Value returned by canvas.getContext('2d').
 * @returns True when drawImage is callable.
 */
export function isCanvas2dContext(
    value: unknown
): value is StreamCanvas2dContextLike {
    return hasMethod(value, 'drawImage');
}

/**
 * Narrow a canvas rendering context to WebGL2.
 * @param value - Value returned by canvas.getContext('webgl2').
 * @returns True when all required WebGL2 methods are present.
 */
export function isWebGl2Context(
    value: unknown
): value is StreamWebGl2ContextLike {
    return (
        isObject(value) &&
        WEBGL2_METHODS.every((name) => hasMethod(value, name))
    );
}

/**
 * Narrow navigator.gpu to the WebGPU entry point.
 * @param value - Value read from navigator.gpu.
 * @returns True when requestAdapter and getPreferredCanvasFormat exist.
 */
export function isGpuLike(value: unknown): value is StreamGpuLike {
    return (
        hasMethod(value, 'requestAdapter') &&
        hasMethod(value, 'getPreferredCanvasFormat')
    );
}

/**
 * Narrow a canvas rendering context to WebGPU.
 * @param value - Value returned by canvas.getContext('webgpu').
 * @returns True when configure and getCurrentTexture are callable.
 */
export function isWebGpuContext(
    value: unknown
): value is StreamWebGpuContextLike {
    return (
        hasMethod(value, 'configure') && hasMethod(value, 'getCurrentTexture')
    );
}

/**
 * Read GPUTextureUsage.RENDER_ATTACHMENT without relying on globals.
 * @param gpuTextureUsage - Candidate GPUTextureUsage object from scope.
 * @returns Numeric RENDER_ATTACHMENT flag.
 */
export function readRenderAttachmentUsage(gpuTextureUsage: unknown): number {
    if (isObject(gpuTextureUsage)) {
        const value: unknown = Reflect.get(
            gpuTextureUsage,
            'RENDER_ATTACHMENT'
        );

        if (typeof value === 'number' && Number.isFinite(value)) {
            return value;
        }
    }

    return GPU_RENDER_ATTACHMENT_FALLBACK;
}

/**
 * Convert an ArrayBuffer or ArrayBufferView DataChannel payload to Uint8Array.
 * @param data - Raw event.data delivered by RTCDataChannel.
 * @returns Uint8Array view over binary bytes, or null for non-binary payloads.
 */
export function toBinaryBytes(data: unknown): Uint8Array | null {
    if (data instanceof Uint8Array) {
        return data;
    }

    if (data instanceof ArrayBuffer) {
        return new Uint8Array(data);
    }

    if (ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }

    return null;
}

/**
 * Extract frozen WebGPU adapter metadata from a resolved GPUAdapter.
 * @param adapter - Resolved WebGPU adapter.
 * @returns Frozen WebGpuAdapterInfo.
 */
export function readWebGpuAdapterInfo(
    adapter: StreamGpuAdapterLike
): WebGpuAdapterInfo {
    const info = adapter.info;

    return Object.freeze({
        architecture: info?.architecture ?? '',
        available: true,
        description: info?.description ?? '',
        device: info?.device ?? '',
        isFallbackAdapter:
            adapter.isFallbackAdapter === true ||
            info?.isFallbackAdapter === true,
        reason: null,
        vendor: info?.vendor ?? ''
    });
}

/**
 * Build a frozen unavailable WebGpuAdapterInfo carrying a reason.
 * @param reason - Why WebGPU is unavailable.
 * @returns Frozen WebGpuAdapterInfo.
 */
function unavailableAdapter(reason: string): WebGpuAdapterInfo {
    return Object.freeze({
        architecture: '',
        available: false,
        description: '',
        device: '',
        isFallbackAdapter: false,
        reason,
        vendor: ''
    });
}

/**
 * Probe WebGPU adapter availability without throwing on unsupported platforms.
 * @param scope - Injected browser scope.
 * @returns Frozen WebGpuAdapterInfo.
 */
export async function probeWebGpuAdapter(
    scope: StreamScope
): Promise<WebGpuAdapterInfo> {
    if (!isGpuLike(scope.navigator.gpu)) {
        return unavailableAdapter('navigator.gpu missing');
    }

    try {
        const adapter = await scope.navigator.gpu.requestAdapter({
            powerPreference: 'high-performance'
        });

        return adapter === null
            ? unavailableAdapter('requestAdapter returned null')
            : readWebGpuAdapterInfo(adapter);
    } catch (error) {
        return unavailableAdapter(describeError(error));
    }
}

/**
 * Apply optional playoutDelayHint (seconds) and jitterBufferTarget (ms) to an
 * audio or video RTCRtpReceiver when those properties exist on the runtime.
 * @param receiver - Audio or video RTCRtpReceiver.
 * @param hintMs - Target buffer hint in milliseconds, or null to leave default.
 */
export function applyReceiverLatencyHint(
    receiver: StreamRtpReceiverLike,
    hintMs: number | null
): void {
    if (hintMs === null) {
        return;
    }

    if ('playoutDelayHint' in receiver) {
        try {
            Reflect.set(receiver, 'playoutDelayHint', hintMs / 1000);
        } catch {
            // Ignore unsupported value ranges on older WebRTC stacks.
        }
    }

    if ('jitterBufferTarget' in receiver) {
        try {
            Reflect.set(receiver, 'jitterBufferTarget', hintMs);
        } catch {
            // Ignore unsupported value ranges on older WebRTC stacks.
        }
    }
}

/**
 * Map a peer connection's connectionState and iceConnectionState to StreamState.
 * @param pc - Active RTCPeerConnection.
 * @returns Normalized StreamState.
 */
export function mapPeerState(pc: StreamPeerConnectionLike): StreamState {
    const state = pc.connectionState ?? pc.iceConnectionState ?? 'connecting';

    if (state === 'connected' || state === 'completed') {
        return 'connected';
    }

    if (state === 'failed' || state === 'disconnected') {
        return 'failed';
    }

    if (state === 'closed') {
        return 'closed';
    }

    return 'connecting';
}

export type PeerLink = 'failed' | 'interrupted' | 'up';

/**
 * Classify a peer connection for the session health: failed for good,
 * interrupted (ICE lost contact and may regain it) or up. The connection
 * state wins; browsers without one fall back to the ICE connection state.
 * @param pc - Active RTCPeerConnection.
 * @returns The state of the link.
 */
export function classifyPeerLink(pc: StreamPeerConnectionLike): PeerLink {
    const state = pc.connectionState ?? pc.iceConnectionState;

    if (state === 'failed') {
        return 'failed';
    }

    return state === 'disconnected' ? 'interrupted' : 'up';
}

const MAX_MSTG_IN_FLIGHT_WRITES = 2;

export interface ClosableMstgWriter {
    readonly close: () => Promise<void>;
}

export interface BackpressuredMstgWriter {
    readonly desiredSize?: number | null | undefined;
}

/**
 * Close a MediaStreamTrackGenerator writer cleanly, ignoring teardown races.
 * @param writer - Video or audio MSTG writable stream writer.
 */
export async function closeMstgWriter(
    writer: ClosableMstgWriter
): Promise<void> {
    try {
        await writer.close();
    } catch {
        // close() rejects once the generator stream has errored or been
        // stopped; the generator is stopped right after, so nothing leaks.
    }
}

/**
 * Check whether a MediaStreamTrackGenerator writer applies backpressure.
 * @param writer - Video or audio MSTG writable stream writer.
 * @param inFlightWrites - Number of writes not yet settled.
 * @returns True when the frame must be dropped.
 */
export function isMstgWriterSaturated(
    writer: BackpressuredMstgWriter,
    inFlightWrites: number
): boolean {
    const { desiredSize } = writer;

    return (
        inFlightWrites >= MAX_MSTG_IN_FLIGHT_WRITES ||
        (typeof desiredSize === 'number' &&
            Number.isFinite(desiredSize) &&
            desiredSize <= 0)
    );
}

/**
 * Release a WebGL2 context explicitly via WEBGL_lose_context when supported.
 * @param gl - Active WebGL2 context.
 */
export function releaseWebGl2Context(gl: StreamWebGl2ContextLike): void {
    const loseContext = gl.getExtension('WEBGL_lose_context');

    if (isObject(loseContext)) {
        const lose: unknown = Reflect.get(loseContext, 'loseContext');

        if (typeof lose === 'function') {
            Reflect.apply(lose, loseContext, []);
        }
    }
}
