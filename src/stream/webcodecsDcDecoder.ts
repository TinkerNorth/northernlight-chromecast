import {
    createKeyframeRequestGate,
    createFrameReassembler
} from '../domain/dhwcReassembly';
import { createMonotonicTimestampAnchor } from '../domain/monotonicTimestamp';
import { createFpsWindow, createSampleWindow } from '../domain/rollingStats';
import { expectDefined } from '../domain/report';
import { createRafTracker } from './peerControl';
import { breakChain } from './webcodecsDcChain';
import {
    closeDecoderSafely,
    createDcState,
    FRAME_WANTED_MS,
    type DcContext,
    type DcDecoderEvents,
    type DcDeps,
    type DcState,
    type DcVideoChunk,
    type InFlightDecodeMeta
} from './webcodecsDcContext';
import {
    clearDelayedFrames,
    closePendingRaf,
    scheduleDecodedFrame
} from './webcodecsDcPresent';
import type {
    StreamDataChannelLike,
    StreamVideoDecoderLike,
    StreamVideoDecoderStatic,
    StreamVideoFrameLike
} from './types';

const DECODER_HEALTHY_AFTER_MS = 10_000;
const FRAME_TIMESTAMP_STEP_US = 16_667;
const KEYFRAME_MIN_INTERVAL_MS = 250;
const MAX_DECODER_RECOVERIES = 5;
const MAX_IN_FLIGHT_DECODE = 120;
const METRIC_WINDOW_SIZE = 256;
const REASSEMBLER_MAX_PENDING = 32;

/**
 * Construct a VideoDecoder whose callbacks report back with their own
 * instance so stale decoders can be told apart from the active one.
 * @param VideoDecoderCtor - WebCodecs VideoDecoder constructor.
 * @param events - Decoder error and output sinks.
 * @returns Fresh unconfigured decoder.
 */
function spawnDecoder(
    VideoDecoderCtor: StreamVideoDecoderStatic,
    events: DcDecoderEvents
): StreamVideoDecoderLike {
    const instance = new VideoDecoderCtor({
        error: (): void => {
            events.onError(instance);
        },
        output: (frame: StreamVideoFrameLike): void => {
            events.onOutput(instance, frame);
        }
    });

    return instance;
}

/**
 * Feed decode and arrival end-to-end latency windows for a decoded frame.
 * @param ctx - Session context.
 * @param meta - In-flight decode metadata.
 * @param decodeDoneMs - Client time the decoder emitted the frame.
 */
function recordDecodeLatency(
    ctx: DcContext,
    meta: InFlightDecodeMeta,
    decodeDoneMs: number
): void {
    ctx.decodeWindow.push(decodeDoneMs - meta.decodeStartMs);

    const expectedClientDrawMs = ctx.clockSync.hostToClientMs(meta.hostDrawMs);

    if (expectedClientDrawMs !== null) {
        ctx.arrivalE2eWindow.push(meta.arrivalMs - expectedClientDrawMs);
    }
}

/**
 * Forget the decoder's past errors once it has worked for a while: only one
 * that fails again before that keeps failing.
 * @param state - Mutable session state.
 * @param nowMs - Client time the decoder emitted a frame.
 */
function forgiveDecoder(state: DcState, nowMs: number): void {
    if (state.decoderRecoveries === 0) {
        return;
    }

    state.decoderHealthySinceMs ??= nowMs;

    if (nowMs - state.decoderHealthySinceMs >= DECODER_HEALTHY_AFTER_MS) {
        state.decoderRecoveries = 0;
    }
}

/**
 * VideoDecoder output sink: close stale output, update telemetry and route the
 * frame to the sync delay FIFO or presentation.
 * @param ctx - Session context.
 * @param instance - Decoder that produced the frame.
 * @param frame - Decoded VideoFrame (ownership is taken).
 */
