import type { KeyframeReason } from '../domain/protocol';
import { isOvertaken, serialDistance } from '../domain/serialNumber';
import type { DcContext } from './webcodecsDcContext';

/*
 * Each delta is decoded against the frame before it: the chain. A frame that
 * does not reach the decoder, for whatever reason, breaks it, and only a
 * keyframe mends it. This module alone decides both, and owes the sender a
 * request for that keyframe from the moment one is needed until it comes.
 */

/**
 * Send the request for a keyframe that is owed, if there is one and the limit
 * allows it. It stays owed: only a keyframe settles it. While one that will is
 * arriving, another would only queue behind it and break the chain again.
 * @param ctx - Session context.
 * @param nowMs - Current client time.
 */
export function sendOwedKeyframeRequest(ctx: DcContext, nowMs: number): void {
    const { lostFrameId, owedFrameId, owedReason } = ctx.state;

    if (
        owedReason === null ||
        ctx.reassembler.isKeyframeArriving(lostFrameId, nowMs) ||
        !ctx.keyframeGate.tryAcquire(nowMs)
    ) {
        return;
    }

    ctx.request.onKeyframeRequest(
        Object.freeze({
            frameId: owedFrameId,
            reason: owedReason,
            sessionId: ctx.request.sessionId,
            type: 'STREAM_KEYFRAME'
        })
    );
}

/**
 * Break the chain: no delta is decoded until a keyframe comes, and one is
 * asked for.
 * @param ctx - Session context.
 * @param reason - Why, or null when it was broken before.
 * @param frameId - The frame that is missing, or null for all the decoder had.
 * @param nowMs - Current client time.
 */
export function breakChain(
    ctx: DcContext,
    reason: KeyframeReason | null,
    frameId: number | null,
    nowMs: number
): void {
    const { state } = ctx;
    const lostId = frameId ?? state.lastFrameId;

    state.chainBroken = true;
    state.owedReason = reason ?? state.owedReason ?? 'missing-keyframe';

    // An older one that comes late changes nothing: the newest is what counts.
    if (
        state.lostFrameId === null ||
        serialDistance(state.lostFrameId, lostId) > 0
    ) {
        state.lostFrameId = lostId;
        state.owedFrameId = frameId;
    }

    sendOwedKeyframeRequest(ctx, nowMs);
}

/**
 * Take a keyframe into the chain. It mends it unless the frame that was lost
 * had overtaken it: then another one is owed, and the lost frame is remembered
 * until one comes that mends it.
 * @param ctx - Session context.
 * @param frameId - Frame id of the keyframe.
 */
export function mendChain(ctx: DcContext, frameId: number): void {
    const { state } = ctx;

    state.lastFrameId = frameId;

    if (
        state.lostFrameId === null ||
        !isOvertaken(frameId, state.lostFrameId)
    ) {
        state.chainBroken = false;
        state.lostFrameId = null;
        state.owedReason = null;
    }
}

/**
 * Tell whether a delta follows from what was decoded, and drop it if not.
 * @param ctx - Session context.
 * @param frameId - Frame id of the delta.
 * @param nowMs - Current client time.
 * @returns True when it may be decoded.
 */
export function followsChain(
    ctx: DcContext,
    frameId: number,
    nowMs: number
): boolean {
    const { state } = ctx;

    const distance = serialDistance(state.lastFrameId, frameId);

    if (!state.chainBroken && distance === 1) {
        return true;
    }

    // Ids are consecutive: a gap is a frame of which no chunk came.
    if (state.chainBroken || distance > 1) {
        breakChain(ctx, null, frameId, nowMs);
    }

    state.framesDropped += 1;

    return false;
}
