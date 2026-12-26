import {
    PROTOCOL_VERSION,
    type DisplaySize,
    type OutgoingMessage,
    type ReceiverPhase,
    type StreamFailure,
    type StreamFailureReason,
    type StreamStage,
    type StreamStatus
} from './protocol';
import {
    INITIAL_RECEIVER_STATE,
    withState,
    type ReceiverState
} from './receiverState';
import type { ScreenWords } from './words';

export interface ScreenView {
    readonly hidden: boolean;
    readonly status: string;
}

export interface StatusSnapshot {
    readonly phase: ReceiverPhase;
    readonly stream: StreamStatus | null;
    readonly streamFailure: StreamFailure | null;
}

/** What a STATUS says about the receiver itself, fixed from start to stop. */
export interface ReceiverIdentity {
    readonly display: DisplaySize | null;
    readonly version: string;
}

/**
 * Say why the last stream ended, in the TV's words. The detailed reason goes
 * to the senders in STATUS.
 * @param reason - Machine-readable failure reason.
 * @param words - The TV's words.
 * @returns One status line.
 */
function failureLine(reason: StreamFailureReason, words: ScreenWords): string {
    switch (reason) {
        case 'connection-failed':
        case 'stall-timeout':
            return words.lost;
        case 'decoder-failed':
        case 'sender-failed':
        case 'start-failed':
        case 'start-timeout':
        case 'unsupported':
            return words.unshown;
    }
}

/**
 * Say which stage a stream without a picture is in, in the TV's words.
 * @param stage - Stream stage.
 * @param words - The TV's words.
 * @returns One status line, empty while the picture shows.
 */
function stageLine(stage: StreamStage, words: ScreenWords): string {
    switch (stage) {
        case 'live':
            return '';
        case 'stalled':
            return words.lost;
        case 'starting':
            return words.starting;
    }
}

/**
 * Derive the one line on the TV, which is also the Cast application state:
 * the stream's stage, or why the last stream ended.
 * @param state - Receiver state.
 * @param words - The TV's words.
 * @returns One status line, empty when there is nothing to say.
 */
export function deriveStatusText(
    state: ReceiverState,
    words: ScreenWords
): string {
    if (state.session !== null) {
        return stageLine(state.session.stage, words);
    }

    return state.streamFailure === null
        ? ''
        : failureLine(state.streamFailure.reason, words);
}

/**
 * Derive what the TV shows when it is not the picture, which hides it only
 * while a stream is live: the glyph and the status line.
 * @param state - Receiver state.
 * @param words - The TV's words.
 * @returns Frozen screen view.
 */
export function deriveScreenView(
    state: ReceiverState,
    words: ScreenWords
): ScreenView {
    return Object.freeze({
        hidden: state.session?.stage === 'live',
        status: deriveStatusText(state, words)
    });
}

/**
 * Derive what the TV shows when the receiver could not even start.
 * @param words - The TV's words.
 * @returns Frozen screen view.
 */
export function deriveBootFailureView(words: ScreenWords): ScreenView {
    return deriveScreenView(
        withState(INITIAL_RECEIVER_STATE, {
            streamFailure: {
                message: null,
                reason: 'start-failed',
                sessionId: ''
            }
        }),
        words
    );
}

/**
 * Derive the status senders are told: an active stream session wins, then a
 * probe, then the idle phase.
 * @param state - Receiver state.
 * @returns Frozen status snapshot.
 */
export function deriveStatus(state: ReceiverState): StatusSnapshot {
    const { session } = state;
    let phase: ReceiverPhase =
        state.lifecycle === 'created' || state.lifecycle === 'starting'
            ? 'starting'
            : 'ready';

    if (session !== null) {
        phase = 'streaming';
    } else if (state.probe !== 'idle') {
        phase = 'probing';
    }

    return Object.freeze({
        phase,
        stream:
            session === null
                ? null
                : Object.freeze({
                      captureStrategy: session.captureStrategy,
                      mode: session.mode,
                      overlayMode: session.overlay,
                      sessionId: session.sessionId,
                      stage: session.stage
                  }),
        streamFailure: state.streamFailure
    });
}

/**
 * Tell whether two status snapshots would read the same to a sender, so an
 * unchanged status is never broadcast twice.
 * @param a - One snapshot, or null before the first broadcast.
 * @param b - Another snapshot.
 * @returns True when nothing a sender sees differs.
 */
export function sameStatus(
    a: StatusSnapshot | null,
    b: StatusSnapshot
): boolean {
    return (
        a?.phase === b.phase &&
        a.streamFailure === b.streamFailure &&
        a.stream?.sessionId === b.stream?.sessionId &&
        a.stream?.stage === b.stream?.stage &&
        a.stream?.overlayMode === b.stream?.overlayMode &&
        a.stream?.captureStrategy === b.stream?.captureStrategy
    );
}

/**
 * Build a STATUS message from a snapshot.
 * @param status - Status snapshot.
 * @param identity - Screen size and receiver version.
 * @param requestId - Correlation id of the request, or null for a broadcast.
 * @returns STATUS message.
 */
export function buildStatusMessage(
    status: StatusSnapshot,
    identity: ReceiverIdentity,
    requestId: string | null
): OutgoingMessage {
    return {
        display: identity.display,
        phase: status.phase,
        protocol: PROTOCOL_VERSION,
        requestId,
        stream: status.stream,
        streamFailure: status.streamFailure,
        type: 'STATUS',
        version: identity.version
    };
}