function handleDecoderOutput(
    ctx: DcContext,
    instance: StreamVideoDecoderLike,
    frame: StreamVideoFrameLike
): void {
    const decodeDoneMs = ctx.scope.performance.now();
    const meta = ctx.inFlightDecode.get(frame.timestamp);

    ctx.inFlightDecode.delete(frame.timestamp);

    if (ctx.state.stopped || ctx.state.decoder !== instance) {
        frame.close();

        return;
    }

    if (frame.displayWidth > 0 && frame.displayHeight > 0) {
        ctx.state.frameWidth = frame.displayWidth;
        ctx.state.frameHeight = frame.displayHeight;
    }

    ctx.decodeFpsWindow.push(decodeDoneMs);
    ctx.state.framesDecoded += 1;
    ctx.state.configFailures = 0;
    forgiveDecoder(ctx.state, decodeDoneMs);

    if (meta !== undefined) {
        recordDecodeLatency(ctx, meta, decodeDoneMs);
    }

    scheduleDecodedFrame(ctx, frame, meta, decodeDoneMs);
}

/**
 * Drop every in-flight and pending frame and invalidate any running
 * configuration so the next keyframe starts a clean decoder configuration, in
 * place of whatever waits for the one before it.
 * Nobody is asked for that keyframe yet: a new description brings its own.
 * @param ctx - Session context.
 */
export function resetVideoPipeline(ctx: DcContext): void {
    ctx.inFlightDecode.clear();
    ctx.state.configuringCodec = null;
    ctx.state.configGeneration += 1;
    ctx.state.decoderConfiguredCodec = 0;
    ctx.videoTimestampAnchor.reset();
    clearDelayedFrames(ctx);
    closePendingRaf(ctx.state);
}

/**
 * Self-heal after a decoder error: reset the pipeline, replace the decoder and
 * request a keyframe, giving up after MAX_DECODER_RECOVERIES without
 * DECODER_HEALTHY_AFTER_MS of decoding between them and reporting the session
 * as decoder-failed.
 * @param ctx - Session context.
 * @param nowMs - Current client time.
 */
function recoverDecoder(ctx: DcContext, nowMs: number): void {
    resetVideoPipeline(ctx);
    closeDecoderSafely(ctx.state.decoder);
    ctx.state.decoderHealthySinceMs = null;
    ctx.state.decoderRecoveries += 1;

    if (ctx.state.decoderRecoveries > MAX_DECODER_RECOVERIES) {
        ctx.health.reportFailed('decoder-failed');

        return;
    }

    ctx.state.decoder = spawnDecoder(ctx.VideoDecoderCtor, ctx.decoderEvents);
    breakChain(ctx, 'decoder-error', null, nowMs);
}

/**
 * VideoDecoder error sink: recover only for the active decoder of a live session.
 * @param ctx - Session context.
 * @param instance - Decoder that reported the error.
 */
function handleDecoderError(
    ctx: DcContext,
    instance: StreamVideoDecoderLike
): void {
    if (ctx.state.stopped || ctx.state.decoder !== instance) {
        return;
    }

    recoverDecoder(ctx, ctx.scope.performance.now());
}

/**
 * Build the session context: rolling stats, reassembly, timing anchors, the
 * mutable state record and the first VideoDecoder.
 * @param deps - Validated constructors, renderer, audio pipeline and request.
 * @returns Session context.
 */
