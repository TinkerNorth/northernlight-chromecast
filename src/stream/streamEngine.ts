import type {
    ActiveStreamSession,
    StreamEnginePort,
    StreamIceInput,
    StreamMetricsSnapshot,
    StreamOfferResult,
    StreamScope,
    StreamStagePort,
    StreamStartRequest
} from './types';
import { startWebCodecsDcSession } from './webcodecsDcSession';
import { startWebRtcMediaSession } from './webrtcMediaSession';

const IDLE_METRICS: StreamMetricsSnapshot = Object.freeze({
    metrics: null,
    mode: null,
    sessionId: null,
    state: 'idle'
});

/**
 * Create the browser streaming engine supporting both WebRTC Media and
 * WebCodecs-over-DataChannel sessions with single-session isolation and clean
 * cancellation across restarts or stops.
 * @param scope - Injected browser scope.
 * @param stage - Stage container port.
 * @returns Frozen StreamEnginePort.
 */
export function createStreamEngine(
    scope: StreamScope,
    stage: StreamStagePort
): StreamEnginePort {
    let active: ActiveStreamSession | null = null;
    let startToken = 0;

    const stop = (): void => {
        startToken += 1;

        const current = active;

        active = null;

        current?.stop();
    };

    return Object.freeze({
        addIceCandidate: async (
            sessionId: string,
            candidate: StreamIceInput
        ): Promise<void> => {
            if (active?.sessionId !== sessionId) {
                throw new Error('unknown or inactive stream session');
            }

            await active.addIceCandidate(candidate);
        },
        applyAnswer: async (sessionId: string, sdp: string): Promise<void> => {
            if (active?.sessionId !== sessionId) {
                throw new Error('unknown or inactive stream session');
            }

            await active.applyAnswer(sdp);
        },
        getMetrics: async (): Promise<StreamMetricsSnapshot> => {
            if (active === null) {
                return IDLE_METRICS;
            }

            return active.getMetrics();
        },
        setSyncDelay: (videoSyncDelayMs: number): void => {
            if (active === null) {
                throw new Error('unknown or inactive stream session');
            }

            active.setSyncDelay(videoSyncDelayMs);
        },
        start: async (
            request: StreamStartRequest
        ): Promise<StreamOfferResult> => {
            stop();

            const token = startToken;
            const started =
                request.mode === 'webrtc-media'
                    ? await startWebRtcMediaSession(scope, stage, request)
                    : await startWebCodecsDcSession(scope, stage, request);

            if (token !== startToken) {
                started.session.stop();
                throw new Error('stream start superseded');
            }

            active = started.session;

            return started.offer;
        },
        stop
    });
}
