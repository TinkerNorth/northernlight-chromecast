import { createClockSync, type ClockSyncTracker } from '../domain/dhpp';
import {
    isWebCodecsRenderRequest,
    type WebCodecsRenderRequest
} from '../domain/protocol';
import { describeError, isNotSupportedError } from '../domain/report';
import { createWebCodecsAudioPipeline } from './audioRenderers';
import {
    isEncodedVideoChunkCtor,
    isPeerConnectionCtor,
    isVideoDecoderStatic,
    unsupportedError
} from './guards';
import {
    closeDataChannels,
    closePeerConnection,
    createPeerIceControl,
    type PeerIceControl
} from './peerControl';
import { createWebCodecsRenderer } from './renderers';
import { createSessionHealth } from './sessionHealth';
import {
    closeDecoderSafely,
    type DcAudio,
    type DcContext,
    type DcDeps
} from './webcodecsDcContext';
import {
    openDcChannels,
    startLinkCheck,
    sweepVideo
} from './webcodecsDcChannels';
import { createDcContext } from './webcodecsDcDecoder';
import { readDcMetricsSnapshot } from './webcodecsDcMetrics';
import {
    applySyncDelay,
    closePendingRaf,
    presentOnAnimationFrame
} from './webcodecsDcPresent';
import type {
    ActiveStreamSession,
    StreamEncodedVideoChunkCtor,
    StreamIceInput,
    StreamMetricsSnapshot,
    StreamPeerConnectionCtor,
    StreamPeerConnectionLike,
    StreamScope,
    StreamStagePort,
    StreamStartRequest,
    StreamVideoDecoderStatic
} from './types';
import type { StartedStreamSession } from './webrtcMediaSession';

const CLOCK_SYNC_WINDOW = 16;
const REASSEMBLER_SWEEP_INTERVAL_MS = 40;

interface DcCtors {
    readonly EncodedVideoChunkCtor: StreamEncodedVideoChunkCtor;
    readonly PeerConnectionCtor: StreamPeerConnectionCtor;
    readonly renderRequest: WebCodecsRenderRequest;
    readonly VideoDecoderCtor: StreamVideoDecoderStatic;
}

/**
 * Validate WebRTC, WebCodecs and renderer support for a DC session.
 * @param scope - Injected browser scope.
 * @param request - Normalized stream start parameters.
 * @returns Narrowed constructors and render request.
 */
function requireDcCtors(
    scope: StreamScope,
    request: StreamStartRequest
): DcCtors {
    if (!isPeerConnectionCtor(scope.RTCPeerConnection)) {
        throw unsupportedError('WebRTC is not supported on this device');
    }

    if (
        !isVideoDecoderStatic(scope.VideoDecoder) ||
        !isEncodedVideoChunkCtor(scope.EncodedVideoChunk)
    ) {
        throw unsupportedError('VideoDecoder is not supported on this device');
    }

    if (!isWebCodecsRenderRequest(request.render)) {
        throw unsupportedError(
            `Unsupported WebCodecs renderer: ${request.render}`
        );
    }

    return {
        EncodedVideoChunkCtor: scope.EncodedVideoChunk,
        PeerConnectionCtor: scope.RTCPeerConnection,
        renderRequest: request.render,
        VideoDecoderCtor: scope.VideoDecoder
    };
}

/**
 * Start the optional WebCodecs audio pipeline; an initialization failure keeps
 * video alive and is reported through audio metrics.
 * @param scope - Injected browser scope.
 * @param stage - Stage container port.
 * @param request - Normalized stream start parameters.
 * @param clockSync - Shared DHPP clock sync tracker.
 * @returns Audio pipeline handle and init error.
 */
function startDcAudio(
    scope: StreamScope,
    stage: StreamStagePort,
    request: StreamStartRequest,
    clockSync: ClockSyncTracker
): DcAudio {
    if (!request.audio) {
        return { initError: null, pipeline: null };
    }

    try {
        return {
            initError: null,
            pipeline: createWebCodecsAudioPipeline(
                request.audioRender,
                scope,
                stage,
                clockSync
            )
        };
    } catch (error) {
        return {
            initError: describeError(error),
            pipeline: null
        };
    }
}

/**
 * Run a setup step, releasing already acquired resources when it throws.
 * @param step - Setup step.
 * @param release - Releases everything acquired before the step.
 * @returns The step result.
 */
function runOrRelease<T>(step: () => T, release: () => void): T {
    try {
        return step();
    } catch (error) {
        release();
        throw error;
    }
}

/**
 * Release the audio pipeline and renderer.
 * @param deps - Session dependencies.
 */
function releaseDcDeps(deps: DcDeps): void {
    deps.audio.pipeline?.destroy();
    deps.renderer.destroy();
}

/**
 * Release the decoder, audio pipeline and renderer.
 * @param ctx - Session context.
 */
function releaseDcContext(ctx: DcContext): void {
    closeDecoderSafely(ctx.state.decoder);
    releaseDcDeps(ctx);
}