export function createDcContext(deps: DcDeps): DcContext {
    const decoderEvents: DcDecoderEvents = {
        onError: (instance: StreamVideoDecoderLike): void => {
            handleDecoderError(ctx, instance);
        },
        onOutput: (
            instance: StreamVideoDecoderLike,
            frame: StreamVideoFrameLike
        ): void => {
            handleDecoderOutput(ctx, instance, frame);
        }
    };
    const ctx: DcContext = {
        ...deps,
        arrivalE2eWindow: createSampleWindow(METRIC_WINDOW_SIZE),
        channels: new Set<StreamDataChannelLike>(),
        decodeFpsWindow: createFpsWindow(),
        decoderEvents,
        decodeWindow: createSampleWindow(METRIC_WINDOW_SIZE),
        delayedFrames: [],
        drawWindow: createSampleWindow(METRIC_WINDOW_SIZE),
        inFlightDecode: new Map<number, InFlightDecodeMeta>(),
        intervals: [],
        keyframeGate: createKeyframeRequestGate(KEYFRAME_MIN_INTERVAL_MS),
        pendingDuringConfig: [],
        presentE2eWindow: createSampleWindow(METRIC_WINDOW_SIZE),
        rafTracker: createRafTracker(deps.scope),
        reassembler: createFrameReassembler(
            REASSEMBLER_MAX_PENDING,
            FRAME_WANTED_MS
        ),
        state: createDcState(
            deps.request.videoSyncDelayMs,
            spawnDecoder(deps.VideoDecoderCtor, decoderEvents)
        ),
        videoTimestampAnchor: createMonotonicTimestampAnchor()
    };

    return ctx;
}

/**
 * Remember decode start metadata for a submitted chunk, evicting the oldest
 * entry beyond MAX_IN_FLIGHT_DECODE.
 * @param ctx - Session context.
 * @param timestampUs - Chunk timestamp used as the lookup key.
 * @param chunk - Submitted chunk.
 */
function trackInFlight(
    ctx: DcContext,
    timestampUs: number,
    chunk: DcVideoChunk
): void {
    ctx.inFlightDecode.set(timestampUs, {
        arrivalMs: chunk.arrivalMs,
        decodeStartMs: ctx.scope.performance.now(),
        hostDrawMs: chunk.hostDrawMs
    });

    if (ctx.inFlightDecode.size > MAX_IN_FLIGHT_DECODE) {
        const oldest = expectDefined(
            ctx.inFlightDecode.keys().next().value,
            'oldest decode key'
        );

        ctx.inFlightDecode.delete(oldest);
    }
}

/**
 * Throw away what waits for a decoder that lags: the keyframe that ends the lag
 * is newer than all of it and does not go behind it.
 * @param ctx - Session context.
 */
function emptyDecoder(ctx: DcContext): void {
    const { state } = ctx;
    const { decodeQueueSize } = state.decoder;

    state.decoderLags = false;

    if (decodeQueueSize > 0) {
        state.framesDropped += decodeQueueSize;
        ctx.inFlightDecode.clear();
        state.decoder.reset();
        state.decoder.configure(
            expectDefined(state.decoderConfig, 'decoder config')
        );
    }
}

/**
 * Give a frame to the configured decoder. One it refuses breaks the chain.
 * @param ctx - Session context.
 * @param chunk - Complete frame to decode.
 * @returns True when the decoder took it.
 */
export function decodeChunk(ctx: DcContext, chunk: DcVideoChunk): boolean {
    const { state } = ctx;
    const timestampUs = ctx.videoTimestampAnchor.next(
        chunk.hostDrawMs,
        FRAME_TIMESTAMP_STEP_US
    );

    try {
        // The chain is broken since: this is the keyframe that mends it.
        if (state.decoderLags) {
            emptyDecoder(ctx);
        }

        trackInFlight(ctx, timestampUs, chunk);
        state.decoder.decode(
            new ctx.EncodedVideoChunkCtor({
                data: chunk.payload,
                timestamp: timestampUs,
                type: chunk.isKey ? 'key' : 'delta'
            })
        );
        state.qMax = Math.max(state.qMax, state.decoder.decodeQueueSize);

        return true;
    } catch {
        ctx.inFlightDecode.delete(timestampUs);
        state.framesDropped += 1;
        breakChain(
            ctx,
            'decoder-error',
            chunk.frameId,
            ctx.scope.performance.now()
        );

        return false;
    }
}
