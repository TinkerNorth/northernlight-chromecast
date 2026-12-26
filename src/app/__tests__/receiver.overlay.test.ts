import { describe, expect, test } from 'vitest';
import {
    OVERLAY_INTRO_FADE_MS,
    OVERLAY_INTRO_HOLD_MS,
    OVERLAY_REFRESH_MS
} from '../../domain/overlay';
import { flush, setup } from './receiver.helpers';

describe('createReceiver overlay HUD', () => {
    test('manages intro and pinned overlay HUD lifecycles, auto-stop, cleanup and getMetrics errors', async () => {
        let shouldRejectMetrics = false;
        const { advanceNow, cast, overlay, receiver, stream, timers } = setup({
            streamOptions: {
                onGetMetrics: async () => {
                    if (shouldRejectMetrics) {
                        return Promise.reject(new Error('metrics transient'));
                    }

                    return Promise.resolve(
                        Object.freeze({
                            metrics: null,
                            mode: 'webcodecs-dc',
                            sessionId: 's-1',
                            state: 'connected'
                        })
                    );
                }
            }
        });

        // Intro mode: renders visible, retries after transient error, fades, then auto-stops at 9.2s.
        cast.deliver({
            data: {
                mode: 'webcodecs-dc',
                overlay: 'intro',
                requestId: 'ov-intro',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        await flush();

        stream.starts[0]?.onRendering();
        await flush();

        expect(overlay.rendered).toHaveLength(1);
        expect(overlay.rendered[0]?.phase).toBe('visible');
        expect(timers.pendingDelays()).toEqual([OVERLAY_REFRESH_MS]);

        // Transient getMetrics rejection while intro still active keeps polling alive.
        shouldRejectMetrics = true;
        advanceNow(500);
        timers.fireAll();
        await flush();
        expect(timers.pending()).toBe(1);

        // Next tick succeeds at fading window (8000ms).
        shouldRejectMetrics = false;
        advanceNow(OVERLAY_INTRO_HOLD_MS - 500);
        timers.fireAll();
        await flush();
        expect(overlay.rendered.slice(-1)[0]?.phase).toBe('fading');
        expect(timers.pending()).toBe(1);

        // Past hold + fade (9200ms) -> renders hidden and stops polling automatically.
        advanceNow(OVERLAY_INTRO_FADE_MS);
        timers.fireAll();
        await flush();
        expect(overlay.rendered.slice(-1)[0]?.phase).toBe('hidden');
        expect(timers.pending()).toBe(0);

        // Intro error after expiry stops rescheduling cleanly.
        shouldRejectMetrics = true;
        cast.deliver({
            data: {
                mode: 'webcodecs-dc',
                overlay: 'intro',
                requestId: 'ov-intro-err',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        await flush();
        stream.starts[1]?.onRendering();
        advanceNow(OVERLAY_INTRO_HOLD_MS + OVERLAY_INTRO_FADE_MS);
        await flush();
        expect(timers.pending()).toBe(0);

        // Pinned mode stays alive across ticks and hides cleanly on STREAM_STOP and shutdown.
        shouldRejectMetrics = false;
        cast.deliver({
            data: {
                mode: 'webcodecs-dc',
                overlay: 'pinned',
                requestId: 'ov-pinned',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        await flush();

        const hidesBeforeRender = overlay.hideCalls();

        stream.starts[2]?.onRendering();
        await flush();
        expect(overlay.rendered.slice(-1)[0]?.phase).toBe('visible');
        expect(timers.pending()).toBe(1);

        advanceNow(60_000);
        timers.fireAll();
        await flush();
        expect(overlay.rendered.slice(-1)[0]?.phase).toBe('visible');
        expect(timers.pending()).toBe(1);

        cast.deliver({
            data: { requestId: 'ov-stop', type: 'STREAM_STOP' },
            senderId: 's1'
        });
        expect(timers.pending()).toBe(0);
        expect(overlay.hideCalls()).toBeGreaterThan(hidesBeforeRender);

        // Late getMetrics resolution after stop/shutdown does not render or reschedule.
        const deferredMetrics: { resolve: (() => void) | null } = {
            resolve: null
        };
        const lateCase = setup({
            streamOptions: {
                onGetMetrics: async () =>
                    new Promise((resolve) => {
                        deferredMetrics.resolve = (): void => {
                            resolve({
                                metrics: null,
                                mode: 'webcodecs-dc',
                                sessionId: 's-1',
                                state: 'connected'
                            });
                        };
                    })
            }
        });

        lateCase.cast.deliver({
            data: {
                mode: 'webcodecs-dc',
                overlay: 'pinned',
                requestId: 'ov-late',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        await flush();
        lateCase.stream.starts[0]?.onRendering();
        lateCase.receiver.shutdown();
        deferredMetrics.resolve?.();
        await flush();
        expect(lateCase.overlay.rendered).toEqual([]);
        expect(lateCase.timers.pending()).toBe(0);
        expect(receiver).toBeDefined();
    });

    test('toggles HUD live via STREAM_OVERLAY, prevents concurrent getMetrics overlap and cancels stale polls on toggle', async () => {
        let inFlight = 0;
        let maxInFlight = 0;
        const resolvers: (() => void)[] = [];
        const { cast, overlay, stream, timers } = setup({
            streamOptions: {
                onGetMetrics: async () => {
                    inFlight += 1;
                    maxInFlight = Math.max(maxInFlight, inFlight);

                    return new Promise((resolve) => {
                        resolvers.push(() => {
                            inFlight -= 1;
                            resolve(
                                Object.freeze({
                                    metrics: null,
                                    mode: 'webcodecs-dc',
                                    sessionId: 's-1',
                                    state: 'connected'
                                })
                            );
                        });
                    });
                }
            }
        });

        cast.emitReady(1);
        cast.deliver({
            data: {
                captureStrategy: 'virtual',
                mode: 'webcodecs-dc',
                requestId: 'start-1',
                type: 'STREAM_START'
            },
            senderId: 's1'
        });
        await flush();
        stream.starts[0]?.onRendering();
        await flush();

        // Clean video at rest by default: zero HUD renders, zero HUD timers.
        expect(overlay.rendered).toEqual([]);
        expect(timers.pending()).toBe(0);
        expect(cast.broadcasts.slice(-1)[0]?.message).toMatchObject({
            stream: {
                captureStrategy: 'virtual',
                overlayMode: 'off',
                stage: 'live'
            }
        });

        // Live toggle on starts 2 Hz polling with captureStrategy without restarting stream.
        cast.deliver({
            data: {
                overlayMode: 'pinned',
                requestId: 'ov-on',
                type: 'STREAM_OVERLAY'
            },
            senderId: 's1'
        });
        expect(stream.starts).toHaveLength(1);
        expect(cast.sent.slice(-1)[0]?.message).toEqual({
            requestId: 'ov-on',
            sessionId: 's-1',
            type: 'STREAM_ACK'
        });
        expect(cast.broadcasts.slice(-1)[0]?.message).toMatchObject({
            stream: {
                captureStrategy: 'virtual',
                overlayMode: 'pinned',
                stage: 'live'
            }
        });

        // Slow getMetrics never schedules an overlapping poll while still pending.
        expect(inFlight).toBe(1);
        expect(timers.pending()).toBe(0);
        resolvers.shift()?.();
        await flush();

        expect(maxInFlight).toBe(1);
        expect(overlay.rendered).toHaveLength(1);
        expect(overlay.rendered[0]?.badges).toEqual(['WC-DC', 'Virtual']);
        expect(timers.pendingDelays()).toEqual([OVERLAY_REFRESH_MS]);

        // Start second poll, then toggle off before it resolves: stale result is ignored.
        timers.fireAll();
        expect(inFlight).toBe(1);

        const hidesBeforeOff = overlay.hideCalls();

        cast.deliver({
            data: {
                overlayMode: 'off',
                requestId: 'ov-off',
                type: 'STREAM_OVERLAY'
            },
            senderId: 's1'
        });
        expect(overlay.hideCalls()).toBe(hidesBeforeOff + 1);
        expect(cast.broadcasts.slice(-1)[0]?.message).toMatchObject({
            stream: {
                captureStrategy: 'virtual',
                overlayMode: 'off',
                stage: 'live'
            }
        });

        resolvers.shift()?.();
        await flush();
        expect(overlay.rendered).toHaveLength(1);
        expect(timers.pending()).toBe(0);
    });
});
