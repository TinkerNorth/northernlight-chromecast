import { expectDefined } from './report';
import { copyBytes } from './bytes';
import { DHWC_FLAG, type DhwcChunkMessage, type DhwcFrame } from './dhwc';
import { isOvertaken, serialDistance } from './serialNumber';

export type DhwcDropReason = 'incomplete-frame' | 'reassembly-timeout';

export interface DhwcDroppedFrame {
    readonly frameId: number;
    readonly reason: DhwcDropReason;
}

export interface DhwcFrameReassembler {
    readonly drainDrops: () => readonly DhwcDroppedFrame[];
    readonly droppedIncomplete: () => number;
    /** Tell whether a keyframe is arriving that a lost frame, if any, did not overtake. */
    readonly isKeyframeArriving: (
        lostId: number | null,
        nowMs: number
    ) => boolean;
    readonly pruneExpired: (nowMs: number) => number;
    readonly push: (
        message: DhwcChunkMessage,
        nowMs?: number,
        isReliable?: boolean
    ) => DhwcFrame | null;
    readonly reset: () => void;
    /** Take the next frame that only waited for an older one. */
    readonly takeNext: () => DhwcFrame | null;
}

export interface KeyframeRequestGate {
    readonly count: () => number;
    readonly reset: () => void;
    readonly tryAcquire: (nowMs: number) => boolean;
}

interface PendingFrameEntry {
    readonly chunkCount: number;
    readonly chunks: (Uint8Array | undefined)[];
    readonly codec: number;
    readonly flags: number;
    /** The whole frame, once it is complete and waits for an older one. */
    frame: DhwcFrame | null;
    readonly frameId: number;
    readonly hostDrawMs: number;
    /** Whether its channel loses nothing: then it is late, but never lost. */
    readonly isReliable: boolean;
    /** Its key in the pending map. */
    readonly key: number;
    /** When its last chunk came. */
    lastSeenMs: number;
    receivedChunks: number;
    totalBytes: number;
}

/**
 * Mutable state shared by one reassembler's operations.
 */
interface ReassemblerState {
    readonly ageLimitMs: number;
    readonly drops: DhwcDroppedFrame[];
    incompleteDropped: number;
    /** The newest keyframe or delta handed on. */
    lastFrameId: number | null;
    readonly limit: number;
    readonly pending: Map<number, PendingFrameEntry>;
}

const EMPTY_DROPS: readonly DhwcDroppedFrame[] = Object.freeze([]);

/** A keyframe of which no chunk came for longer than this stands still. */
const ARRIVING_WITHIN_MS = 250;

/**
 * Tell whether a frame comes after the last one handed on, so that deltas
 * still to come may depend on it.
 * @param state - Reassembler state.
 * @param frameId - Frame id.
 * @returns True when it does, or when none was handed on yet.
 */
function isAwaited(state: ReassemblerState, frameId: number): boolean {
    return (
        state.lastFrameId === null ||
        serialDistance(state.lastFrameId, frameId) > 0
    );
}

/**
 * Tell whether deltas still to come may depend on a pending frame.
 * @param state - Reassembler state.
 * @param entry - Pending frame.
 * @returns True when they may.
 */
function isAwaitedEntry(
    state: ReassemblerState,
    entry: PendingFrameEntry
): boolean {
    return isAwaited(state, entry.frameId);
}

/**
 * Tell whether a pending frame is no keyframe.
 * @param _state - Reassembler state.
 * @param entry - Pending frame.
 * @returns True when it is a delta or a description.
 */
function isNoKeyframe(
    _state: ReassemblerState,
    entry: PendingFrameEntry
): boolean {
    return (entry.flags & DHWC_FLAG.KEY) === 0;
}

/**
 * Find the oldest pending frame that passes a test.
 * @param state - Reassembler state.
 * @param accepts - The test.
 * @returns The entry, if there is any.
 */
