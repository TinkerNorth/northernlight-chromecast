import { describe, expect, test } from 'vitest';
import { reduceReceiver } from '../receiverReducer';
import { MAX_PROBE_WAITERS, type ReceiverEvent } from '../receiverState';
import type { CapabilityReport } from '../report';
import {
    HEALTHY_REPORT,
    liveState,
    readyState,
    received,
    run
} from './receiverMachine.helpers';

const PARTIAL_REPORT: CapabilityReport = {
    ...HEALTHY_REPORT,
    sections: {
        ...HEALTHY_REPORT.sections,
        webCodecs: { error: 'no answer within 10000 ms', ok: false }
    }
};

/**
 * Build a PROBE command event.
 * @param senderId - Requesting sender id.
 * @param requestId - Correlation id.
 * @returns CommandReceived event.
 */
function probe(senderId: string, requestId: string): ReceiverEvent {
    return received(senderId, { requestId, type: 'PROBE' });
}

describe('receiver machine: probing', () => {
    test('the first PROBE requests a run and later ones join it without starting another', () => {
        const first = reduceReceiver(readyState(), probe('s1', 'a'));
        const second = reduceReceiver(first.state, probe('s2', 'b'));

        expect(first.state.probe).toBe('running');
        expect(first.effects).toEqual([{ type: 'StartProbe' }]);
        expect(second.state.probe).toBe('running');
        expect(second.effects).toEqual([]);
        expect(second.state.probeWaiters).toEqual([
            { requestId: 'a', senderId: 's1' },
            { requestId: 'b', senderId: 's2' }
        ]);
        expect(Object.isFrozen(second.state.probeWaiters)).toBe(true);
    });

    test('a healthy report answers every waiter in order, and is cached', () => {
        const result = run(readyState(), [
            probe('s1', 'a'),
            probe('s2', 'b'),
            { report: HEALTHY_REPORT, type: 'ProbeSucceeded' }
        ]);

        expect(result.state).toMatchObject({
            cachedReport: HEALTHY_REPORT,
            probe: 'idle',
            probeWaiters: []
        });
        expect(result.effects.slice(1)).toEqual([
            {
                message: {
                    report: HEALTHY_REPORT,
                    requestId: 'a',
                    type: 'CAPABILITIES'
                },
                senderId: 's1',
                type: 'Send'
            },
            {
                message: {
                    report: HEALTHY_REPORT,
                    requestId: 'b',
                    type: 'CAPABILITIES'
                },
                senderId: 's2',
                type: 'Send'
            }
        ]);
    });

    test('a cached report is served at once, without a run', () => {
        const cached = run(readyState(), [
            probe('s1', 'a'),
            { report: HEALTHY_REPORT, type: 'ProbeSucceeded' }
        ]).state;
        const result = reduceReceiver(cached, probe('s3', 'cached'));

        expect(result.state).toBe(cached);
        expect(result.effects).toEqual([
            {
                message: {
                    report: HEALTHY_REPORT,
                    requestId: 'cached',
                    type: 'CAPABILITIES'
                },
                senderId: 's3',
                type: 'Send'
            }
        ]);
    });

    test('a report with a failed section is delivered but never cached', () => {
        const result = run(readyState(), [
            probe('s1', 'a'),
            { report: PARTIAL_REPORT, type: 'ProbeSucceeded' }
        ]);
        const next = reduceReceiver(result.state, probe('s1', 'b'));

        expect(result.state.cachedReport).toBeNull();
        expect(result.effects.slice(-1)).toEqual([
            {
                message: {
                    report: PARTIAL_REPORT,
                    requestId: 'a',
                    type: 'CAPABILITIES'
                },
                senderId: 's1',
                type: 'Send'
            }
        ]);
        expect(next.effects).toEqual([{ type: 'StartProbe' }]);
    });

    test('a failed run answers every waiter with the same probe-failed ERROR', () => {
        const result = run(readyState(), [
            probe('s1', 'a'),
            probe('s2', 'b'),
            { message: 'batch failed', type: 'ProbeFailed' }
        ]);

        expect(result.state.probe).toBe('idle');
        expect(result.state.probeWaiters).toEqual([]);
        expect(result.effects.slice(1)).toEqual([
            {
                message: {
                    code: 'probe-failed',
                    message: 'batch failed',
                    requestId: 'a',
                    type: 'ERROR'
                },
                senderId: 's1',
                type: 'Send'
            },
            {
                message: {
                    code: 'probe-failed',
                    message: 'batch failed',
                    requestId: 'b',
                    type: 'ERROR'
                },
                senderId: 's2',
                type: 'Send'
            }
        ]);
    });

    test('the seventeenth pending waiter is refused as probe-busy and the slots free up when the run settles', () => {
        const waiting = run(
            readyState(),
            Array.from({ length: MAX_PROBE_WAITERS }, (_unused, index) =>
                probe('s1', `f${String(index)}`)
            )
        ).state;
        const overflow = reduceReceiver(waiting, probe('s2', 'overflow'));
        const settled = run(waiting, [
            { message: 'batch failed', type: 'ProbeFailed' }
        ]);

        expect(waiting.probeWaiters).toHaveLength(16);
        expect(overflow.state).toBe(waiting);
        expect(overflow.effects).toEqual([
            {
                message: {
                    code: 'probe-busy',
                    message: 'too many pending probe requests',
                    requestId: 'overflow',
                    type: 'ERROR'
                },
                senderId: 's2',
                type: 'Send'
            }
        ]);
        expect(settled.effects).toHaveLength(MAX_PROBE_WAITERS);
        expect(
            reduceReceiver(settled.state, probe('s2', 'next')).effects
        ).toEqual([{ type: 'StartProbe' }]);
    });

    test('a result with no run in flight changes nothing', () => {
        const state = liveState();

        expect(
            reduceReceiver(state, {
                report: HEALTHY_REPORT,
                type: 'ProbeSucceeded'
            })
        ).toEqual({ effects: [], state });
        expect(
            reduceReceiver(state, { message: 'late', type: 'ProbeFailed' })
        ).toEqual({ effects: [], state });
    });
});
