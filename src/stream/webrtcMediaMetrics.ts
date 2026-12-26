import type { WebRtcMediaMetrics } from '../domain/protocol';
import {
    extractWebRtcStats,
    type ExtractedWebRtcStats
} from '../domain/webrtcStats';
import { readWebCodecsAudioMetrics } from './audioRenderers';
import { mapPeerState } from './guards';
import type { StreamMetricsSnapshot } from './types';
import type { WebRtcSessionCore } from './webrtcSessionCore';

type ExtractedRtcFields = Omit<ExtractedWebRtcStats, 'cursor'>;

/**
 * Combine extracted RTC stats, DataChannel audio telemetry and rVFC/rAF
 * rolling windows into the WebRTC Media metrics record.
 * @param core - WebRTC session core.
 * @param extracted - Stats fields extracted from the latest getStats() report.
 * @returns WebRTC Media metrics.
 */
function buildWebRtcMediaMetrics(
    core: WebRtcSessionCore,
    extracted: ExtractedRtcFields
): WebRtcMediaMetrics {
    const audioMetrics = readWebCodecsAudioMetrics(
        core.state.audioPipeline,
        core.state.audioInitError
    );
    const e2eSummary = core.e2eWindow.percentiles();
    const playback = core.video.getPlaybackQuality();
    const rvfcFps = core.rvfcFpsWindow.fps(core.scope.performance.now());

    return {
        ...audioMetrics,
        ...extracted,
        channelsRefused: core.state.channelsRefused,
        e2eMinMs: e2eSummary.min,
        e2eP50Ms: e2eSummary.p50,
        e2eP95Ms: e2eSummary.p95,
        playbackDropped: playback?.droppedVideoFrames ?? null,
        playbackTotal: playback?.totalVideoFrames ?? null,
        presE2eP50Ms: core.presE2eWindow.percentiles().p50,
        rafFps: core.rafTracker.fps(),
        rttMs: core.clockSync.rttMinMs() ?? extracted.rttMs,
        rvfcFps,
        rxInternalMs: core.rxInternalWindow.percentiles().p50
    };
}

/**
 * Poll getStats() and build a frozen WebRTC Media metrics snapshot, or a
 * closed snapshot once the session has stopped.
 * @param core - WebRTC session core.
 * @returns Frozen StreamMetricsSnapshot.
 */
export async function collectWebRtcMediaMetrics(
    core: WebRtcSessionCore
): Promise<StreamMetricsSnapshot> {
    const { pc, request, state } = core;

    if (state.stopped) {
        return Object.freeze({
            metrics: null,
            mode: 'webrtc-media',
            sessionId: request.sessionId,
            state: 'closed'
        });
    }

    const stats = await pc.getStats();
    const { cursor, ...extracted } = extractWebRtcStats(
        stats,
        state.prevStats,
        core.scope.performance.now()
    );

    state.prevStats = cursor;

    return Object.freeze({
        metrics: Object.freeze(buildWebRtcMediaMetrics(core, extracted)),
        mode: 'webrtc-media',
        sessionId: request.sessionId,
        state: mapPeerState(pc)
    });
}
