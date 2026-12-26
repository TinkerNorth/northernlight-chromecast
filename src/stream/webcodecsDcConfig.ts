import { bytesEqual } from '../domain/bytes';
import {
    deriveDhwcCodecCandidates,
    DHWC_FLAG,
    lookupDhwcCodec,
    type DhwcCodecSpec,
    type DhwcFrame
} from '../domain/dhwc';
import { isOvertaken } from '../domain/serialNumber';
import { breakChain, followsChain, mendChain } from './webcodecsDcChain';
import type { DcContext } from './webcodecsDcContext';
import { decodeChunk, resetVideoPipeline } from './webcodecsDcDecoder';
import type { StreamVideoDecoderConfigLike } from './types';

/*
 * Frames come in bursts: what a slow keyframe held back follows it all at once,
 * and a decoder that keeps up works that off. One that lags does not: so many
 * frames wait for it, in its own queue or for its configuration, for so long
 * without a break. More than the reassembler can hold back is no burst.
 */
const LAG_AFTER_MS = 1000;
const LAG_FRAMES = 3;
const MAX_WAITING_FRAMES = 32;

const HARDWARE_PREFERENCES = Object.freeze([
    'prefer-hardware',
    'no-preference',
    'prefer-software'
] as const);

/** After so many in a row the decoder is taken for one that does not work. */
const MAX_CONFIG_FAILURES = 3;

type ConfigOutcome =
    'configured' | 'failed' | 'stale' | 'undescribed' | 'unsupported';

/**
 * Expand codec string candidates into the ordered decoder config probe list
 * (every candidate tried at each hardware preference in turn before falling
 * back to the next preference).
 * @param candidates - Codec strings in preference order.
 * @param description - avcC/hvcC description, or null when not required.
 * @returns Ordered decoder configs to probe.
 */
function buildDecoderConfigs(
    candidates: readonly string[],
    description: Uint8Array | null
): readonly StreamVideoDecoderConfigLike[] {
    return HARDWARE_PREFERENCES.flatMap((hardwareAcceleration) =>
        candidates.map((codec): StreamVideoDecoderConfigLike => ({
            codec,
            hardwareAcceleration,
            optimizeForLatency: true,
            ...(description === null ? {} : { description })
        }))
    );
}

/**
 * Probe one decoder config and configure the active decoder when supported.
 * @param ctx - Session context.
 * @param config - Candidate decoder config.
 * @param codecId - DHWC codec id being configured.
 * @param generation - Configuration generation that started this probe.
 * @returns Probe outcome; 'failed' when the browser could not say.
 */
async function probeDecoderConfig(
    ctx: DcContext,
    config: StreamVideoDecoderConfigLike,
    codecId: number,
    generation: number
): Promise<ConfigOutcome> {
    try {
        const support = await ctx.VideoDecoderCtor.isConfigSupported(config);

        if (ctx.state.stopped || generation !== ctx.state.configGeneration) {
            return 'stale';
        }

        if (support.supported !== true) {
            return 'unsupported';
        }

        ctx.state.decoderConfig = support.config ?? config;
        ctx.state.decoder.configure(ctx.state.decoderConfig);
        ctx.state.decoderConfiguredCodec = codecId;

        return 'configured';
    } catch {
        return 'failed';
    }
}

/**
 * Configure the decoder for a DHWC codec, trying every codec string candidate
 * with every hardware preference until one is supported.
 * @param ctx - Session context.
 * @param spec - DHWC codec.
 * @param generation - Configuration generation that started this attempt.
 * @returns 'unsupported' only when the browser refused every candidate.
 */
