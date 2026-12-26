import type { ClockSyncTracker } from '../domain/dhpp';
import type {
    DhwcFrameReassembler,
    KeyframeRequestGate
} from '../domain/dhwcReassembly';
import type { MonotonicTimestampAnchor } from '../domain/monotonicTimestamp';
import type { KeyframeReason } from '../domain/protocol';
import type { FpsWindow, SampleWindow } from '../domain/rollingStats';
import type { WebCodecsAudioPipeline } from './audioRenderers';
import type { RafTracker } from './peerControl';
import type { SessionHealth } from './sessionHealth';
import type {
    StreamDataChannelLike,
    StreamEncodedVideoChunkCtor,
    StreamFrameRenderer,
    StreamScope,
    StreamStartRequest,
    StreamVideoDecoderConfigLike,
    StreamVideoDecoderLike,
    StreamVideoDecoderStatic,
    StreamVideoFrameLike
} from './types';

/**
 * How long a video frame that is not complete is wanted. The lossy channel
 * resends what is lost for as long, and the reassembler waits for as long.
 */
export const FRAME_WANTED_MS = 80;

export interface InFlightDecodeMeta {
    readonly arrivalMs: number;
    readonly decodeStartMs: number;
    readonly hostDrawMs: number;
}

export interface DcVideoChunk {
    readonly arrivalMs: number;
    readonly frameId: number;
    readonly hostDrawMs: number;
    readonly isKey: boolean;
    readonly payload: Uint8Array;
}

export interface DelayedVideoFrame {
    readonly frame: StreamVideoFrameLike;
    readonly meta: InFlightDecodeMeta | undefined;
    readonly targetPresentMs: number;
}

export interface PendingRafFrame {
    readonly frame: StreamVideoFrameLike;
    readonly meta: InFlightDecodeMeta | undefined;
}

export interface DcAudio {
    readonly initError: string | null;
    readonly pipeline: WebCodecsAudioPipeline | null;
}

/** Mutable per-session state shared by the WebCodecs DC modules. */
export interface DcState {
    /** Whether a delta would be decoded against a frame that is missing. */
    chainBroken: boolean;
    channelsRefused: number;
    clockPingFailures: number;
    /** Configurations that failed since one worked or a picture came. */
    configFailures: number;
    configGeneration: number;
    /** The codec a configuration is under way for. */
    configuringCodec: number | null;
    decoder: StreamVideoDecoderLike;
    /** What the decoder was configured with last. */
    decoderConfig: StreamVideoDecoderConfigLike | undefined;
    decoderConfiguredCodec: number;
    decoderDescription: Uint8Array | null;
    /** Since when the decoder has worked without an error, after one. */
    decoderHealthySinceMs: number | null;
    /** Whether what waits for the decoder goes when the next keyframe comes. */
    decoderLags: boolean;
    decoderRecoveries: number;
    frameHeight: number | null;
    framesDecoded: number;
    framesDropped: number;
    frameWidth: number | null;
    /** The frame the next delta follows, while the chain holds. */
    lastFrameId: number;
    /** The latest frame lost since the last keyframe. */
    lostFrameId: number | null;
    /** The frame that was the last one at the last liveness check. */
    observedFrameId: number;
    owedFrameId: number | null;
    /** Why a keyframe is owed, or null when none is. */
    owedReason: KeyframeReason | null;
    pendingRafEntry: PendingRafFrame | null;
    pingSeq: number;
    qMax: number;
    rendered: boolean;
    stopped: boolean;
    videoSyncDelayMs: number;
    /** Since when more frames wait than a decoder that keeps up leaves. */
    waitingSinceMs: number | null;
}

export interface DcDeps {
    readonly audio: DcAudio;
    readonly clockSync: ClockSyncTracker;
    readonly EncodedVideoChunkCtor: StreamEncodedVideoChunkCtor;
    readonly health: SessionHealth;
    readonly renderer: StreamFrameRenderer;
    readonly request: StreamStartRequest;
    readonly scope: StreamScope;
    readonly VideoDecoderCtor: StreamVideoDecoderStatic;
}

export interface DcDecoderEvents {
    readonly onError: (instance: StreamVideoDecoderLike) => void;
    readonly onOutput: (
        instance: StreamVideoDecoderLike,
        frame: StreamVideoFrameLike
    ) => void;
}

export interface DcContext extends DcDeps {
    readonly arrivalE2eWindow: SampleWindow;
    readonly channels: Set<StreamDataChannelLike>;
    readonly decodeFpsWindow: FpsWindow;
    readonly decoderEvents: DcDecoderEvents;
    readonly decodeWindow: SampleWindow;
    readonly delayedFrames: DelayedVideoFrame[];
    readonly drawWindow: SampleWindow;
    readonly inFlightDecode: Map<number, InFlightDecodeMeta>;
    readonly intervals: number[];
    readonly keyframeGate: KeyframeRequestGate;
    readonly pendingDuringConfig: DcVideoChunk[];
    readonly presentE2eWindow: SampleWindow;
    readonly rafTracker: RafTracker;
    readonly reassembler: DhwcFrameReassembler;
    readonly state: DcState;
    readonly videoTimestampAnchor: MonotonicTimestampAnchor;
}

/**
 * Create the initial mutable state record for a WebCodecs DC session.
 * @param videoSyncDelayMs - Initial A/V sync delay applied to decoded video.
 * @param decoder - First VideoDecoder instance.
 * @returns Fresh DcState.
 */
export function createDcState(
    videoSyncDelayMs: number,
    decoder: StreamVideoDecoderLike
): DcState {
    return {
        chainBroken: true,
        channelsRefused: 0,
        clockPingFailures: 0,
        configFailures: 0,
        configGeneration: 0,
        configuringCodec: null,
        decoder,
        decoderConfig: undefined,
        decoderConfiguredCodec: 0,
        decoderDescription: null,
        decoderHealthySinceMs: null,
        decoderLags: false,
        decoderRecoveries: 0,
        frameHeight: null,
        framesDecoded: 0,
        framesDropped: 0,
        frameWidth: null,
        lastFrameId: 0,
        lostFrameId: null,
        observedFrameId: 0,
        owedFrameId: null,
        owedReason: null,
        pendingRafEntry: null,
        pingSeq: 0,
        qMax: 0,
        rendered: false,
        stopped: false,
        videoSyncDelayMs,
        waitingSinceMs: null
    };
}

/**
 * Close a VideoDecoder unless it is already closed, ignoring close races.
 * @param target - Decoder to close.
 */
export function closeDecoderSafely(target: StreamVideoDecoderLike): void {
    try {
        if (target.state !== 'closed') {
            target.close();
        }
    } catch {
        // Ignore close races during recovery or shutdown.
    }
}
