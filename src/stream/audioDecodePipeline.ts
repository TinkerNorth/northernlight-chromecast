import type { ClockSyncTracker } from '../domain/dhpp';
import { DHWA_FLAG, lookupDhwaCodec, type DhwaPacket } from '../domain/dhwa';
import {
    createMonotonicTimestampAnchor,
    type MonotonicTimestampAnchor
} from '../domain/monotonicTimestamp';
import { describeError, expectDefined } from '../domain/report';
import { createSampleWindow, type SampleWindow } from '../domain/rollingStats';
import { serialDistance } from '../domain/serialNumber';
import {
    buildAudioDecoderConfig,
    defaultFrameStepUs,
    descriptionEquals,
    OPUS_DEFAULT_FRAME_STEP_US,
    resolveAudioDescription,
    type ExplicitAudioDescription
} from './audioDecoderConfig';
import type {
    StreamAudioDataLike,
    StreamAudioDecoderLike,
    StreamAudioDecoderStatic,
    StreamAudioSink,
    StreamEncodedAudioChunkCtor,
    StreamScope
} from './types';

const AUDIO_DECODER_HEALTHY_AFTER_MS = 10_000;
const AUDIO_METRIC_WINDOW_SIZE = 256;
const MAX_AUDIO_ARRIVAL_AGE_MS = 120;
const MAX_AUDIO_DECODER_RECOVERIES = 5;
const MAX_IN_FLIGHT_AUDIO_DECODE = 120;
const MAX_PENDING_AUDIO_DURING_CONFIG = 2;

interface InFlightAudioMeta {
    readonly arrivalMs: number;
    readonly decodeStartMs: number;
    readonly hostCaptureMs: number;
}

interface PendingAudioPacket {
    readonly arrivalMs: number;
    readonly packet: DhwaPacket;
}

export interface AudioPipelineState {
    audioError: string | null;
    configGeneration: number;
    configuredChannels: number | null;
    configuredCodec: number;
    configuredCodecName: string | null;
    configuredDescription: Uint8Array | null;
    configuredSampleRate: number;
    configuring: boolean;
    decoderFailed: boolean;
    decoderHealthySinceMs: number | null;
    decoderRecoveries: number;
    destroyed: boolean;
    explicitDescription: ExplicitAudioDescription | null;
    framesDecoded: number;
    framesDropped: number;
    lastSubmittedFrameId: number | null;
    needsKeyFrame: boolean;
    observedFrameStepUs: number;
}

export interface AudioPipelineCore {
    readonly arrivalE2eWindow: SampleWindow;
    readonly clockSync: ClockSyncTracker;
    readonly decodeWindow: SampleWindow;
    readonly inFlightDecode: Map<number, InFlightAudioMeta>;
    readonly pendingDuringConfig: PendingAudioPacket[];
    readonly scope: StreamScope;
    readonly sink: StreamAudioSink;
    readonly state: AudioPipelineState;
    readonly timestampAnchor: MonotonicTimestampAnchor;
}

interface AudioDecoderEvents {
    readonly onError: (
        instance: StreamAudioDecoderLike,
        error: unknown
    ) => void;
    readonly onOutput: (
        instance: StreamAudioDecoderLike,
        audioData: StreamAudioDataLike
    ) => void;
}

export interface AudioPipelineRuntime extends AudioPipelineCore {
    readonly chunkCtor: StreamEncodedAudioChunkCtor;
    decoder: StreamAudioDecoderLike;
    readonly decoderCtor: StreamAudioDecoderStatic;
    readonly decoderEvents: AudioDecoderEvents;
}

/**
 * Construct an AudioDecoder whose callbacks report back with their own
 * instance so stale decoders can be distinguished from the active one.
 * @param decoderCtor - WebCodecs AudioDecoder constructor.
 * @param events - Decoder error and output sinks.
 * @returns Fresh unconfigured AudioDecoder.
 */
function spawnAudioDecoder(
    decoderCtor: StreamAudioDecoderStatic,
    events: AudioDecoderEvents
): StreamAudioDecoderLike {
    const instance = new decoderCtor({
        error: (error: unknown): void => {
            events.onError(instance, error);
        },
        output: (audioData: StreamAudioDataLike): void => {
            events.onOutput(instance, audioData);
        }
    });

    return instance;
}

/**
 * Close an AudioDecoder unless it is already closed, ignoring close races.
 * @param decoder - Decoder to close.
 */