/**
 * Tear the session down idempotently: timers, rAF, queued frames, channels,
 * the peer connection, decoder, audio pipeline and renderer.
 * @param ctx - Session context.
 * @param pc - Session RTCPeerConnection.
 */
function stopDcSession(ctx: DcContext, pc: StreamPeerConnectionLike): void {
    if (ctx.state.stopped) {
        return;
    }

    ctx.state.stopped = true;
    ctx.rafTracker.stop();

    for (const id of ctx.intervals.splice(0)) {
        ctx.scope.clearInterval(id);
    }

    ctx.delayedFrames.clear();
    closePendingRaf(ctx.state);
    ctx.pendingDuringConfig.length = 0;
    ctx.inFlightDecode.clear();
    closeDataChannels(ctx.channels);
    closePeerConnection(pc);
    releaseDcContext(ctx);
}

/**
 * Wire connection health, DataChannels, the reassembly sweep, the rAF
 * presenter and ICE control.
 * @param ctx - Session context.
 * @param pc - Session RTCPeerConnection.
 * @returns ICE and SDP control for the peer connection.
 */
function wireDcSession(
    ctx: DcContext,
    pc: StreamPeerConnectionLike
): PeerIceControl {
    ctx.health.watchPeer(pc);
    openDcChannels(ctx, pc);
    ctx.intervals.push(
        ctx.scope.setInterval(() => {
            sweepVideo(ctx);
        }, REASSEMBLER_SWEEP_INTERVAL_MS)
    );
    startLinkCheck(ctx);
    ctx.rafTracker.start(() => {
        presentOnAnimationFrame(ctx);
    });

    return createPeerIceControl(
        pc,
        ctx.request.sessionId,
        ctx.request.onIceCandidate,
        () => ctx.state.stopped
    );
}

/**
 * Build the frozen ActiveStreamSession handle.
 * @param ctx - Session context.
 * @param pc - Session RTCPeerConnection.
 * @param peerControl - ICE and SDP control.
 * @param stop - Idempotent teardown.
 * @returns Frozen ActiveStreamSession.
 */
function createDcSessionHandle(
    ctx: DcContext,
    pc: StreamPeerConnectionLike,
    peerControl: PeerIceControl,
    stop: () => void
): ActiveStreamSession {
    return Object.freeze({
        addIceCandidate: async (input: StreamIceInput): Promise<void> => {
            await peerControl.addIceCandidate(input);
        },
        applyAnswer: async (answerSdp: string): Promise<void> => {
            await peerControl.applyAnswer(answerSdp);
        },
        getMetrics: async (): Promise<StreamMetricsSnapshot> =>
            Promise.resolve(readDcMetricsSnapshot(ctx, pc)),
        sessionId: ctx.request.sessionId,
        setSyncDelay: (nextDelayMs: number): void => {
            applySyncDelay(ctx, nextDelayMs);
        },
        stop
    });
}

/**
 * Start a WebCodecs-over-RTCDataChannel streaming session using the 24-byte
 * DHWC video framing and 32-byte DHPP clock protocol.
 * @param scope - Injected browser scope.
 * @param stage - Stage container port.
 * @param request - Normalized stream start parameters.
 * @returns Initial SDP offer and active session handle.
 */
export async function startWebCodecsDcSession(
    scope: StreamScope,
    stage: StreamStagePort,
    request: StreamStartRequest
): Promise<StartedStreamSession> {
    const ctors = requireDcCtors(scope, request);
    let stopped = false;
    const health = createSessionHealth(request.onHealth, () => stopped);
    const renderer = await createWebCodecsRenderer(
        ctors.renderRequest,
        scope,
        stage,
        (error): void => {
            health.reportFailed(
                isNotSupportedError(error) ? 'unsupported' : 'start-failed'
            );
        }
    );
    const clockSync = createClockSync(CLOCK_SYNC_WINDOW);
    const deps: DcDeps = {
        audio: startDcAudio(scope, stage, request, clockSync),
        clockSync,
        EncodedVideoChunkCtor: ctors.EncodedVideoChunkCtor,
        health,
        renderer,
        request,
        scope,
        VideoDecoderCtor: ctors.VideoDecoderCtor
    };
    const ctx = runOrRelease(
        () => createDcContext(deps),
        () => {
            releaseDcDeps(deps);
        }
    );
    const pc = runOrRelease(
        () => new ctors.PeerConnectionCtor({ iceServers: [] }),
        () => {
            releaseDcContext(ctx);
        }
    );
    const stop = (): void => {
        stopped = true;
        stopDcSession(ctx, pc);
    };
    const peerControl = runOrRelease(() => wireDcSession(ctx, pc), stop);
    let sdp: string;

    try {
        sdp = await peerControl.createAndSetOffer();
    } catch (error) {
        stop();
        throw error;
    }

    return Object.freeze({
        offer: Object.freeze({ sdp, sessionId: request.sessionId }),
        session: createDcSessionHandle(ctx, pc, peerControl, stop)
    });
}
