import { describe, expect, test } from 'vitest';
import { DISH_NAMESPACE } from '../../domain/protocol';
import type { CapabilityReport } from '../../domain/report';
import { MAX_PROBE_WAITERS } from '../receiver';
import { createDeferredProbe, flush, REPORT, setup } from './receiver.helpers';

describe('createReceiver probing', () => {
    test('shares one probe across overlapping requests, caches the completed report for the session and restores phase accurately', async () => {
        let calls = 0;
        const { cast, screen } = setup({
            runProbe: async (onSection) => {
                calls += 1;
                onSection('screen', {
                    error: `run-${String(calls)}`,
                    ok: false
                });

                return Promise.resolve(REPORT);
            }
        });

        cast.deliver({
            data: { requestId: 'a', type: 'PROBE' },
            senderId: 's1'
        });
        cast.deliver({
            data: { requestId: 'b', type: 'PROBE' },
            senderId: 's2'
        });
        await flush();

        expect(calls).toBe(1);
        expect(cast.sent.map((sent) => [sent.senderId, sent.message])).toEqual([
            ['s1', { report: REPORT, requestId: 'a', type: 'CAPABILITIES' }],
            ['s2', { report: REPORT, requestId: 'b', type: 'CAPABILITIES' }]
        ]);
        expect(cast.sent.every((entry) => Object.isFrozen(entry.message))).toBe(
            true
        );
        expect(screen.statuses).toEqual(['']);

        cast.emitReady(1);
        cast.deliver({
            data: { requestId: 'cached', type: 'PROBE' },
            senderId: 's3'
        });

        expect(calls).toBe(1);
        expect(screen.statuses).toEqual(['']);
        expect(cast.sent.slice(-1)[0]).toEqual({
            message: {
                report: REPORT,
                requestId: 'cached',
                type: 'CAPABILITIES'
            },
            namespace: DISH_NAMESPACE,
            senderId: 's3'
        });
        expect(Object.isFrozen(cast.sent.slice(-1)[0]?.message)).toBe(true);
    });

    test('delivers a report with failed sections to current waiters without caching it for subsequent PROBE requests', async () => {
        const partialReport: CapabilityReport = {
            ...REPORT,
            sections: {
                ...REPORT.sections,
                webCodecs: { error: 'no answer within 10000 ms', ok: false }
            }
        };
        let calls = 0;
        const { cast } = setup({
            runProbe: async () => {
                calls += 1;

                return Promise.resolve(calls === 1 ? partialReport : REPORT);
            }
        });

        cast.emitReady(1);
        cast.deliver({
            data: { requestId: 'p1', type: 'PROBE' },
            senderId: 's1'
        });
        cast.deliver({
            data: { requestId: 'p2', type: 'PROBE' },
            senderId: 's2'
        });
        await flush();

        expect(calls).toBe(1);
        expect(cast.sent.map((entry) => entry.message)).toEqual([
            { report: partialReport, requestId: 'p1', type: 'CAPABILITIES' },
            { report: partialReport, requestId: 'p2', type: 'CAPABILITIES' }
        ]);

        cast.deliver({
            data: { requestId: 'p3', type: 'PROBE' },
            senderId: 's1'
        });
        await flush();

        expect(calls).toBe(2);
        expect(cast.sent[2]?.message).toEqual({
            report: REPORT,
            requestId: 'p3',
            type: 'CAPABILITIES'
        });

        cast.deliver({
            data: { requestId: 'p4', type: 'PROBE' },
            senderId: 's2'
        });

        expect(calls).toBe(2);
        expect(cast.sent[3]?.message).toEqual({
            report: REPORT,
            requestId: 'p4',
            type: 'CAPABILITIES'
        });
    });

    test('keeps phase probing synchronously after PROBE and when READY arrives mid-probe, restoring ready once done', async () => {
        const deferred = createDeferredProbe();
        const { cast, screen } = setup({ runProbe: deferred.runner });

        cast.deliver({
            data: { requestId: 'pr1', type: 'PROBE' },
            senderId: 's1'
        });
        cast.deliver({
            data: { requestId: 'p0', type: 'PING' },
            senderId: 's1'
        });

        expect(cast.sent).toEqual([
            {
                message: {
                    display: { height: 1080, width: 1920 },
                    phase: 'probing',
                    protocol: 1,
                    requestId: 'p0',
                    stream: null,
                    streamFailure: null,
                    type: 'STATUS',
                    version: '0.1.0'
                },
                namespace: DISH_NAMESPACE,
                senderId: 's1'
            }
        ]);

        await flush();
        cast.emitReady(1);
        cast.deliver({
            data: { requestId: 'p1', type: 'PING' },
            senderId: 's1'
        });

        expect(cast.sent).toEqual([
            {
                message: {
                    display: { height: 1080, width: 1920 },
                    phase: 'probing',
                    protocol: 1,
                    requestId: 'p0',
                    stream: null,
                    streamFailure: null,
                    type: 'STATUS',
                    version: '0.1.0'
                },
                namespace: DISH_NAMESPACE,
                senderId: 's1'
            },
            {
                message: {
                    display: { height: 1080, width: 1920 },
                    phase: 'probing',
                    protocol: 1,
                    requestId: 'p1',
                    stream: null,
                    streamFailure: null,
                    type: 'STATUS',
                    version: '0.1.0'
                },
                namespace: DISH_NAMESPACE,
                senderId: 's1'
            }
        ]);

        deferred.resolve(REPORT);
        await flush();

        expect(screen.statuses).toEqual(['']);

        cast.deliver({
            data: { requestId: 'p2', type: 'PING' },
            senderId: 's1'
        });
        expect(cast.sent.slice(-1)[0]?.message).toEqual({
            display: { height: 1080, width: 1920 },
            phase: 'ready',
            protocol: 1,
            requestId: 'p2',
            stream: null,
            streamFailure: null,
            type: 'STATUS',
            version: '0.1.0'
        });
    });

    test('recovers cleanly from synchronous throw and async rejection in runProbe', async () => {
        let attempt = 0;
        const { cast, screen } = setup({
            runProbe: async () => {
                attempt += 1;

                if (attempt === 1) {
                    throw new Error('sync probe crash');
                }

                if (attempt === 2) {
                    return Promise.reject(new Error('async probe crash'));
                }

                return Promise.resolve(REPORT);
            }
        });

        cast.deliver({
            data: { requestId: 'r1', type: 'PROBE' },
            senderId: 's1'
        });
        await flush();

        expect(screen.statuses).toEqual(['']);
        cast.deliver({
            data: { requestId: 'p1', type: 'PING' },
            senderId: 's1'
        });

        cast.emitReady(1);
        cast.deliver({
            data: { requestId: 'r2', type: 'PROBE' },
            senderId: 's1'
        });
        await flush();

        expect(screen.statuses).toEqual(['']);
        cast.deliver({
            data: { requestId: 'p2', type: 'PING' },
            senderId: 's1'
        });

        cast.deliver({
            data: { requestId: 'r3', type: 'PROBE' },
            senderId: 's1'
        });
        await flush();

        expect(cast.sent.map((sent) => sent.message)).toEqual([
            {
                code: 'probe-failed',
                message: 'sync probe crash',
                requestId: 'r1',
                type: 'ERROR'
            },
            {
                display: { height: 1080, width: 1920 },
                phase: 'starting',
                protocol: 1,
                requestId: 'p1',
                stream: null,
                streamFailure: null,
                type: 'STATUS',
                version: '0.1.0'
            },
            {
                code: 'probe-failed',
                message: 'async probe crash',
                requestId: 'r2',
                type: 'ERROR'
            },
            {
                display: { height: 1080, width: 1920 },
                phase: 'ready',
                protocol: 1,
                requestId: 'p2',
                stream: null,
                streamFailure: null,
                type: 'STATUS',
                version: '0.1.0'
            },
            { report: REPORT, requestId: 'r3', type: 'CAPABILITIES' }
        ]);
        expect(screen.statuses).toEqual(['']);

        cast.deliver({
            data: { requestId: 'r4', type: 'PROBE' },
            senderId: 's2'
        });
        expect(attempt).toBe(3);
        expect(cast.sent.slice(-1)[0]?.message).toEqual({
            report: REPORT,
            requestId: 'r4',
            type: 'CAPABILITIES'
        });
    });

    test('caps concurrent PROBE waiters at 16, releases all waiter slots across rejected and resolved batches and serves cached replies afterwards', async () => {
        expect(MAX_PROBE_WAITERS).toBe(16);

        const batches = [createDeferredProbe(), createDeferredProbe()];
        let batchIndex = 0;
        const { cast } = setup({
            runProbe: async (onSection, signal) => {
                const current = batches[batchIndex];

                batchIndex += 1;

                if (current === undefined) {
                    throw new Error('unexpected extra probe run');
                }

                return current.runner(onSection, signal);
            }
        });

        for (let index = 1; index <= MAX_PROBE_WAITERS; index += 1) {
            cast.deliver({
                data: { requestId: `f${String(index)}`, type: 'PROBE' },
                senderId: 's1'
            });
        }

        cast.deliver({
            data: { requestId: 'overflow', type: 'PROBE' },
            senderId: 's2'
        });

        expect(cast.sent).toEqual([
            {
                message: {
                    code: 'probe-busy',
                    message: 'too many pending probe requests',
                    requestId: 'overflow',
                    type: 'ERROR'
                },
                namespace: DISH_NAMESPACE,
                senderId: 's2'
            }
        ]);

        await flush();
        batches[0]?.reject(new Error('batch failed'));
        await flush();

        expect(cast.sent).toHaveLength(MAX_PROBE_WAITERS + 1);
        expect(
            cast.sent
                .slice(1)
                .every(
                    (entry) =>
                        entry.message.type === 'ERROR' &&
                        entry.message.message === 'batch failed'
                )
        ).toBe(true);

        const afterFirstBatch = cast.sent.length;

        for (let index = 1; index <= MAX_PROBE_WAITERS; index += 1) {
            cast.deliver({
                data: { requestId: `r${String(index)}`, type: 'PROBE' },
                senderId: 's1'
            });
        }

        cast.deliver({
            data: { requestId: 'overflow-2', type: 'PROBE' },
            senderId: 's2'
        });

        expect(cast.sent[afterFirstBatch]?.message).toEqual({
            code: 'probe-busy',
            message: 'too many pending probe requests',
            requestId: 'overflow-2',
            type: 'ERROR'
        });

        await flush();
        batches[1]?.resolve(REPORT);
        await flush();

        expect(cast.sent).toHaveLength(afterFirstBatch + MAX_PROBE_WAITERS + 1);
        expect(
            cast.sent
                .slice(afterFirstBatch + 1)
                .every((entry) => entry.message.type === 'CAPABILITIES')
        ).toBe(true);

        cast.deliver({
            data: { requestId: 'after-batches', type: 'PROBE' },
            senderId: 's1'
        });

        expect(batchIndex).toBe(2);
        expect(cast.sent.slice(-1)[0]?.message).toEqual({
            report: REPORT,
            requestId: 'after-batches',
            type: 'CAPABILITIES'
        });
    });

    test('cancels in-flight probe on STOP, SHUTDOWN or shutdown(), suppresses its late result and sends no post-shutdown messages', async () => {
        const deferredStop = createDeferredProbe();
        const stopCase = setup({ runProbe: deferredStop.runner });

        stopCase.cast.deliver({
            data: { requestId: 'p1', type: 'PROBE' },
            senderId: 's1'
        });
        await flush();

        let stopCancelled = false;

        deferredStop.signals[0]?.onCancel(() => {
            stopCancelled = true;
        });

        const statusesBeforeStop = [...stopCase.screen.statuses];

        stopCase.cast.deliver({ data: { type: 'STOP' }, senderId: 's1' });
        expect(stopCancelled).toBe(true);
        expect(deferredStop.signals[0]?.isCancelled()).toBe(true);

        deferredStop.emitSection('screen', { ok: true, value: 'late' });
        deferredStop.resolve(REPORT);
        await flush();

        expect(stopCase.screen.statuses).toEqual(statusesBeforeStop);
        expect(stopCase.cast.sent).toEqual([]);
        expect(stopCase.cast.stopCalls()).toBe(1);

        const deferredShutdown = createDeferredProbe();
        const shutdownCase = setup({ runProbe: deferredShutdown.runner });

        shutdownCase.cast.deliver({
            data: { requestId: 'p2', type: 'PROBE' },
            senderId: 's1'
        });
        await flush();
        shutdownCase.cast.emitShutdown();
        expect(deferredShutdown.signals[0]?.isCancelled()).toBe(true);
        deferredShutdown.reject(new Error('probe cancelled'));
        await flush();

        expect(shutdownCase.cast.sent).toEqual([]);
        expect(shutdownCase.cast.stopCalls()).toBe(0);

        let syncStopProbeCalls = 0;
        const syncStopCase = setup({
            runProbe: async () => {
                syncStopProbeCalls += 1;

                return Promise.resolve(REPORT);
            }
        });

        syncStopCase.cast.deliver({
            data: { requestId: 'p3', type: 'PROBE' },
            senderId: 's1'
        });
        syncStopCase.receiver.shutdown();
        await flush();

        expect(syncStopProbeCalls).toBe(0);
        expect(syncStopCase.screen.statuses).toEqual(['']);
        expect(syncStopCase.cast.sent).toEqual([]);
    });

    test('swallows sendCustomMessage throws on PING, invalid commands and PROBE without spurious errors', async () => {
        const { cast } = setup();

        cast.setSendThrows(new Error('sender gone'));
        expect(() => {
            cast.deliver({
                data: { requestId: 'ping1', type: 'PING' },
                senderId: 's1'
            });
        }).not.toThrow();
        expect(() => {
            cast.deliver({
                data: { requestId: 'bad1', type: 'PLAY' },
                senderId: 's1'
            });
        }).not.toThrow();
        cast.deliver({
            data: { requestId: 'pr1', type: 'PROBE' },
            senderId: 's1'
        });
        await flush();

        expect(cast.sent.map((entry) => entry.message.type)).toEqual([
            'STATUS',
            'ERROR',
            'CAPABILITIES'
        ]);

        cast.setSendThrows(undefined);
        cast.deliver({
            data: { requestId: 'pr2', type: 'PROBE' },
            senderId: 's2'
        });
        await flush();

        expect(cast.sent).toHaveLength(4);
        expect(cast.sent[3]?.message).toEqual({
            report: REPORT,
            requestId: 'pr2',
            type: 'CAPABILITIES'
        });
    });

    test('a stream cancels the probe, and the late result of that run never answers a later one', async () => {
        const probe = createDeferredProbe();
        const { cast, stream } = setup({ runProbe: probe.runner });
        const start = {
            data: {
                mode: 'webrtc-media',
                requestId: 'start',
                type: 'STREAM_START'
            },
            senderId: 'pc'
        };
        const errorsTo = (senderId: string): readonly unknown[] =>
            cast.sent
                .filter((sent) => sent.senderId === senderId)
                .map((sent) => sent.message);

        cast.emitReady(2);
        cast.deliver({
            data: { requestId: 'a', type: 'PROBE' },
            senderId: 'other'
        });
        await flush();

        const failCancelledRun = probe.reject;

        cast.deliver(start);
        await flush();
        expect(probe.signals[0]?.isCancelled()).toBe(true);
        expect(stream.starts).toHaveLength(1);
        expect(errorsTo('other')).toMatchObject([
            { code: 'probe-failed', requestId: 'a', type: 'ERROR' }
        ]);
        expect(cast.broadcasts.slice(-1)[0]?.message).toMatchObject({
            phase: 'streaming',
            stream: { stage: 'starting' }
        });

        cast.deliver({
            data: { reason: 'failed', type: 'STOP' },
            senderId: 'pc'
        });
        cast.deliver({
            data: { requestId: 'b', type: 'PROBE' },
            senderId: 'other'
        });
        failCancelledRun(new Error('probe cancelled'));
        await flush();
        expect(errorsTo('other')).toHaveLength(1);
        probe.resolve(REPORT);
        await flush();
        expect(errorsTo('other')[1]).toEqual({
            report: REPORT,
            requestId: 'b',
            type: 'CAPABILITIES'
        });
    });

    test('a start and a probe in one breath run only the stream', async () => {
        const probe = createDeferredProbe();
        const { cast } = setup({ runProbe: probe.runner });

        cast.emitReady(1);
        cast.deliver({
            data: { requestId: 'a', type: 'PROBE' },
            senderId: 'pc'
        });
        cast.deliver({
            data: {
                mode: 'webrtc-media',
                requestId: 'start',
                type: 'STREAM_START'
            },
            senderId: 'pc'
        });
        await flush();
        expect(probe.signals).toEqual([]);
    });
});
