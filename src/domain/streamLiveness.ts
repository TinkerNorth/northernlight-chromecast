export const STREAM_STALL_AFTER_MS = 5_000;

export type LivenessVerdict = 'resumed' | 'stalled' | 'unchanged';

export interface LivenessMonitor {
    readonly observe: (
        frames: number,
        pongs: number,
        nowMs: number,
        isFrameDue: boolean
    ) => LivenessVerdict;
}

/**
 * Create a transport liveness monitor for one stream session. It is fed two
 * cumulative counters the session already keeps (video frames shown and
 * answered clock pings) by a check that runs twice a second, so the frame path
 * does no extra work.
 *
 * A sender showing a static screen sends no video at all, so frames alone
 * never prove a stall: the link is stalled only when neither counter moved for
 * stallAfterMs, and only after the sender has answered at least one ping.
 * A counter that is not a number reads as activity, which never stalls.
 *
 * A frame can be due instead: the sender promised a steady stream of them, or
 * the picture cannot go on without one. Then frames are the only evidence: a
 * pong does not excuse a missing one, and none is needed before a stall counts.
 * @param stallAfterMs - Silence that counts as a stall.
 * @returns Frozen LivenessMonitor.
 */
export function createLivenessMonitor(
    stallAfterMs = STREAM_STALL_AFTER_MS
): LivenessMonitor {
    let changedAtMs = 0;
    let lastFrames = -1;
    let lastPongs = -1;
    let stalled = false;

    return Object.freeze({
        observe: (
            frames: number,
            pongs: number,
            nowMs: number,
            isFrameDue: boolean
        ): LivenessVerdict => {
            const isExcused =
                !isFrameDue && (pongs === 0 || pongs !== lastPongs);

            if (frames !== lastFrames || isExcused) {
                const wasStalled = stalled;

                changedAtMs = nowMs;
                lastFrames = frames;
                lastPongs = pongs;
                stalled = false;

                return wasStalled ? 'resumed' : 'unchanged';
            }

            if (!stalled && nowMs - changedAtMs >= stallAfterMs) {
                stalled = true;

                return 'stalled';
            }

            return 'unchanged';
        }
    });
}
