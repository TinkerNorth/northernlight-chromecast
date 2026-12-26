import { DHWC_FLAG, type DhwcFrame } from '../domain/dhwc';
import {
    createKeyframeRequestGate,
    createFrameReassembler
} from '../domain/dhwcReassembly';
import { createMonotonicTimestampAnchor } from '../domain/monotonicTimestamp';
import {
    createFpsWindow,
    createInFlightDecodeRing,
    createSampleWindow
} from '../domain/rollingStats';
import { expectDefined } from '../domain/report';
import { createRafTracker } from './peerControl';
import { breakChain } from './webcodecsDcChain';
import {
    closeDecoderSafely,
    createDcState,
    forgiveDecoder,
    FRAME_WANTED_MS,
    recordDecodeTiming,
    type DcContext,
    type DcDecoderEvents,
    type DcDeps
} from './webcodecsDcContext';
import {
    closePendingRaf,
    createDelayedFrameRing,
    presentFrame,
    scheduleDecodedFrame
} from './webcodecsDcPresent';
import type {
    StreamDataChannelLike,
    StreamVideoDecoderLike,
    StreamVideoDecoderStatic,
    StreamVideoFrameLike
} from './types';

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
    const meta = ctx.inFlightDecode.take(frame.timestamp, false);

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

    let hostDrawMs = Number.NaN;

    if (meta !== null) {
        hostDrawMs = meta.hostMs;
        recordDecodeTiming(ctx, meta, decodeDoneMs);
    }

    scheduleDecodedFrame(ctx, frame, hostDrawMs, decodeDoneMs);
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
    ctx.state.framesDropped += ctx.pendingDuringConfig.length;
    ctx.pendingDuringConfig.length = 0;
    ctx.state.waitingSinceMs = null;
    ctx.state.configuringCodec = null;
    ctx.state.configGeneration += 1;
    ctx.state.decoderConfiguredCodec = 0;
    ctx.videoTimestampAnchor.reset();
    ctx.delayedFrames.clear();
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
        delayedFrames: createDelayedFrameRing((frame, hostDrawMs) => {
            presentFrame(ctx, frame, hostDrawMs);
        }),
        drawWindow: createSampleWindow(METRIC_WINDOW_SIZE),
        inFlightDecode: createInFlightDecodeRing(MAX_IN_FLIGHT_DECODE),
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
 * @param frame - Complete frame to decode.
 * @param arrivalMs - Client time the last chunk arrived.
 * @returns True when the decoder took it.
 */
export function decodeChunk(
    ctx: DcContext,
    frame: DhwcFrame,
    arrivalMs: number
): boolean {
    const { state } = ctx;
    const timestampUs = ctx.videoTimestampAnchor.next(
        frame.hostDrawMs,
        FRAME_TIMESTAMP_STEP_US
    );

    try {
        // The chain is broken since: this is the keyframe that mends it.
        if (state.decoderLags) {
            emptyDecoder(ctx);
        }

        ctx.inFlightDecode.push(
            timestampUs,
            arrivalMs,
            ctx.scope.performance.now(),
            frame.hostDrawMs
        );
        state.decoder.decode(
            new ctx.EncodedVideoChunkCtor({
                data: frame.payload,
                timestamp: timestampUs,
                type: (frame.flags & DHWC_FLAG.KEY) !== 0 ? 'key' : 'delta'
            })
        );
        state.qMax = Math.max(state.qMax, state.decoder.decodeQueueSize);

        return true;
    } catch {
        ctx.inFlightDecode.take(timestampUs, false);
        state.framesDropped += 1;
        breakChain(
            ctx,
            'decoder-error',
            frame.frameId,
            ctx.scope.performance.now()
        );

        return false;
    }
}
