import type { StreamHealth } from '../domain/protocol';
import { createLivenessMonitor } from '../domain/streamLiveness';
import { classifyPeerLink } from './guards';
import type { StreamPeerConnectionLike } from './types';

export interface SessionHealth {
    readonly observeLiveness: (
        frames: number,
        pongs: number,
        nowMs: number,
        isFrameDue: boolean
    ) => void;
    /** Report a stall again: nobody hears one before the first picture. */
    readonly repeatStall: () => void;
    readonly reportFailed: (
        health: 'decoder-failed' | 'start-failed' | 'unsupported'
    ) => void;
    readonly watchPeer: (pc: StreamPeerConnectionLike) => void;
}

/** How often a session checks that the frames that are due arrive. */
export const FRAME_CHECK_INTERVAL_MS = 500;

interface HealthState {
    interrupted: boolean;
    reported: StreamHealth;
    silent: boolean;
}

/**
 * Create the health reporter of one stream session. It folds three cold
 * signals into one health and reports only changes: the liveness check the
 * session runs on a steady tick, the peer connection's state
 * events, and video that can never play on. None of it runs per frame.
 *
 * An interrupted connection or a silent link is a stall the session can
 * recover from; a failed connection or decoder and a codec that cannot be
 * played are final.
 * @param report - Receives each change of health.
 * @param isStopped - Whether the session has been torn down.
 * @returns Frozen SessionHealth.
 */
export function createSessionHealth(
    report: (health: StreamHealth) => void,
    isStopped: () => boolean
): SessionHealth {
    const liveness = createLivenessMonitor();
    const state: HealthState = {
        interrupted: false,
        reported: 'live',
        silent: false
    };
    const publish = (health: StreamHealth): void => {
        const final = state.reported !== 'live' && state.reported !== 'stalled';

        if (isStopped() || final || state.reported === health) {
            return;
        }

        state.reported = health;
        report(health);
    };
    const publishLink = (): void => {
        publish(state.interrupted || state.silent ? 'stalled' : 'live');
    };

    return Object.freeze({
        observeLiveness: (
            frames: number,
            pongs: number,
            nowMs: number,
            isFrameDue: boolean
        ): void => {
            const verdict = liveness.observe(frames, pongs, nowMs, isFrameDue);

            if (verdict !== 'unchanged') {
                state.silent = verdict === 'stalled';
                publishLink();
            }
        },
        repeatStall: (): void => {
            if (!isStopped() && state.reported === 'stalled') {
                report('stalled');
            }
        },
        reportFailed: publish,
        watchPeer: (pc: StreamPeerConnectionLike): void => {
            const onStateChange = (): void => {
                const link = classifyPeerLink(pc);

                if (link === 'failed') {
                    publish('connection-failed');

                    return;
                }

                state.interrupted = link === 'interrupted';
                publishLink();
            };

            pc.onconnectionstatechange = onStateChange;
            pc.oniceconnectionstatechange = onStateChange;
        }
    });
}