function closeAudioDecoderSafely(decoder: StreamAudioDecoderLike): void {
    try {
        if (decoder.state !== 'closed') {
            decoder.close();
        }
    } catch {
        // Ignore close races during recovery or shutdown.
    }
}

/**
 * Create the complete audio pipeline runtime and construct its initial
 * AudioDecoder, destroying the sink when construction throws.
 * @param scope - Injected browser scope.
 * @param sink - Audio output sink receiving decoded AudioData.
 * @param clockSync - Shared DHPP clock sync tracker.
 * @param decoderCtor - WebCodecs AudioDecoder constructor.
 * @param chunkCtor - WebCodecs EncodedAudioChunk constructor.
 * @returns Initialized AudioPipelineRuntime.
 */
export function createAudioPipelineRuntime(
    scope: StreamScope,
    sink: StreamAudioSink,
    clockSync: ClockSyncTracker,
    decoderCtor: StreamAudioDecoderStatic,
    chunkCtor: StreamEncodedAudioChunkCtor
): AudioPipelineRuntime {
    const events: AudioDecoderEvents = {
        onError: (instance, error): void => {
            handleAudioDecoderError(rt, instance, error);
        },
        onOutput: (instance, audioData): void => {
            handleDecodedAudio(rt, instance, audioData);
        }
    };
    let decoder: StreamAudioDecoderLike;

    try {
        decoder = spawnAudioDecoder(decoderCtor, events);
    } catch (error) {
        sink.destroy();
        throw error;
    }

    const rt: AudioPipelineRuntime = {
        arrivalE2eWindow: createSampleWindow(AUDIO_METRIC_WINDOW_SIZE),
        chunkCtor,
        clockSync,
        decoder,
        decoderCtor,
        decoderEvents: events,
        decodeWindow: createSampleWindow(AUDIO_METRIC_WINDOW_SIZE),
        inFlightDecode: new Map<number, InFlightAudioMeta>(),
        pendingDuringConfig: [],
        scope,
        sink,
        state: {
            audioError: null,
            configGeneration: 0,
            configuredChannels: null,
            configuredCodec: 0,
            configuredCodecName: null,
            configuredDescription: null,
            configuredSampleRate: 0,
            configuring: false,
            decoderFailed: false,
            decoderHealthySinceMs: null,
            decoderRecoveries: 0,
            destroyed: false,
            explicitDescription: null,
            framesDecoded: 0,
            framesDropped: 0,
            lastSubmittedFrameId: null,
            needsKeyFrame: true,
            observedFrameStepUs: OPUS_DEFAULT_FRAME_STEP_US
        },
        timestampAnchor: createMonotonicTimestampAnchor()
    };

    return rt;
}

/**
 * Remove and return the in-flight metadata for a decoded timestamp, falling
 * back to the oldest in-flight entry when the decoder shifted the timestamp.
 * @param inFlight - In-flight decode metadata keyed by chunk timestamp.
 * @param timestamp - Decoded AudioData timestamp in microseconds.
 * @returns Matched metadata, or undefined when nothing is in flight.
 */
function takeInFlightMeta(
    inFlight: Map<number, InFlightAudioMeta>,
    timestamp: number
): InFlightAudioMeta | undefined {
    const meta = inFlight.get(timestamp);

    if (meta !== undefined) {
        inFlight.delete(timestamp);

        return meta;
    }

    const oldest = inFlight.entries().next();

    if (oldest.done === true) {
        return undefined;
    }

    const [oldestKey, oldestMeta] = oldest.value;

    inFlight.delete(oldestKey);

    return oldestMeta;
}

/**
 * Forget earlier audio decoder errors once the decoder has worked without
 * errors for AUDIO_DECODER_HEALTHY_AFTER_MS.
 * @param state - Audio pipeline state.
 * @param nowMs - Client time an audio frame was decoded.
 */
function forgiveAudioDecoder(state: AudioPipelineState, nowMs: number): void {
    if (state.decoderRecoveries === 0) {
        return;
    }

    state.decoderHealthySinceMs ??= nowMs;

    if (nowMs - state.decoderHealthySinceMs >= AUDIO_DECODER_HEALTHY_AFTER_MS) {
        state.decoderRecoveries = 0;
    }
}

/**
 * Self-heal after an AudioDecoder error on the active decoder: clear queues,
 * invalidate any in-flight configuration, replace the decoder and leave the
 * next packet to reconfigure it, giving up after MAX_AUDIO_DECODER_RECOVERIES
 * without AUDIO_DECODER_HEALTHY_AFTER_MS of decoding between them.
 * @param rt - Audio pipeline runtime.
 * @param instance - Decoder that reported the error.
 * @param error - Error reported by the decoder.
 */