async function ensureDecoderConfigured(
    ctx: DcContext,
    spec: DhwcCodecSpec,
    generation: number
): Promise<ConfigOutcome> {
    const needsDescription = spec.format === 'avc' || spec.format === 'hevc';
    const description = ctx.state.decoderDescription;

    if (needsDescription && description === null) {
        return 'undescribed';
    }

    const configs = buildDecoderConfigs(
        deriveDhwcCodecCandidates(spec, description),
        needsDescription ? description : null
    );
    let refusal: ConfigOutcome = 'unsupported';

    for (const config of configs) {
        const outcome = await probeDecoderConfig(
            ctx,
            config,
            spec.id,
            generation
        );

        if (outcome === 'configured' || outcome === 'stale') {
            return outcome;
        }

        if (outcome === 'failed') {
            refusal = outcome;
        }
    }

    return refusal;
}

/**
 * Configure the decoder for a keyframe, then decode the frames queued
 * meanwhile. Whether they follow each other was settled when they were queued.
 * @param ctx - Session context.
 * @param spec - DHWC codec.
 * @param key - The keyframe.
 * @param arrivalMs - Client time the keyframe arrived.
 */
async function configureAndDrain(
    ctx: DcContext,
    spec: DhwcCodecSpec,
    key: DhwcFrame,
    arrivalMs: number
): Promise<void> {
    const { pendingDuringConfig, state } = ctx;
    const generation = state.configGeneration;

    state.configuringCodec = spec.id;
    pendingDuringConfig.push({ arrivalMs, frame: key });

    const outcome = await ensureDecoderConfigured(ctx, spec, generation);

    if (state.stopped || generation !== state.configGeneration) {
        return;
    }

    const queued = pendingDuringConfig.splice(0);

    state.configuringCodec = null;
    state.configFailures += outcome === 'failed' ? 1 : 0;

    if (outcome === 'unsupported') {
        ctx.health.reportFailed('unsupported');
    } else if (outcome === 'configured') {
        state.configFailures = 0;
        // What waited until here did not wait for a decoder that lags.
        state.waitingSinceMs = null;

        const refused = queued.findIndex(
            (item) => !decodeChunk(ctx, item.frame, item.arrivalMs)
        );

        state.framesDropped += refused === -1 ? 0 : queued.length - refused - 1;
    } else if (state.configFailures === MAX_CONFIG_FAILURES) {
        ctx.health.reportFailed('decoder-failed');
    } else {
        state.framesDropped += queued.length;
        breakChain(
            ctx,
            'missing-keyframe',
            state.lastFrameId,
            ctx.scope.performance.now()
        );
    }
}

/**
 * Apply an avcC/hvcC DESC frame: the description the decoder is configured
 * with, or about to be, is a zero-stall no-op, a changed one resets the
 * pipeline and decoder.
 * @param ctx - Session context.
 * @param frame - Complete DESC frame.
 * @param isReady - Whether the decoder is configured for its codec.
 */
function applyDescription(
    ctx: DcContext,
    frame: DhwcFrame,
    isReady: boolean
): void {
    const { state } = ctx;

    if (
        (isReady || state.configuringCodec === frame.codec) &&
        bytesEqual(state.decoderDescription, frame.payload)
    ) {
        return;
    }

    state.decoderDescription = new Uint8Array(frame.payload);
    resetVideoPipeline(ctx);

    if (state.decoder.state === 'configured') {
        try {
            state.decoder.reset();
        } catch {
            // Ignore reset races before reconfiguration.
        }
    }
}

/**
 * Take a keyframe: it replaces whatever waits for the decoder, and starts a
 * configuration when none for its codec is done or under way.
 * @param ctx - Session context.
 * @param frame - Complete keyframe.
 * @param arrivalMs - Client time the keyframe arrived.
 * @param spec - DHWC codec, or null for the one the decoder is configured for.
 */
function acceptKeyframe(
    ctx: DcContext,
    frame: DhwcFrame,
    arrivalMs: number,
    spec: DhwcCodecSpec | null
): void {
    const { pendingDuringConfig, state } = ctx;

    mendChain(ctx, frame.frameId);
    state.framesDropped += pendingDuringConfig.length;
    pendingDuringConfig.length = 0;

    if (state.configuringCodec === spec?.id) {
        pendingDuringConfig.push({ arrivalMs, frame });

        return;
    }

    // One that is under way is for another codec, which nobody sends any more.
    state.configGeneration += 1;
    state.configuringCodec = null;

    if (spec === null) {
        decodeChunk(ctx, frame, arrivalMs);
    } else {
        void configureAndDrain(ctx, spec, frame, arrivalMs);
    }
}

