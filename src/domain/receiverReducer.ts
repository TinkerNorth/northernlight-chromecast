import type { IncomingCommand, StopReason } from './protocol';
import {
    reduceProbeCommand,
    reduceProbeFailed,
    reduceProbeSucceeded,
    sendError
} from './receiverProbeReducer';
import {
    armLeaveTimer,
    clearTimer,
    isWorkEvent,
    reduction,
    withState,
    type ReceiverEffect,
    type ReceiverEvent,
    type ReceiverState,
    type ReceiverWorkEvent,
    type Reduction
} from './receiverState';
import {
    endStream,
    failStream,
    reduceStreamAnswer,
    reduceStreamHealth,
    reduceStreamIce,
    reduceStreamOverlay,
    reduceStreamRendering,
    reduceStreamStart,
    reduceStreamStallTimedOut,
    reduceStreamStartFailed,
    reduceStreamStartTimedOut,
    reduceStreamSyncDelay,
    refuseNonOwner
} from './receiverStreamReducer';
import {
    decideAtReady,
    decideWhenSenderLeaves,
    type PresenceAction
} from './senderPresence';

/**
 * Stop the receiver: drop the cached report, clear the pending close,
 * tear down any stream, cancel a probe in flight and release
 * the Cast listeners.
 * @param state - Current state.
 * @param closeApplication - Whether to also ask Cast to close the application.
 * @param first - Effects to run before anything is released.
 * @returns Reduction into the stopped state.
 */
function shutDown(
    state: ReceiverState,
    closeApplication: boolean,
    first: readonly ReceiverEffect[] = []
): Reduction {
    const stopped = endStream(
        withState(state, {
            cachedReport: null,
            lifecycle: 'stopped',
            probe: 'idle',
            probeWaiters: Object.freeze([])
        }),
        null
    );
    const effects: ReceiverEffect[] = [
        ...first,
        clearTimer('leave'),
        ...stopped.effects
    ];

    if (state.probe !== 'idle') {
        effects.push({ type: 'CancelProbe' });
    }

    effects.push({ type: 'ReleaseListeners' });

    if (closeApplication) {
        effects.push({ type: 'StopApplication' });
    }

    return reduction(stopped.state, effects);
}

/**
 * Apply a sender presence decision: close at once, close after the grace
 * period, or stay and forget any pending close. While the TV says why a stream
 * failed, its close is already due and nobody's presence moves it.
 * @param state - Current state.
 * @param action - Presence decision.
 * @returns Reduction with the presence decision applied.
 */
function applyPresence(
    state: ReceiverState,
    action: PresenceAction
): Reduction {
    if (state.streamFailure !== null) {
        return reduction(state);
    }

    if (action === 'close-now') {
        return shutDown(state, true);
    }

    return reduction(state, [
        action === 'stay' ? clearTimer('leave') : armLeaveTimer()
    ]);
}

/**
 * Handle STOP: close at once, or, when the owner says it failed, end its
 * stream with that reason. A sender that says so after the stream has failed
 * changes nothing: the TV already says why, and closes on its own.
 * @param state - Current state.
 * @param reason - Why the sender stops, or null.
 * @returns Reduction.
 */
function reduceStop(
    state: ReceiverState,
    reason: StopReason | null
): Reduction {
    if (reason === 'failed') {
        if (state.session !== null) {
            return failStream(state, state.session, 'sender-failed');
        }

        if (state.streamFailure !== null) {
            return reduction(state);
        }
    }

    return shutDown(state, true);
}

/**
 * Handle STREAM_STOP: answer with the resulting STATUS, and close at once when
 * it ended a stream. Without one there is nothing to stop, and a line that says
 * why the last one failed stays.
 * @param state - Current state.
 * @param senderId - Requesting sender id.
 * @param requestId - Correlation id of the request.
 * @returns Reduction.
 */
function reduceStreamStop(
    state: ReceiverState,
    senderId: string,
    requestId: string | null
): Reduction {
    const reply: ReceiverEffect = { requestId, senderId, type: 'ReplyStatus' };

    return state.session === null
        ? reduction(state, [reply])
        : shutDown(state, true, [reply]);
}

/**
 * Handle a sender leaving. When the owner left, or no sender remains, a stream
 * ends: at once and with the receiver when it left on purpose, with the reason
 * on the TV when it vanished. Otherwise the presence decision is applied.
 * @param state - Current state.
 * @param event - Sender departure details.
 * @returns Reduction.
 */
function reduceSenderDisconnected(
    state: ReceiverState,
    event: Extract<ReceiverEvent, { readonly type: 'SenderDisconnected' }>
): Reduction {
    const { reason, remainingSenders, senderId } = event;
    const { session } = state;

    if (
        session === null ||
        (senderId !== session.ownerId && remainingSenders > 0)
    ) {
        return applyPresence(
            state,
            decideWhenSenderLeaves(remainingSenders, reason)
        );
    }

    return reason === 'requested'
        ? shutDown(state, true)
        : failStream(state, session, 'connection-failed');
}