function handleAudioDecoderError(
    rt: AudioPipelineRuntime,
    instance: StreamAudioDecoderLike,
    error: unknown
): void {
    const { state } = rt;

    if (state.destroyed || rt.decoder !== instance) {
        return;
    }

    rt.inFlightDecode.clear();
    state.framesDropped += rt.pendingDuringConfig.length;
    rt.pendingDuringConfig.length = 0;
    state.configuring = false;
    state.configGeneration += 1;
    state.configuredCodec = 0;
    state.configuredDescription = null;
    state.needsKeyFrame = true;
    rt.timestampAnchor.reset();
    closeAudioDecoderSafely(instance);
    state.decoderHealthySinceMs = null;
    state.decoderRecoveries += 1;
    state.audioError = describeError(error);

    if (state.decoderRecoveries > MAX_AUDIO_DECODER_RECOVERIES) {
        state.decoderFailed = true;

        return;
    }

    try {
        rt.decoder = spawnAudioDecoder(rt.decoderCtor, rt.decoderEvents);
    } catch (spawnError) {
        state.decoderFailed = true;
        state.audioError = describeError(spawnError);
    }
}

/**
 * Push decode latency and arrival E2E samples for a decoded frame.
 * @param core - Audio pipeline core.
 * @param meta - In-flight metadata captured at submit time.
 * @param decodeDoneMs - Decoder output timestamp in client milliseconds.
 */
function recordDecodeTiming(
    core: AudioPipelineCore,
    meta: InFlightAudioMeta,
    decodeDoneMs: number
): void {
    core.decodeWindow.push(decodeDoneMs - meta.decodeStartMs);

    const expectedClientCaptureMs = core.clockSync.hostToClientMs(
        meta.hostCaptureMs
    );

    if (expectedClientCaptureMs !== null) {
        core.arrivalE2eWindow.push(meta.arrivalMs - expectedClientCaptureMs);
    }
}

/**
 * Handle one decoder output: ignore stale decoders, update frame step and
 * timing stats, forgive past recoveries, hand the frame to the sink and always
 * close the AudioData.
 * @param rt - Audio pipeline runtime.
 * @param instance - Decoder that produced the frame.
 * @param audioData - Decoded AudioData owned by this callback.
 */
function handleDecodedAudio(
    rt: AudioPipelineRuntime,
    instance: StreamAudioDecoderLike,
    audioData: StreamAudioDataLike
): void {
    const { state } = rt;
    const decodeDoneMs = rt.scope.performance.now();

    try {
        if (state.destroyed || rt.decoder !== instance) {
            return;
        }

        const meta = takeInFlightMeta(rt.inFlightDecode, audioData.timestamp);

        if (Number.isFinite(audioData.duration) && audioData.duration > 0) {
            state.observedFrameStepUs = audioData.duration;
        }

        state.framesDecoded += 1;
        forgiveAudioDecoder(state, decodeDoneMs);

        if (meta !== undefined) {
            recordDecodeTiming(rt, meta, decodeDoneMs);
        }

        rt.sink.play(audioData);
    } catch (error) {
        state.framesDropped += 1;
        state.audioError = describeError(error);
    } finally {
        audioData.close();
    }
}

/**
 * Decide whether a packet must be dropped before decode because it is a
 * duplicate/reordered frame or arrived too late to play in sync.
 * @param core - Audio pipeline core.
 * @param packet - Incoming DHWA packet.
 * @param gap - How far its id is from the last one submitted.
 * @param arrivalMs - Client arrival timestamp in milliseconds.
 * @returns True when the packet should be dropped.
 */
function shouldDropBeforeDecode(
    core: AudioPipelineCore,
    packet: DhwaPacket,
    gap: number,
    arrivalMs: number
): boolean {
    if (gap <= 0) {
        return true;
    }

    const expectedClientCaptureMs = core.clockSync.hostToClientMs(
        packet.hostCaptureMs
    );

    return (
        expectedClientCaptureMs !== null &&
        arrivalMs - expectedClientCaptureMs > MAX_AUDIO_ARRIVAL_AGE_MS
    );
}

/**
 * Record in-flight metadata for a submitted chunk, evicting the oldest entry
 * once the in-flight cap is exceeded.
 * @param core - Audio pipeline core.
 * @param timestampUs - Chunk timestamp in microseconds.
 * @param meta - Metadata to record.
 */