/**
 * Look at what waits before one more frame does, and tell whether that is more
 * than a burst.
 * @param ctx - Session context.
 * @param waiting - Frames that wait for the decoder or its configuration.
 * @param nowMs - Current client time.
 * @returns True when the decoder lags.
 */
function lags(ctx: DcContext, waiting: number, nowMs: number): boolean {
    const { state } = ctx;

    state.waitingSinceMs =
        waiting < LAG_FRAMES ? null : (state.waitingSinceMs ?? nowMs);

    return (
        waiting >= MAX_WAITING_FRAMES ||
        nowMs - (state.waitingSinceMs ?? nowMs) >= LAG_AFTER_MS
    );
}

/**
 * Take a delta that follows the chain: decode it, or queue it while the
 * decoder is configured. One that is too much for either breaks the chain.
 * Only a decoder that lags is the sender's business: a slow configuration ends.
 * @param ctx - Session context.
 * @param frame - Complete delta.
 * @param arrivalMs - Client time the delta arrived.
 * @param spec - DHWC codec, or null for the one the decoder is configured for.
 * @param isTooMuch - Whether more waits already than a burst explains.
 */
function acceptDelta(
    ctx: DcContext,
    frame: DhwcFrame,
    arrivalMs: number,
    spec: DhwcCodecSpec | null,
    isTooMuch: boolean
): void {
    const { pendingDuringConfig, state } = ctx;

    if (!followsChain(ctx, frame.frameId, arrivalMs)) {
        return;
    }

    if (isTooMuch || (spec !== null && state.configuringCodec !== spec.id)) {
        state.decoderLags = isTooMuch;
        state.framesDropped += 1;
        breakChain(
            ctx,
            spec === null ? 'decoder-backlog' : 'missing-keyframe',
            frame.frameId,
            arrivalMs
        );

        return;
    }

    state.lastFrameId = frame.frameId;

    if (spec === null) {
        decodeChunk(ctx, frame, arrivalMs);
    } else {
        pendingDuringConfig.push({ arrivalMs, frame });
    }
}

/**
 * Dispatch one complete DHWC frame: a description, a keyframe or a delta.
 * @param ctx - Session context.
 * @param frame - Complete DHWC frame.
 * @param arrivalMs - Client time the last chunk arrived.
 */
export function onCompleteFrame(
    ctx: DcContext,
    frame: DhwcFrame,
    arrivalMs: number
): void {
    const { state } = ctx;

    if (state.stopped) {
        return;
    }

    const isReady =
        state.decoderConfiguredCodec === frame.codec &&
        state.decoder.state === 'configured';
    const spec = isReady ? null : lookupDhwcCodec(frame.codec);

    if (!isReady && spec === null) {
        ctx.health.reportFailed('unsupported');

        return;
    }

    // While the picture goes on, it never goes back.
    if (!state.chainBroken && isOvertaken(frame.frameId, state.lastFrameId)) {
        state.framesDropped += 1;

        return;
    }

    if ((frame.flags & DHWC_FLAG.DESC) !== 0) {
        applyDescription(ctx, frame, isReady);

        return;
    }

    const isTooMuch = lags(
        ctx,
        isReady
            ? state.decoder.decodeQueueSize
            : ctx.pendingDuringConfig.length,
        arrivalMs
    );

    if ((frame.flags & DHWC_FLAG.KEY) !== 0) {
        acceptKeyframe(ctx, frame, arrivalMs, spec);
    } else {
        acceptDelta(ctx, frame, arrivalMs, spec, isTooMuch);
    }
}
