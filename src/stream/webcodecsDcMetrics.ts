import { lookupDhwcCodec } from '../domain/dhwc';
import type { WebCodecsDcMetrics } from '../domain/protocol';
import { readWebCodecsAudioMetrics } from './audioRenderers';
import { mapPeerState } from './guards';
import type { DcContext } from './webcodecsDcContext';
import type { StreamMetricsSnapshot, StreamPeerConnectionLike } from './types';

/**
 * Build the frozen WebCodecsDcMetrics telemetry block for a live session.
 * @param ctx - Session context.
 * @returns Frozen metrics.
 */
function buildDcMetrics(ctx: DcContext): WebCodecsDcMetrics {
    const { renderer, request, state } = ctx;
    const playback = renderer.getPlaybackQuality?.() ?? null;
    const decodeStats = ctx.decodeWindow.percentiles();
    const drawStats = ctx.drawWindow.percentiles();
    const presentStats = ctx.presentE2eWindow.percentiles();
    const audio = readWebCodecsAudioMetrics(
        ctx.audio.pipeline,
        ctx.audio.initError
    );
    const framesDropped =
        state.framesDropped +
        ctx.reassembler.droppedIncomplete() +
        (renderer.droppedCount?.() ?? 0);

    return Object.freeze({
        arrivalE2eP50Ms: ctx.arrivalE2eWindow.percentiles().p50,
        audioArrivalE2eP50Ms: audio.audioArrivalE2eP50Ms,
        audioChannels: audio.audioChannels,
        audioCodec: audio.audioCodec,
        audioDecodeP50Ms: audio.audioDecodeP50Ms,
        audioError: audio.audioError,
        audioFramesDecoded: audio.audioFramesDecoded,
        audioFramesDropped: audio.audioFramesDropped,
        audioOutputLatencyMs: audio.audioOutputLatencyMs,
        audioRender: audio.audioRender,
        channelsRefused: state.channelsRefused,
        codec: lookupDhwcCodec(state.decoderConfiguredCodec)?.name ?? null,
        decodeP50Ms: decodeStats.p50,
        decodeP95Ms: decodeStats.p95,
        drawP50Ms: drawStats.p50,
        drawP95Ms: drawStats.p95,
        fps: ctx.decodeFpsWindow.fps(ctx.scope.performance.now()),
        frameHeight: state.frameHeight,
        framesDecoded: state.framesDecoded,
        framesDropped,
        frameWidth: state.frameWidth,
        keyframeRequests: ctx.keyframeGate.count(),
        present: request.present,
        presentE2eP50Ms: presentStats.p50,
        presentE2eP95Ms: presentStats.p95,
        qMax: state.qMax,
        rafFps: ctx.rafTracker.fps(),
        render: renderer.kind,
        rttMs: ctx.clockSync.summary().rttMinMs,
        unorderedVideo: request.unorderedVideo,
        videoPlaybackDropped: playback?.droppedVideoFrames ?? null,
        videoPlaybackTotal: playback?.totalVideoFrames ?? null,
        webgpuAdapter: renderer.webgpuAdapter
    });
}

/**
 * Read a frozen metrics snapshot: a closed snapshot once stopped, otherwise
 * full telemetry.
 * @param ctx - Session context.
 * @param pc - Session RTCPeerConnection.
 * @returns Frozen StreamMetricsSnapshot.
 */
export function readDcMetricsSnapshot(
    ctx: DcContext,
    pc: StreamPeerConnectionLike
): StreamMetricsSnapshot {
    if (ctx.state.stopped) {
        return Object.freeze({
            metrics: null,
            mode: 'webcodecs-dc',
            sessionId: ctx.request.sessionId,
            state: 'closed'
        });
    }

    const metrics = buildDcMetrics(ctx);

    return Object.freeze({
        metrics,
        mode: 'webcodecs-dc',
        sessionId: ctx.request.sessionId,
        state: mapPeerState(pc)
    });
}