function trackInFlight(
    core: AudioPipelineCore,
    timestampUs: number,
    meta: InFlightAudioMeta
): void {
    core.inFlightDecode.set(timestampUs, meta);

    if (core.inFlightDecode.size > MAX_IN_FLIGHT_AUDIO_DECODE) {
        const oldest = expectDefined(
            core.inFlightDecode.keys().next().value,
            'oldest audio decode key'
        );

        core.inFlightDecode.delete(oldest);
    }
}

/**
 * Submit one packet to the configured decoder with a monotonic timestamp,
 * key-frame-first chunk typing and in-flight timing metadata.
 * @param rt - Audio pipeline runtime.
 * @param packet - DHWA packet matching the configured stream.
 * @param arrivalMs - Client arrival timestamp in milliseconds.
 */
export function submitAudioPacket(
    rt: AudioPipelineRuntime,
    packet: DhwaPacket,
    arrivalMs: number
): void {
    const { state } = rt;
    const gap =
        state.lastSubmittedFrameId === null
            ? 1
            : serialDistance(state.lastSubmittedFrameId, packet.frameId);

    if (shouldDropBeforeDecode(rt, packet, gap, arrivalMs)) {
        state.framesDropped += 1;

        return;
    }

    const stepUs = Math.max(1, Math.round(state.observedFrameStepUs));
    const timestampUs = rt.timestampAnchor.next(
        packet.hostCaptureMs,
        gap * stepUs
    );

    state.lastSubmittedFrameId = packet.frameId;
    trackInFlight(rt, timestampUs, {
        arrivalMs,
        decodeStartMs: rt.scope.performance.now(),
        hostCaptureMs: packet.hostCaptureMs
    });

    const chunkType: 'delta' | 'key' =
        state.needsKeyFrame || (packet.flags & DHWA_FLAG.KEY) !== 0
            ? 'key'
            : 'delta';

    try {
        const chunk = new rt.chunkCtor({
            data: packet.payload,
            timestamp: timestampUs,
            type: chunkType
        });

        rt.decoder.decode(chunk);
        state.needsKeyFrame = false;
    } catch (error) {
        rt.inFlightDecode.delete(timestampUs);
        state.framesDropped += 1;
        state.audioError = describeError(error);
    }
}

/**
 * Probe and apply a decoder configuration for a packet's codec, channel count
 * and sample rate, resolving explicit or synthesized descriptions.
 * @param rt - Audio pipeline runtime.
 * @param packet - Packet that triggers configuration.
 * @param generation - Configuration generation that started this probe.
 * @returns True when the decoder was configured and the pipeline is live.
 */
async function ensureAudioConfigured(
    rt: AudioPipelineRuntime,
    packet: DhwaPacket,
    generation: number
): Promise<boolean> {
    const { state } = rt;
    const spec = lookupDhwaCodec(packet.codec);

    if (spec === null) {
        state.audioError = `Unsupported audio codec id: ${packet.codec}`;

        return false;
    }

    const resolved = resolveAudioDescription(state.explicitDescription, packet);

    if (!resolved.valid) {
        state.audioError = `Unsupported AAC sample rate: ${packet.sampleRate}`;

        return false;
    }

    const config = buildAudioDecoderConfig(spec, packet, resolved.description);

    try {
        const support = await rt.decoderCtor.isConfigSupported(config);

        if (generation !== state.configGeneration) {
            return false;
        }

        if (support.supported !== true) {
            state.audioError = `Unsupported audio config: ${spec.name} ${packet.channels}ch ${packet.sampleRate}Hz`;

            return false;
        }

        rt.decoder.configure(support.config ?? config);
        state.configuredCodec = packet.codec;
        state.configuredCodecName = spec.name;
        state.configuredChannels = packet.channels;
        state.configuredSampleRate = packet.sampleRate;
        state.configuredDescription =
            resolved.description === null
                ? null
                : new Uint8Array(resolved.description);
        state.needsKeyFrame = true;
        state.observedFrameStepUs = defaultFrameStepUs(
            packet.codec,
            packet.sampleRate,
            packet.payload
        );
        state.audioError = null;

        return true;
    } catch (error) {
        if (generation === state.configGeneration) {
            state.audioError = describeError(error);
        }

        return false;
    }
}

/**
 * Configure the decoder for a trigger packet, then submit or drop every packet
 * queued while configuration was in progress.
 * @param rt - Audio pipeline runtime.
 * @param triggerPacket - Packet that started configuration.
 * @param generation - Configuration generation that started this attempt.
 */
