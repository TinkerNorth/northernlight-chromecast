import { expectDefined } from '../domain/report';
import type {
    DcContext,
    DcState,
    InFlightDecodeMeta
} from './webcodecsDcContext';
import type { StreamVideoFrameLike } from './types';

const MAX_DELAYED_VIDEO_FRAMES = 32;

/**
 * Report the first picture once it is on the screen.
 * @param ctx - Session context.
 */
function reportFirstPicture(ctx: DcContext): void {
    if (ctx.state.rendered || ctx.renderer.drawnCount() === 0) {
        return;
    }

    ctx.state.rendered = true;
    ctx.request.onRendering();
    ctx.health.repeatStall();
}

/**
 * Draw a decoded frame through the active renderer, always closing it, and
 * record draw and present end-to-end latency. A renderer exception counts the
 * frame as dropped instead of escaping into the decoder output or rAF loop.
 * @param ctx - Session context.
 * @param frame - Decoded VideoFrame (ownership is taken).
 * @param meta - In-flight decode metadata, when tracked.
 */
export function renderAndClose(
    ctx: DcContext,
    frame: StreamVideoFrameLike,
    meta: InFlightDecodeMeta | undefined
): void {
    const drawStartMs = ctx.scope.performance.now();

    try {
        ctx.renderer.render(frame);
    } catch {
        ctx.state.framesDropped += 1;

        return;
    } finally {
        frame.close();
    }

    const drawEndMs = ctx.scope.performance.now();

    reportFirstPicture(ctx);
    ctx.drawWindow.push(drawEndMs - drawStartMs);

    if (meta !== undefined) {
        const expectedClientDrawMs = ctx.clockSync.hostToClientMs(
            meta.hostDrawMs
        );

        if (expectedClientDrawMs !== null) {
            ctx.presentE2eWindow.push(drawEndMs - expectedClientDrawMs);
        }
    }
}

/**
 * Close and forget every frame waiting in the A/V sync delay FIFO.
 * @param ctx - Session context.
 */
export function clearDelayedFrames(ctx: DcContext): void {
    for (const entry of ctx.delayedFrames.splice(0)) {
        entry.frame.close();
    }
}

/**
 * Close and forget the frame waiting for the next animation frame, if any.
 * @param state - Mutable session state.
 */
export function closePendingRaf(state: DcState): void {
    if (state.pendingRafEntry !== null) {
        state.pendingRafEntry.frame.close();
        state.pendingRafEntry = null;
    }
}

/**
 * Present a frame now (immediate mode) or park it for the next animation
 * frame with latest-frame-wins semantics (raf mode).
 * @param ctx - Session context.
 * @param frame - Decoded VideoFrame (ownership is taken).
 * @param meta - In-flight decode metadata, when tracked.
 */
export function presentFrame(
    ctx: DcContext,
    frame: StreamVideoFrameLike,
    meta: InFlightDecodeMeta | undefined
): void {
    if (ctx.request.present === 'immediate') {
        renderAndClose(ctx, frame, meta);

        return;
    }

    if (ctx.state.pendingRafEntry !== null) {
        ctx.state.pendingRafEntry.frame.close();
        ctx.state.framesDropped += 1;
    }

    ctx.state.pendingRafEntry = { frame, meta };
}

/**
 * Present the latest due frame from the delay FIFO, closing older due frames
 * as superseded drops.
 * @param ctx - Session context.
 * @param nowMs - Current client time.
 */
export function drainDelayedFrames(ctx: DcContext, nowMs: number): void {
    const firstPending = ctx.delayedFrames.findIndex(
        (entry) => entry.targetPresentMs > nowMs
    );
    const dueCount =
        firstPending === -1 ? ctx.delayedFrames.length : firstPending;

    if (dueCount === 0) {
        return;
    }

    const ready = ctx.delayedFrames.splice(0, dueCount);
    const latest = expectDefined(ready.pop(), 'ready video frame');

    for (const superseded of ready) {
        superseded.frame.close();
        ctx.state.framesDropped += 1;
    }

    presentFrame(ctx, latest.frame, latest.meta);
}

/**
 * Route a freshly decoded frame either into the bounded A/V sync delay FIFO
 * or straight to presentation when no delay applies or it is already due.
 * @param ctx - Session context.
 * @param frame - Decoded VideoFrame (ownership is taken).
 * @param meta - In-flight decode metadata, when tracked.
 * @param decodeDoneMs - Client time the decoder emitted the frame.
 */
export function scheduleDecodedFrame(
    ctx: DcContext,
    frame: StreamVideoFrameLike,
    meta: InFlightDecodeMeta | undefined,
    decodeDoneMs: number
): void {
    const delayMs = ctx.state.videoSyncDelayMs;

    if (delayMs > 0) {
        const clientDrawMs =
            meta === undefined
                ? null
                : ctx.clockSync.hostToClientMs(meta.hostDrawMs);
        const targetPresentMs = (clientDrawMs ?? decodeDoneMs) + delayMs;

        if (targetPresentMs > decodeDoneMs) {
            if (ctx.delayedFrames.length >= MAX_DELAYED_VIDEO_FRAMES) {
                expectDefined(
                    ctx.delayedFrames.shift(),
                    'oldest delayed frame'
                ).frame.close();
                ctx.state.framesDropped += 1;
            }

            ctx.delayedFrames.push({ frame, meta, targetPresentMs });

            return;
        }
    }

    presentFrame(ctx, frame, meta);
}

/**
 * Animation-frame tick: drain due delayed frames, draw the parked raf frame and
 * notice a first picture that a video element showed on its own time.
 * @param ctx - Session context.
 */
export function presentOnAnimationFrame(ctx: DcContext): void {
    if (ctx.delayedFrames.length > 0) {
        drainDelayedFrames(ctx, ctx.scope.performance.now());
    }

    if (ctx.request.present === 'raf' && ctx.state.pendingRafEntry !== null) {
        const entry = ctx.state.pendingRafEntry;

        ctx.state.pendingRafEntry = null;
        renderAndClose(ctx, entry.frame, entry.meta);
    }

    reportFirstPicture(ctx);
}

/**
 * Apply a live A/V sync delay change; dialling to 0 flushes the FIFO to its
 * latest frame immediately and closes the older ones as drops.
 * @param ctx - Session context.
 * @param nextDelayMs - New video sync delay in milliseconds.
 */
export function applySyncDelay(ctx: DcContext, nextDelayMs: number): void {
    if (ctx.state.stopped) {
        return;
    }

    ctx.state.videoSyncDelayMs = nextDelayMs;

    if (nextDelayMs === 0 && ctx.delayedFrames.length > 0) {
        const latest = expectDefined(
            ctx.delayedFrames.pop(),
            'latest delayed frame'
        );

        for (const stale of ctx.delayedFrames.splice(0)) {
            stale.frame.close();
            ctx.state.framesDropped += 1;
        }

        presentFrame(ctx, latest.frame, latest.meta);
    }
}