/**
 * Route one parsed Dish Cast command.
 * @param state - Current state.
 * @param senderId - Requesting sender id.
 * @param command - Parsed command.
 * @returns Reduction.
 */
function reduceCommand(
    state: ReceiverState,
    senderId: string,
    command: IncomingCommand
): Reduction {
    switch (command.type) {
        case 'PING':
            return reduction(state, [
                { requestId: command.requestId, senderId, type: 'ReplyStatus' }
            ]);
        case 'PROBE':
            return (
                refuseNonOwner(state, senderId, command.requestId) ??
                reduceProbeCommand(state, senderId, command.requestId)
            );
        case 'STOP':
            return (
                refuseNonOwner(state, senderId, command.requestId) ??
                reduceStop(state, command.reason)
            );
        case 'STREAM_ANSWER':
            return reduceStreamAnswer(state, senderId, command);
        case 'STREAM_ICE':
            return reduceStreamIce(state, senderId, command);
        case 'STREAM_OVERLAY':
            return reduceStreamOverlay(state, senderId, command);
        case 'STREAM_START':
            return reduceStreamStart(state, senderId, command);
        case 'STREAM_STATS':
            return (
                refuseNonOwner(state, senderId, command.requestId) ??
                reduction(state, [
                    {
                        requestId: command.requestId,
                        senderId,
                        type: 'ReplyMetrics'
                    }
                ])
            );
        case 'STREAM_STOP':
            return (
                refuseNonOwner(state, senderId, command.requestId) ??
                reduceStreamStop(state, senderId, command.requestId)
            );
        case 'STREAM_SYNC_DELAY':
            return reduceStreamSyncDelay(state, senderId, command);
    }
}

/**
 * Reduce one event for a receiver that has not stopped. Events about the
 * receiver itself, its senders and their commands are handled here; probe and
 * stream events are passed on.
 * @param state - Current state (not stopped).
 * @param event - What happened.
 * @returns Reduction.
 */
function reduceLiveEvent(
    state: ReceiverState,
    event: ReceiverEvent
): Reduction {
    if (isWorkEvent(event)) {
        return reduceWorkEvent(state, event);
    }

    switch (event.type) {
        case 'CastReady':
            return applyPresence(
                withState(state, { lifecycle: 'ready' }),
                decideAtReady(event.senders)
            );
        case 'CommandReceived':
            return reduceCommand(state, event.senderId, event.command);
        case 'CommandRejected':
            return reduction(state, [
                sendError(
                    event.senderId,
                    event.requestId,
                    event.error,
                    'invalid-command'
                )
            ]);
        case 'LeaveGraceElapsed':
            return shutDown(state, true);
        case 'SenderConnected':
            return applyPresence(state, 'stay');
        case 'SenderDisconnected':
            return reduceSenderDisconnected(state, event);
        case 'ShutdownRequested':
            return shutDown(state, false);
        case 'Started':
            return reduction(
                state.lifecycle === 'created'
                    ? withState(state, { lifecycle: 'starting' })
                    : state
            );
    }
}

/**
 * Reduce an event raised by a probe run or a stream session.
 * @param state - Current state (not stopped).
 * @param event - Probe or stream event.
 * @returns Reduction.
 */
function reduceWorkEvent(
    state: ReceiverState,
    event: ReceiverWorkEvent
): Reduction {
    switch (event.type) {
        case 'ProbeFailed':
            return reduceProbeFailed(state, event.message);
        case 'ProbeSucceeded':
            return reduceProbeSucceeded(state, event.report);
        case 'StreamHealthChanged':
            return reduceStreamHealth(state, event.generation, event.health);
        case 'StreamRendering':
            return reduceStreamRendering(state, event.generation);
        case 'StreamStallTimedOut':
            return reduceStreamStallTimedOut(state, event.generation);
        case 'StreamStartFailed':
            return reduceStreamStartFailed(state, event);
        case 'StreamStartTimedOut':
            return reduceStreamStartTimedOut(state);
    }
}

/**
 * The receiver life cycle as a pure, total state machine: every event is
 * defined in every state, nothing here performs IO or reads a clock, and what
 * should happen comes back as an ordered list of effects for the coordinator
 * (src/app/receiver.ts) to run. A stopped receiver ignores every event.
 * @param state - Current immutable state.
 * @param event - What happened.
 * @returns The next state and the effects to run, in order.
 */
export function reduceReceiver(
    state: ReceiverState,
    event: ReceiverEvent
): Reduction {
    if (state.lifecycle === 'stopped') {
        return reduction(state);
    }

    return reduceLiveEvent(state, event);
}