async function configureAndDrain(
    rt: AudioPipelineRuntime,
    triggerPacket: DhwaPacket,
    generation: number
): Promise<void> {
    const { state } = rt;

    try {
        const ok = await ensureAudioConfigured(rt, triggerPacket, generation);

        if (generation !== state.configGeneration) {
            return;
        }

        if (ok) {
            for (const item of rt.pendingDuringConfig) {
                submitAudioPacket(rt, item.packet, item.arrivalMs);
            }
        } else {
            state.framesDropped += rt.pendingDuringConfig.length;
        }
    } finally {
        if (generation === state.configGeneration) {
            rt.pendingDuringConfig.length = 0;
            state.configuring = false;
        }
    }
}

/**
 * Check whether a packet matches the currently configured stream parameters.
 * @param state - Audio pipeline state.
 * @param packet - Incoming DHWA packet.
 * @returns True when codec, channel count and sample rate all match.
 */
function matchesConfigured(
    state: AudioPipelineState,
    packet: DhwaPacket
): boolean {
    return (
        state.configuredCodec === packet.codec &&
        state.configuredChannels === packet.channels &&
        state.configuredSampleRate === packet.sampleRate
    );
}

/**
 * Cache an explicit DESC payload and force reconfiguration unless it is
 * byte-identical to the description already configured for the same stream.
 * @param state - Audio pipeline state.
 * @param packet - DHWA packet carrying the DESC flag.
 */
function recordExplicitDescription(
    state: AudioPipelineState,
    packet: DhwaPacket
): void {
    const nextDesc = new Uint8Array(packet.payload);

    state.explicitDescription = {
        channels: packet.channels,
        codec: packet.codec,
        description: nextDesc,
        sampleRate: packet.sampleRate
    };

    if (
        matchesConfigured(state, packet) &&
        descriptionEquals(state.configuredDescription, nextDesc)
    ) {
        return;
    }

    state.configuredCodec = 0;
}

/**
 * Start configuration for a packet, or queue it behind an in-progress
 * configuration keeping only the newest packets.
 * @param rt - Audio pipeline runtime.
 * @param packet - Packet that needs a (re)configured decoder.
 * @param arrivalMs - Client arrival timestamp in milliseconds.
 */
function queueForConfiguration(
    rt: AudioPipelineRuntime,
    packet: DhwaPacket,
    arrivalMs: number
): void {
    const { pendingDuringConfig, state } = rt;

    if (!state.configuring) {
        state.configuring = true;
        pendingDuringConfig.length = 0;
        pendingDuringConfig.push({ arrivalMs, packet });
        void configureAndDrain(rt, packet, state.configGeneration);

        return;
    }

    if (pendingDuringConfig.length >= MAX_PENDING_AUDIO_DURING_CONFIG) {
        pendingDuringConfig.shift();
        state.framesDropped += 1;
    }

    pendingDuringConfig.push({ arrivalMs, packet });
}

/**
 * Route one incoming DHWA packet: cache DESC payloads, (re)configure on
 * stream parameter changes and submit everything else for decode.
 * @param rt - Audio pipeline runtime.
 * @param packet - Incoming DHWA packet.
 * @param arrivalMs - Client arrival timestamp in milliseconds.
 */
export function pushAudioPacket(
    rt: AudioPipelineRuntime,
    packet: DhwaPacket,
    arrivalMs: number
): void {
    const { state } = rt;

    if (state.destroyed || state.decoderFailed) {
        return;
    }

    if ((packet.flags & DHWA_FLAG.DESC) !== 0) {
        recordExplicitDescription(state, packet);

        return;
    }

    if (
        !matchesConfigured(state, packet) ||
        rt.decoder.state !== 'configured'
    ) {
        queueForConfiguration(rt, packet, arrivalMs);

        return;
    }

    submitAudioPacket(rt, packet, arrivalMs);
}

/**
 * Tear down the pipeline once: drop queues, close the decoder and destroy
 * the sink.
 * @param rt - Audio pipeline runtime.
 */
export function destroyAudioPipeline(rt: AudioPipelineRuntime): void {
    const { state } = rt;

    if (state.destroyed) {
        return;
    }

    state.destroyed = true;
    state.configGeneration += 1;
    rt.pendingDuringConfig.length = 0;
    rt.inFlightDecode.clear();
    closeAudioDecoderSafely(rt.decoder);
    rt.sink.destroy();
}