function findOldest(
    state: ReassemblerState,
    accepts: (state: ReassemblerState, entry: PendingFrameEntry) => boolean
): PendingFrameEntry | undefined {
    let oldest: PendingFrameEntry | undefined;

    for (const entry of state.pending.values()) {
        if (
            accepts(state, entry) &&
            (oldest === undefined ||
                serialDistance(entry.frameId, oldest.frameId) > 0)
        ) {
            oldest = entry;
        }
    }

    return oldest;
}

/**
 * Drop one pending frame and count it. The drop is reported unless no delta
 * still to come can depend on the frame.
 * @param state - Reassembler state.
 * @param entry - Pending frame being dropped.
 * @param reason - Drop reason.
 */
function dropPending(
    state: ReassemblerState,
    entry: PendingFrameEntry,
    reason: DhwcDropReason
): void {
    state.pending.delete(entry.key);
    state.incompleteDropped += 1;

    if (isAwaited(state, entry.frameId)) {
        state.drops.push(Object.freeze({ frameId: entry.frameId, reason }));
    }
}

/**
 * Drop pending frames whose last chunk came longer ago than the age limit,
 * reporting each as a reassembly timeout: one that is still arriving is not
 * lost. Frames of a reliable channel never expire, nor do complete ones that
 * wait for an older one.
 * @param state - Reassembler state.
 * @param nowMs - Current monotonic time in milliseconds.
 * @returns Number of frames that expired.
 */
function pruneExpiredFrames(state: ReassemblerState, nowMs: number): number {
    if (
        state.pending.size === 0 ||
        state.ageLimitMs <= 0 ||
        !Number.isFinite(nowMs) ||
        nowMs <= 0
    ) {
        return 0;
    }

    let expired = 0;

    for (const entry of state.pending.values()) {
        if (
            entry.frame === null &&
            !entry.isReliable &&
            nowMs - entry.lastSeenMs >= state.ageLimitMs
        ) {
            dropPending(state, entry, 'reassembly-timeout');
            expired += 1;
        }
    }

    return expired;
}

/**
 * Drop pending frames older than a complete keyframe, which makes them
 * undecodable anyway.
 * @param state - Reassembler state.
 * @param keyFrameId - Frame id of the complete keyframe.
 */
function purgeOlderPending(state: ReassemblerState, keyFrameId: number): void {
    for (const entry of state.pending.values()) {
        if (serialDistance(entry.frameId, keyFrameId) > 0) {
            state.pending.delete(entry.key);
            state.incompleteDropped += 1;
        }
    }
}

/**
 * Evict the oldest pending frame when there are more than the limit, reporting
 * it as an incomplete frame. A slow keyframe goes last: it alone lets the
 * picture go on.
 * @param state - Reassembler state.
 */
function evictOldest(state: ReassemblerState): void {
    if (state.pending.size <= state.limit) {
        return;
    }

    const [first] = state.pending.values();

    dropPending(
        state,
        expectDefined(
            findOldest(state, isNoKeyframe) ?? first,
            'oldest frame entry'
        ),
        'incomplete-frame'
    );
}

/**
 * Find the pending entry for a chunk's frame, creating it (and evicting the
 * oldest frames when over the limit) when this is the frame's first chunk.
 * @param state - Reassembler state.
 * @param key - Pending map key of the frame.
 * @param message - Decoded chunk message.
 * @param isReliable - Whether its channel loses nothing.
 * @returns The pending entry.
 */
function findOrCreateEntry(
    state: ReassemblerState,
    key: number,
    message: DhwcChunkMessage,
    isReliable: boolean
): PendingFrameEntry {
    const existing = state.pending.get(key);

    if (existing !== undefined) {
        return existing;
    }

    const entry: PendingFrameEntry = {
        chunkCount: message.chunkCount,
        chunks: new Array<Uint8Array | undefined>(message.chunkCount),
        codec: message.codec,
        flags: message.flags,
        frame: null,
        frameId: message.frameId,
        hostDrawMs: message.hostDrawMs,
        isReliable,
        key,
        lastSeenMs: 0,
        receivedChunks: 0,
        totalBytes: 0
    };

    state.pending.set(key, entry);
    evictOldest(state);

    return entry;
}

