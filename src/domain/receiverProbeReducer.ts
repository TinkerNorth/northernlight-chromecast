import type { ErrorCode, OutgoingMessage } from './protocol';
import {
    MAX_PROBE_WAITERS,
    reduction,
    withState,
    type ProbeWaiter,
    type ReceiverEffect,
    type ReceiverState,
    type Reduction
} from './receiverState';
import type { CapabilityReport } from './report';

/**
 * Build an ERROR reply.
 * @param senderId - Recipient sender id.
 * @param requestId - Correlation id of the refused or failed request.
 * @param message - Error text for the sender.
 * @param code - Machine-readable error code.
 * @returns Send effect carrying the ERROR message.
 */
export function sendError(
    senderId: string,
    requestId: string | null,
    message: string,
    code: ErrorCode
): ReceiverEffect {
    return {
        message: { code, message, requestId, type: 'ERROR' },
        senderId,
        type: 'Send'
    };
}

/**
 * Answer every waiter of a settled probe run, in the order they asked.
 * @param waiters - Pending probe waiters.
 * @param build - Builds the reply for one waiter's request id.
 * @returns One Send effect per waiter.
 */
function answerWaiters(
    waiters: readonly ProbeWaiter[],
    build: (requestId: string | null) => OutgoingMessage
): readonly ReceiverEffect[] {
    return waiters.map((waiter) => ({
        message: build(waiter.requestId),
        senderId: waiter.senderId,
        type: 'Send'
    }));
}

/**
 * Handle PROBE: serve the cached healthy report, refuse beyond
 * MAX_PROBE_WAITERS pending waiters, otherwise join the run in flight or
 * start one.
 * @param state - Current state.
 * @param senderId - Requesting sender id.
 * @param requestId - Correlation id of the PROBE request.
 * @returns Reduction.
 */
export function reduceProbeCommand(
    state: ReceiverState,
    senderId: string,
    requestId: string | null
): Reduction {
    if (state.cachedReport !== null) {
        return reduction(state, [
            {
                message: {
                    report: state.cachedReport,
                    requestId,
                    type: 'CAPABILITIES'
                },
                senderId,
                type: 'Send'
            }
        ]);
    }

    if (state.probeWaiters.length >= MAX_PROBE_WAITERS) {
        return reduction(state, [
            sendError(
                senderId,
                requestId,
                'too many pending probe requests',
                'probe-busy'
            )
        ]);
    }

    const probeWaiters = Object.freeze([
        ...state.probeWaiters,
        { requestId, senderId }
    ]);

    if (state.probe !== 'idle') {
        return reduction(withState(state, { probeWaiters }));
    }

    return reduction(withState(state, { probe: 'running', probeWaiters }), [
        { type: 'StartProbe' }
    ]);
}

/**
 * Settle a probe run with its report: answer every waiter and cache the
 * report only when every section succeeded.
 * @param state - Current state.
 * @param report - Capability report of the run.
 * @returns Reduction.
 */
export function reduceProbeSucceeded(
    state: ReceiverState,
    report: CapabilityReport
): Reduction {
    if (state.probe === 'idle') {
        return reduction(state);
    }

    const healthy = Object.values(report.sections).every(
        (outcome) => outcome.ok
    );

    return reduction(
        withState(state, {
            cachedReport: healthy ? report : state.cachedReport,
            probe: 'idle',
            probeWaiters: Object.freeze([])
        }),
        answerWaiters(state.probeWaiters, (requestId) => ({
            report,
            requestId,
            type: 'CAPABILITIES'
        }))
    );
}

/**
 * Settle a failed probe run: every waiter gets the same ERROR.
 * @param state - Current state.
 * @param message - Failure text.
 * @returns Reduction.
 */
export function reduceProbeFailed(
    state: ReceiverState,
    message: string
): Reduction {
    if (state.probe === 'idle') {
        return reduction(state);
    }

    return reduction(
        withState(state, { probe: 'idle', probeWaiters: Object.freeze([]) }),
        answerWaiters(state.probeWaiters, (requestId) => ({
            code: 'probe-failed',
            message,
            requestId,
            type: 'ERROR'
        }))
    );
}

/**
 * Cancel a probe because a stream takes its place: the two would share one
 * main thread.
 * @param state - Current state.
 * @returns Reduction, with no effects when no probe runs.
 */
export function cancelProbe(state: ReceiverState): Reduction {
    const { effects, state: next } = reduceProbeFailed(
        state,
        'probe cancelled by a stream'
    );

    return next === state
        ? reduction(state)
        : reduction(next, [...effects, { type: 'CancelProbe' }]);
}
