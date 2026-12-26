import { describe, expect, test } from 'vitest';
import type { StreamHealth } from '../../domain/protocol';
import { createFakePeerConnection } from '../../test/fakeStreamScope';
import { classifyPeerLink } from '../guards';
import { createSessionHealth } from '../sessionHealth';

interface Rig {
    readonly health: ReturnType<typeof createSessionHealth>;
    readonly reports: StreamHealth[];
    readonly stop: () => void;
}

/**
 * Create a session health reporter that records what it reports.
 * @returns The reporter, its reports and a switch that stops the session.
 */
function createRig(): Rig {
    const reports: StreamHealth[] = [];
    let stopped = false;

    return {
        health: createSessionHealth(
            (health) => {
                reports.push(health);
            },
            () => stopped
        ),
        reports,
        stop: (): void => {
            stopped = true;
        }
    };
}

describe('classifyPeerLink', () => {
    test('reads the connection state, falling back to the ICE state on browsers without one', () => {
        const states: readonly (readonly [
            string | undefined,
            string | undefined,
            string
        ])[] = [
            ['failed', 'connected', 'failed'],
            ['disconnected', 'connected', 'interrupted'],
            ['connected', 'disconnected', 'up'],
            ['connecting', undefined, 'up'],
            ['new', undefined, 'up'],
            ['closed', undefined, 'up'],
            [undefined, 'failed', 'failed'],
            [undefined, 'disconnected', 'interrupted'],
            [undefined, 'checking', 'up'],
            [undefined, 'completed', 'up'],
            [undefined, undefined, 'up']
        ];

        for (const [connectionState, iceConnectionState, expected] of states) {
            const pc = createFakePeerConnection();

            pc.setConnectionState(connectionState);
            pc.setIceConnectionState(iceConnectionState);

            expect(
                classifyPeerLink(pc),
                `${String(connectionState)}/${String(iceConnectionState)}`
            ).toBe(expected);
        }
    });
});

describe('createSessionHealth', () => {
    test('reports nothing while the session is healthy, and each change of health exactly once', () => {
        const { health, reports } = createRig();

        expect(Object.isFrozen(health)).toBe(true);

        health.observeLiveness(10, 1, 0, false);
        health.observeLiveness(20, 2, 1_000, false);
        expect(reports).toEqual([]);

        health.observeLiveness(20, 2, 6_000, false);
        health.observeLiveness(20, 2, 7_000, false);
        expect(reports).toEqual(['stalled']);

        health.observeLiveness(20, 3, 8_000, false);
        health.observeLiveness(21, 3, 9_000, false);
        expect(reports).toEqual(['stalled', 'live']);
    });

    test('an interrupted connection is a stall and a restored one is live again, on either state event', () => {
        const { health, reports } = createRig();
        const pc = createFakePeerConnection();

        health.watchPeer(pc);
        pc.setConnectionState('connected');
        pc.onconnectionstatechange?.();
        expect(reports).toEqual([]);

        pc.setConnectionState('disconnected');
        pc.onconnectionstatechange?.();
        pc.oniceconnectionstatechange?.();
        expect(reports).toEqual(['stalled']);

        pc.setConnectionState('connected');
        pc.oniceconnectionstatechange?.();
        expect(reports).toEqual(['stalled', 'live']);
    });

    test('stays stalled until both the connection and the liveness check say the link is back', () => {
        const { health, reports } = createRig();
        const pc = createFakePeerConnection();

        health.watchPeer(pc);
        health.observeLiveness(0, 1, 0, false);
        health.observeLiveness(0, 1, 5_000, false);
        pc.setConnectionState('disconnected');
        pc.onconnectionstatechange?.();
        expect(reports).toEqual(['stalled']);

        health.observeLiveness(0, 2, 6_000, false);
        expect(reports).toEqual(['stalled']);

        pc.setConnectionState('connected');
        pc.onconnectionstatechange?.();
        expect(reports).toEqual(['stalled', 'live']);
    });

    test('a failed connection, an exhausted decoder or a codec that cannot be played is reported once and nothing follows it', () => {
        const connection = createRig();
        const pc = createFakePeerConnection();

        connection.health.watchPeer(pc);
        pc.setConnectionState('failed');
        pc.onconnectionstatechange?.();
        pc.onconnectionstatechange?.();
        pc.setConnectionState('connected');
        pc.onconnectionstatechange?.();
        connection.health.reportFailed('decoder-failed');
        connection.health.observeLiveness(0, 1, 0, false);
        connection.health.observeLiveness(0, 1, 60_000, false);
        expect(connection.reports).toEqual(['connection-failed']);

        for (const failure of [
            'decoder-failed',
            'start-failed',
            'unsupported'
        ] as const) {
            const { health, reports } = createRig();

            health.reportFailed(failure);
            health.reportFailed('decoder-failed');
            health.observeLiveness(0, 1, 0, false);
            health.observeLiveness(0, 1, 60_000, false);
            expect(reports).toEqual([failure]);
        }
    });

    test('says again that the link is lost once there is a picture, and only then', () => {
        const { health, reports, stop } = createRig();
        const pc = createFakePeerConnection();

        health.repeatStall();
        expect(reports).toEqual([]);
        health.watchPeer(pc);
        pc.setConnectionState('disconnected');
        pc.onconnectionstatechange?.();
        health.repeatStall();
        expect(reports).toEqual(['stalled', 'stalled']);
        pc.setConnectionState('connected');
        pc.onconnectionstatechange?.();
        health.repeatStall();
        expect(reports).toEqual(['stalled', 'stalled', 'live']);
        pc.setConnectionState('disconnected');
        pc.onconnectionstatechange?.();
        stop();
        health.repeatStall();
        expect(reports).toHaveLength(4);
    });

    test('a stopped session reports nothing', () => {
        const { health, reports, stop } = createRig();
        const pc = createFakePeerConnection();

        health.watchPeer(pc);
        stop();
        pc.setConnectionState('failed');
        pc.onconnectionstatechange?.();
        health.reportFailed('decoder-failed');
        health.observeLiveness(0, 1, 0, false);
        health.observeLiveness(0, 1, 60_000, false);

        expect(reports).toEqual([]);
    });
});
