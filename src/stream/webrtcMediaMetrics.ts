import type { WebRtcMediaMetrics } from '../domain/protocol';
import {
    extractWebRtcStats,
    type ExtractedWebRtcStats
} from '../domain/webrtcStats';
import { readWebCodecsAudioMetrics } from './audioRenderers';
import { mapPeerState } from './guards';
import type { StreamMetricsSnapshot } from './types';
import type { WebRtcSessionCore } from './webrtcSessionCore';

/**
 * Combine extracted RTC stats, DataChannel audio telemetry and rVFC/rAF
 * rolling windows into the WebRTC Media metrics record.
 * @param core - WebRTC session core.
 * @param extracted - Stats extracted from the latest getStats() report.
 * @returns WebRTC Media metrics.
 */
function buildWebRtcMediaMetrics(
    core: WebRtcSessionCore,
    extracted: ExtractedWebRtcStats
): WebRtcMediaMetrics {
    const audioMetrics = readWebCodecsAudioMetrics(
        core.state.audioPipeline,
        core.state.audioInitError
    );
    const e2eSummary = core.e2eWindow.percentiles();
    const playback = core.video.getPlaybackQuality();
    const rvfcFps = core.rvfcFpsWindow.fps(core.scope.performance.now());

    return {
        audioArrivalE2eP50Ms: audioMetrics.audioArrivalE2eP50Ms,
        audioChannels: audioMetrics.audioChannels,
        audioCodec: audioMetrics.audioCodec,
        audioConcealedSamples: extracted.audioConcealedSamples,
        audioDecodeP50Ms: audioMetrics.audioDecodeP50Ms,
        audioError: audioMetrics.audioError,
        audioFramesDecoded: audioMetrics.audioFramesDecoded,
        audioFramesDropped: audioMetrics.audioFramesDropped,
        audioJbDelayMs: extracted.audioJbDelayMs,
        audioJbMinDelayMs: extracted.audioJbMinDelayMs,
        audioOutputLatencyMs: audioMetrics.audioOutputLatencyMs,
        audioPacketsLost: extracted.audioPacketsLost,
        audioPacketsReceived: extracted.audioPacketsReceived,
        audioPlayoutDelayMs: extracted.audioPlayoutDelayMs,
        audioRender: audioMetrics.audioRender,
        channelsRefused: core.state.channelsRefused,
        codec: extracted.codec,
        decodeMs: extracted.decodeMs,
        e2eMinMs: e2eSummary.min,
        e2eP50Ms: e2eSummary.p50,
        e2eP95Ms: e2eSummary.p95,
        fps: extracted.fps,
        frameHeight: extracted.frameHeight,
        framesDecoded: extracted.framesDecoded,
        framesDropped: extracted.framesDropped,
        framesReceived: extracted.framesReceived,
        frameWidth: extracted.frameWidth,
        jbDelayMs: extracted.jbDelayMs,
        playbackDropped: playback?.droppedVideoFrames ?? null,
        playbackTotal: playback?.totalVideoFrames ?? null,
        presE2eP50Ms: core.presE2eWindow.percentiles().p50,
        processingDelayMs: extracted.processingDelayMs,
        rafFps: core.rafTracker.fps(),
        rttMs: core.clockSync.summary().rttMinMs ?? extracted.rttMs,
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
    const extracted = extractWebRtcStats(
        stats,
        state.prevStats,
        core.scope.performance.now()
    );

    state.prevStats = extracted.cursor;

    return Object.freeze({
        metrics: Object.freeze(buildWebRtcMediaMetrics(core, extracted)),
        mode: 'webrtc-media',
        sessionId: request.sessionId,
        state: mapPeerState(pc)
    });
}
