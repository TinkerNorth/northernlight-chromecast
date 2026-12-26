import type { VideoFrameMetadataLike } from './types';
import { notifyRendering, type WebRtcSessionCore } from './webrtcSessionCore';

/**
 * Record presentation cadence, receive-to-display latency and meta-matched
 * glass-to-glass E2E latency for one presented video frame.
 * @param core - WebRTC session core.
 * @param now - rVFC callback timestamp.
 * @param metadata - rVFC frame metadata.
 */
function recordVideoFrame(
    core: WebRtcSessionCore,
    now: number,
    metadata: VideoFrameMetadataLike
): void {
    const presTime = metadata.presentationTime ?? now;

    core.rvfcFpsWindow.push(presTime);

    const expDisp = metadata.expectedDisplayTime;
    const recvTime = metadata.receiveTime;

    if (expDisp !== undefined && recvTime !== undefined && recvTime > 0) {
        core.rxInternalWindow.push(expDisp - recvTime);
    }

    const matchedDrawMs = core.metaTable.matchDrawMs(
        metadata.rtpTimestamp ?? null
    );

    if (matchedDrawMs === null) {
        return;
    }

    const clientDrawMs = core.clockSync.hostToClientMs(matchedDrawMs);

    if (clientDrawMs !== null) {
        core.e2eWindow.push((expDisp ?? presTime) - clientDrawMs);
        core.presE2eWindow.push(presTime - clientDrawMs);
    }
}

/**
 * Start the requestVideoFrameCallback loop when the video element supports it,
 * reusing a single session-scoped callback closure across every video frame.
 * @param core - WebRTC session core.
 */
export function startVideoFrameLoop(core: WebRtcSessionCore): void {
    if (!core.video.hasRvfc()) {
        return;
    }

    const onFrame = (now: number, metadata: VideoFrameMetadataLike): void => {
        if (core.state.stopped) {
            return;
        }

        notifyRendering(core);
        recordVideoFrame(core, now, metadata);
        core.state.rvfcHandle = core.video.requestVideoFrameCallback(onFrame);
    };

    core.state.rvfcHandle = core.video.requestVideoFrameCallback(onFrame);
}