/**
 * Store a copy of a chunk's payload unless that chunk index already arrived.
 * @param entry - Pending frame entry.
 * @param message - Decoded chunk message.
 */
function storeChunk(entry: PendingFrameEntry, message: DhwcChunkMessage): void {
    if (entry.chunks[message.chunkIdx] !== undefined) {
        return;
    }

    const copy = copyBytes(message.payload);

    entry.chunks[message.chunkIdx] = copy;
    entry.receivedChunks += 1;
    entry.totalBytes += copy.byteLength;
}

/**
 * Concatenate a complete pending frame's chunks into one frozen frame.
 * @param entry - Pending frame entry with every chunk received.
 * @returns Frozen reassembled frame.
 */
function mergeChunks(entry: PendingFrameEntry): DhwcFrame {
    const merged = new Uint8Array(entry.totalBytes);
    let offset = 0;

    for (let idx = 0; idx < entry.chunkCount; idx += 1) {
        const chunk = expectDefined(entry.chunks[idx], `chunk ${idx}`);

        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }

    return Object.freeze({
        codec: entry.codec,
        flags: entry.flags,
        frameId: entry.frameId,
        hostDrawMs: entry.hostDrawMs,
        payload: merged
    });
}

/**
 * Decide whether a complete frame goes on. A description does at once, and so
 * does a keyframe, which outdates everything older. A delta waits while an
 * older frame is still arriving: it would be decoded against a missing one.
 * @param state - Reassembler state.
 * @param frame - Complete frame.
 * @returns True when it goes on, false when it waits.
 */
function releases(state: ReassemblerState, frame: DhwcFrame): boolean {
    if ((frame.flags & DHWC_FLAG.DESC) !== 0) {
        return true;
    }

    if ((frame.flags & DHWC_FLAG.KEY) !== 0) {
        purgeOlderPending(state, frame.frameId);
    } else if (state.pending.size > 0) {
        const oldest = findOldest(state, isAwaitedEntry);

        if (
            oldest !== undefined &&
            serialDistance(oldest.frameId, frame.frameId) > 0
        ) {
            return false;
        }
    }

    // One that was overtaken makes nothing older due again.
    if (
        state.lastFrameId === null ||
        !isOvertaken(frame.frameId, state.lastFrameId)
    ) {
        state.lastFrameId = frame.frameId;
    }

    return true;
}

/**
 * Add one chunk, returning its frame once complete and due. Chunks whose count
 * disagrees with the frame's first chunk are ignored.
 * @param state - Reassembler state.
 * @param message - Decoded chunk message.
 * @param nowMs - Arrival time in milliseconds.
 * @param isReliable - Whether its channel loses nothing.
 * @returns Frozen frame, or null when it is incomplete or has to wait.
 */
function pushChunk(
    state: ReassemblerState,
    message: DhwcChunkMessage,
    nowMs: number,
    isReliable: boolean
): DhwcFrame | null {
    // A keyframe outdates what is older: that is no loss to report.
    if ((message.flags & DHWC_FLAG.KEY) === 0) {
        pruneExpiredFrames(state, nowMs);
    }

    const key = message.frameId * 256 + message.flags;
    let entry: PendingFrameEntry | null = null;
    let frame: DhwcFrame;

    if (message.chunkCount === 1) {
        frame = Object.freeze({
            codec: message.codec,
            flags: message.flags,
            frameId: message.frameId,
            hostDrawMs: message.hostDrawMs,
            payload: copyBytes(message.payload)
        });
    } else {
        entry = findOrCreateEntry(state, key, message, isReliable);

        if (entry.chunkCount !== message.chunkCount) {
            return null;
        }

        entry.lastSeenMs = nowMs;
        storeChunk(entry, message);

        if (entry.receivedChunks < entry.chunkCount) {
            return null;
        }

        frame = mergeChunks(entry);
    }

    if (releases(state, frame)) {
        state.pending.delete(key);

        return frame;
    }

    entry ??= findOrCreateEntry(state, key, message, isReliable);
    entry.frame = frame;

    return null;
}

/**
 * Take the next frame that only waited for an older one.
 * @param state - Reassembler state.
 * @returns The frame, or null when none is due.
 */
