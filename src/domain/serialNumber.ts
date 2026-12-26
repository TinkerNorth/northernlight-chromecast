/**
 * Measure how far one frame id is from another. Ids are u32 counters that wrap
 * from 2^32 - 1 to 0, so the difference is taken modulo 2^32 and read as a
 * signed number: positive when `to` comes after `from`.
 * @param from - Frame id to measure from.
 * @param to - Frame id to measure to.
 * @returns Signed distance.
 */
export function serialDistance(from: number, to: number): number {
    return (to - from) | 0;
}

/** What is further ahead than this is no overtaking: the ids jumped. */
const MAX_OVERTAKEN_BY = 1000;

/**
 * Tell whether a newer frame overtook this one. Frames that pass each other on
 * the way are a few ids apart. One that seems far ahead comes from a sender
 * whose ids started again: taken for newer, it would keep the picture away for
 * as long as the new ids need to pass it.
 * @param frameId - The frame.
 * @param newerId - The frame that may have overtaken it.
 * @returns True when it did.
 */
export function isOvertaken(frameId: number, newerId: number): boolean {
    const ahead = serialDistance(frameId, newerId);

    return ahead > 0 && ahead <= MAX_OVERTAKEN_BY;
}
