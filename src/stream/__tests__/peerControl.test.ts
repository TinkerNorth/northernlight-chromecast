import { describe, expect, test } from 'vitest';
import type { StreamIceOutgoing } from '../../domain/protocol';
import {
    createFakePeerConnection,
    createFakeStreamEnv
} from '../../test/fakeStreamScope';
import { createPeerIceControl, createRafTracker } from '../peerControl';

describe('createPeerIceControl', () => {
    test('forwards local ICE candidates, deduplicates end-of-candidates and ignores post-stop events', async () => {
        const pc = createFakePeerConnection();
        const sent: StreamIceOutgoing[] = [];
        let stopped = false;
        const control = createPeerIceControl(
            pc,
            's-1',
            (msg) => {
                sent.push(msg);
            },
            () => stopped
        );

        pc.emitIceCandidate({
            candidate: 'candidate:1 1 UDP 1 192.0.2.1 5000 typ host',
            sdpMid: '0',
            sdpMLineIndex: 0
        });
        pc.emitIceCandidate({
            candidate: 'candidate:2 1 UDP 1 192.0.2.1 5001 typ host'
        });
        pc.emitIceCandidate({ candidate: '' });
        pc.emitIceCandidate(null);

        stopped = true;
        pc.emitIceCandidate({
            candidate: 'candidate:3 1 UDP 1 192.0.2.1 5002 typ host'
        });
        await control.addIceCandidate({
            candidate: null,
            sdpMid: null,
            sdpMLineIndex: null
        });
        await control.applyAnswer('v=0');

        expect(sent).toEqual([
            {
                candidate: 'candidate:1 1 UDP 1 192.0.2.1 5000 typ host',
                sdpMid: '0',
                sdpMLineIndex: 0,
                sessionId: 's-1',
                type: 'STREAM_ICE'
            },
            {
                candidate: 'candidate:2 1 UDP 1 192.0.2.1 5001 typ host',
                sdpMid: null,
                sdpMLineIndex: null,
                sessionId: 's-1',
                type: 'STREAM_ICE'
            },
            {
                candidate: null,
                sessionId: 's-1',
                type: 'STREAM_ICE'
            }
        ]);
        expect(pc.remoteAnswers).toEqual([]);
        expect(pc.addedIce).toEqual([]);
    });

    test('a queued candidate the browser refuses does not take the ones after it along', async () => {
        const pc = createFakePeerConnection();
        const taken: (string | undefined)[] = [];
        const control = createPeerIceControl(
            {
                ...pc,
                addIceCandidate: async (candidate): Promise<void> => {
                    if (candidate?.candidate === 'candidate:bad') {
                        return Promise.reject(new Error('bad candidate'));
                    }

                    taken.push(candidate?.candidate);

                    return Promise.resolve();
                }
            },
            's-1',
            () => undefined,
            () => false
        );

        for (const candidate of [
            'candidate:1',
            'candidate:bad',
            'candidate:2'
        ]) {
            await control.addIceCandidate({
                candidate,
                sdpMid: '0',
                sdpMLineIndex: 0
            });
        }

        await expect(control.applyAnswer('v=0')).resolves.toBeUndefined();
        expect(taken).toEqual(['candidate:1', 'candidate:2']);
    });

    test('queues remote ICE candidates before answer, caps queue at 128, drains on answer and checks offer SDP', async () => {
        const pc = createFakePeerConnection();
        const stopped = false;
        const control = createPeerIceControl(
            pc,
            's-2',
            () => undefined,
            () => stopped
        );

        expect(await control.createAndSetOffer()).toBe('v=0\r\n;fake-offer');

        for (let index = 0; index < 130; index += 1) {
            await control.addIceCandidate({
                candidate: `candidate:${index}`,
                sdpMid: '0',
                sdpMLineIndex: 0
            });
        }

        expect(pc.addedIce).toHaveLength(0);

        await control.applyAnswer('v=0\r\n;answer');
        expect(pc.remoteAnswers).toEqual([
            { sdp: 'v=0\r\n;answer', type: 'answer' }
        ]);
        expect(pc.addedIce).toHaveLength(128);

        await control.addIceCandidate({
            candidate: null,
            sdpMid: null,
            sdpMLineIndex: null
        });
        expect(pc.addedIce[128]).toBeNull();

        pc.setOfferResult({ sdp: '' });
        await expect(control.createAndSetOffer()).rejects.toThrow(
            'failed to create SDP offer'
        );

        const stopMidDrainPc = createFakePeerConnection();
        let drainStopped = false;
        let drainCount = 0;
        const origAdd = stopMidDrainPc.addIceCandidate;
        const wrappedPc = {
            ...stopMidDrainPc,
            addIceCandidate: async (
                cand?: RTCIceCandidateInit | null
            ): Promise<void> => {
                drainCount += 1;
                drainStopped = true;
                await origAdd(cand);
            }
        };
        const drainControl = createPeerIceControl(
            wrappedPc,
            's-3',
            () => undefined,
            () => drainStopped
        );

        await drainControl.addIceCandidate({
            candidate: 'c1',
            sdpMid: null,
            sdpMLineIndex: null
        });
        await drainControl.addIceCandidate({
            candidate: 'c2',
            sdpMid: null,
            sdpMLineIndex: null
        });
        await drainControl.applyAnswer('v=0');
        expect(drainCount).toBe(1);
    });
});

describe('createRafTracker', () => {
    test('tracks fps across rAF ticks, ignores double start and cancels cleanly on stop', () => {
        const env = createFakeStreamEnv();
        const tracker = createRafTracker(env.scope);
        let callbacks = 0;

        expect(tracker.fps()).toBeNull();
        tracker.start(() => {
            callbacks += 1;
        });
        tracker.start();

        env.fireRaf();
        expect(tracker.fps()).toBeNull();

        env.advanceTime(500);
        env.fireRaf();
        expect(callbacks).toBe(2);
        expect(tracker.fps()).toBe(2);

        // Steady 60 FPS for 1.5s scrolls the slow initial 500 ms interval out.
        for (let idx = 0; idx < 90; idx += 1) {
            env.advanceTime(1000 / 60);
            env.fireRaf();
        }

        expect(tracker.fps()).toBe(60);

        tracker.stop();
        tracker.stop();
        env.fireRaf();
        expect(callbacks).toBe(92);
    });

    test('guards stale rAF callbacks invoked after stop', () => {
        const env = createFakeStreamEnv();
        const captured: ((time: number) => void)[] = [];
        const leakyScope = {
            ...env.scope,
            cancelAnimationFrame: (): void => undefined,
            requestAnimationFrame: (onTick: (time: number) => void): number => {
                captured.push(onTick);

                return captured.length;
            }
        };
        const tracker = createRafTracker(leakyScope);

        tracker.start();
        tracker.stop();
        captured[0]?.(100);
        expect(tracker.fps()).toBeNull();
    });
});