function takeNextFrame(state: ReassemblerState): DhwcFrame | null {
    if (state.pending.size === 0) {
        return null;
    }

    const next = findOldest(state, isAwaitedEntry);

    if (next === undefined || next.frame === null) {
        return null;
    }

    state.pending.delete(next.key);
    state.lastFrameId = next.frameId;

    return next.frame;
}

/**
 * Tell whether a keyframe is arriving, which it is while its chunks keep
 * coming, and will let the picture go on.
 * @param state - Reassembler state.
 * @param lostId - The latest frame that was lost, or null when none was.
 * @param nowMs - Current monotonic time in milliseconds.
 * @returns True when one is.
 */
function hasArrivingKeyframe(
    state: ReassemblerState,
    lostId: number | null,
    nowMs: number
): boolean {
    for (const { flags, frameId, lastSeenMs } of state.pending.values()) {
        if (
            (flags & DHWC_FLAG.KEY) !== 0 &&
            nowMs - lastSeenMs <= ARRIVING_WITHIN_MS &&
            (lostId === null || !isOvertaken(frameId, lostId))
        ) {
            return true;
        }
    }

    return false;
}

/**
 * Create a bounded timed reassembler for single-chunk and multi-chunk DHWC
 * frames, which hands deltas on in the order of their ids.
 * Uses numeric frame keys and fixed chunk arrays to avoid per-chunk string and
 * Map allocations on the 60 fps hot path.
 * @param maxPending - Maximum incomplete frames retained simultaneously.
 * @param maxAgeMs - Milliseconds after its last chunk at which an incomplete frame is given up.
 * @returns Frozen DhwcFrameReassembler.
 */
export function createFrameReassembler(
    maxPending = 32,
    maxAgeMs = 80
): DhwcFrameReassembler {
    const state: ReassemblerState = {
        ageLimitMs: Math.max(0, maxAgeMs),
        drops: [],
        incompleteDropped: 0,
        lastFrameId: null,
        limit: Math.max(1, Math.floor(maxPending)),
        pending: new Map<number, PendingFrameEntry>()
    };

    return Object.freeze({
        drainDrops: (): readonly DhwcDroppedFrame[] =>
            state.drops.length === 0
                ? EMPTY_DROPS
                : Object.freeze(state.drops.splice(0)),
        droppedIncomplete: (): number => state.incompleteDropped,
        isKeyframeArriving: (lostId: number | null, nowMs: number): boolean =>
            hasArrivingKeyframe(state, lostId, nowMs),
        pruneExpired: (nowMs: number): number =>
            pruneExpiredFrames(state, nowMs),
        push: (
            message: DhwcChunkMessage,
            nowMs = 0,
            isReliable = false
        ): DhwcFrame | null => pushChunk(state, message, nowMs, isReliable),
        reset: (): void => {
            state.pending.clear();
            state.drops.length = 0;
            state.incompleteDropped = 0;
            state.lastFrameId = null;
        },
        takeNext: (): DhwcFrame | null => takeNextFrame(state)
    });
}

/**
 * Create a rate limiter gating receiver-to-sender STREAM_KEYFRAME requests to
 * at most one emission per minIntervalMs window.
 * @param minIntervalMs - Minimum milliseconds between permitted emissions (default 250).
 * @returns Frozen KeyframeRequestGate.
 */
export function createKeyframeRequestGate(
    minIntervalMs = 250
): KeyframeRequestGate {
    const intervalMs = Math.max(0, minIntervalMs);
    let lastSentAtMs: number | null = null;
    let sentCount = 0;

    return Object.freeze({
        count: (): number => sentCount,
        reset: (): void => {
            lastSentAtMs = null;
            sentCount = 0;
        },
        tryAcquire: (nowMs: number): boolean => {
            if (!Number.isFinite(nowMs)) {
                return false;
            }

            if (lastSentAtMs !== null && nowMs - lastSentAtMs < intervalMs) {
                return false;
            }

            lastSentAtMs = nowMs;
            sentCount += 1;

            return true;
        }
    });
}
