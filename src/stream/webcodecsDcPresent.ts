import { expectDefined } from '../domain/report';
import {
    MAX_DELAYED_VIDEO_FRAMES,
    type DcContext,
    type DcState,
    type DelayedFrameRing
} from './webcodecsDcContext';
import type { StreamVideoFrameLike } from './types';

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
 * @param hostDrawMs - Host draw timestamp in ms, or NaN when untracked.
 */
export function renderAndClose(
    ctx: DcContext,
    frame: StreamVideoFrameLike,
    hostDrawMs: number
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

    const expectedClientDrawMs = ctx.clockSync.hostToClientMs(hostDrawMs);

    if (expectedClientDrawMs !== null) {
        ctx.presentE2eWindow.push(drawEndMs - expectedClientDrawMs);
    }
}

/**
 * Create a bounded circular ring for A/V sync delayed video frames, storing
 * frame references and timing arrays in closure-scoped buffers without
 * per-frame closures or array shifts.
 * @param onPresent - Sink presenting the newest due frame.
 * @returns Frozen DelayedFrameRing.
 */
export function createDelayedFrameRing(
    onPresent: (frame: StreamVideoFrameLike, hostDrawMs: number) => void
): DelayedFrameRing {
    const cap = MAX_DELAYED_VIDEO_FRAMES;
    const frames = new Array<StreamVideoFrameLike | undefined>(cap);
    const hostDraw = new Float64Array(cap);
    const targets = new Float64Array(cap);
    let count = 0;
    let head = 0;

    const takeFrame = (slot: number): StreamVideoFrameLike => {
        const frame = expectDefined(frames[slot], 'frame');

        frames[slot] = undefined;

        return frame;
    };

    return Object.freeze({
        clear: (): void => {
            while (count > 0) {
                takeFrame(head).close();
                head = (head + 1) % cap;
                count -= 1;
            }
        },
        drain: (nowMs: number): number => {
            let dropped = 0;
            let frame: StreamVideoFrameLike | null = null;
            let host = Number.NaN;

            while (count > 0 && expectDefined(targets[head], 't') <= nowMs) {
                if (frame !== null) {
                    frame.close();
                    dropped += 1;
                }

                frame = takeFrame(head);
                host = expectDefined(hostDraw[head], 'h');
                head = (head + 1) % cap;
                count -= 1;
            }

            if (frame !== null) {
                onPresent(frame, host);
            }

            return dropped;
        },
        push: (
            frame: StreamVideoFrameLike,
            hostDrawMs: number,
            targetPresentMs: number
        ): boolean => {
            const full = count >= cap;
            const slot = (head + count) % cap;

            if (full) {
                takeFrame(head).close();
                head = (head + 1) % cap;
            } else {
                count += 1;
            }

            frames[slot] = frame;
            hostDraw[slot] = hostDrawMs;
            targets[slot] = targetPresentMs;

            return full;
        },
        size: (): number => count
    });
}

/**
 * Close and forget the frame waiting for the next animation frame, if any.
 * @param state - Mutable session state.
 */
export function closePendingRaf(state: DcState): void {
    if (state.pendingRafFrame !== null) {
        state.pendingRafFrame.close();
        state.pendingRafFrame = null;
        state.pendingRafHostDrawMs = Number.NaN;
    }
}

/**
 * Present a frame now (immediate mode) or park it for the next animation
 * frame with latest-frame-wins semantics (raf mode).
 * @param ctx - Session context.
 * @param frame - Decoded VideoFrame (ownership is taken).
 * @param hostDrawMs - Host draw timestamp in ms, or NaN when untracked.
 */
export function presentFrame(
    ctx: DcContext,
    frame: StreamVideoFrameLike,
    hostDrawMs: number
): void {
    if (ctx.request.present === 'immediate') {
        renderAndClose(ctx, frame, hostDrawMs);

        return;
    }

    if (ctx.state.pendingRafFrame !== null) {
        ctx.state.pendingRafFrame.close();
        ctx.state.framesDropped += 1;
    }

    ctx.state.pendingRafFrame = frame;
    ctx.state.pendingRafHostDrawMs = hostDrawMs;
}

/**
 * Route a freshly decoded frame either into the bounded A/V sync delay ring
 * or straight to presentation when no delay applies or it is already due.
 * @param ctx - Session context.
 * @param frame - Decoded VideoFrame (ownership is taken).
 * @param hostDrawMs - Host draw timestamp in ms, or NaN when untracked.
 * @param decodeDoneMs - Client time the decoder emitted the frame.
 */
export function scheduleDecodedFrame(
    ctx: DcContext,
    frame: StreamVideoFrameLike,
    hostDrawMs: number,
    decodeDoneMs: number
): void {
    const delayMs = ctx.state.videoSyncDelayMs;

    if (delayMs > 0) {
        const clientDrawMs = ctx.clockSync.hostToClientMs(hostDrawMs);
        const targetPresentMs = (clientDrawMs ?? decodeDoneMs) + delayMs;

        if (targetPresentMs > decodeDoneMs) {
            if (ctx.delayedFrames.push(frame, hostDrawMs, targetPresentMs)) {
                ctx.state.framesDropped += 1;
            }

            return;
        }
    }

    presentFrame(ctx, frame, hostDrawMs);
}

/**
 * Animation-frame tick: drain due delayed frames, draw the parked raf frame and
 * notice a first picture that a video element showed on its own time.
 * @param ctx - Session context.
 */
export function presentOnAnimationFrame(ctx: DcContext): void {
    if (ctx.delayedFrames.size() > 0) {
        ctx.state.framesDropped += ctx.delayedFrames.drain(
            ctx.scope.performance.now()
        );
    }

    if (ctx.request.present === 'raf' && ctx.state.pendingRafFrame !== null) {
        const frame = ctx.state.pendingRafFrame;
        const hostDrawMs = ctx.state.pendingRafHostDrawMs;

        ctx.state.pendingRafFrame = null;
        ctx.state.pendingRafHostDrawMs = Number.NaN;
        renderAndClose(ctx, frame, hostDrawMs);
    }

    reportFirstPicture(ctx);
}

/**
 * Apply a live A/V sync delay change; dialling to 0 flushes the ring to its
 * latest frame immediately and closes the older ones as drops.
 * @param ctx - Session context.
 * @param nextDelayMs - New video sync delay in milliseconds.
 */
export function applySyncDelay(ctx: DcContext, nextDelayMs: number): void {
    if (ctx.state.stopped) {
        return;
    }

    ctx.state.videoSyncDelayMs = nextDelayMs;

    if (nextDelayMs === 0) {
        ctx.state.framesDropped += ctx.delayedFrames.drain(
            Number.POSITIVE_INFINITY
        );
    }
}
