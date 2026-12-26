import type { CapabilityReport } from './report';

export const DISH_NAMESPACE = 'urn:x-cast:com.tinkernorth.dish';

/**
 * Version of this JSON protocol, sent in every STATUS. CONTRIBUTING.md says
 * when it rises.
 */
export const PROTOCOL_VERSION = 1;

const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/u;
const MAX_CANDIDATE_CHARS = 2048;
const MAX_HINT_MS = 4000;
const MAX_SDP_CHARS = 65_536;
const MAX_SDP_MID_CHARS = 256;
const MAX_SDP_MLINE_INDEX = 65_535;
const MAX_VIDEO_SYNC_DELAY_MS = 500;
const SESSION_ID_ERROR = 'sessionId must be 1-64 letters, digits or _.:-';

export type CommandType =
    | 'PING'
    | 'PROBE'
    | 'STOP'
    | 'STREAM_ANSWER'
    | 'STREAM_ICE'
    | 'STREAM_OVERLAY'
    | 'STREAM_START'
    | 'STREAM_STATS'
    | 'STREAM_STOP'
    | 'STREAM_SYNC_DELAY';

export type CaptureStrategy = 'mirror' | 'virtual';

export type StopReason = 'appExited' | 'closed' | 'failed' | 'stopped';

export type StreamMode = 'webcodecs-dc' | 'webrtc-media';

export type WebCodecsRenderMode = '2d' | 'mstg' | 'webgl2' | 'webgpu';

export type WebCodecsRenderRequest = 'auto' | WebCodecsRenderMode;

export type WebCodecsAudioRenderMode = 'auto' | 'mstg' | 'webaudio';

export type ResolvedAudioRenderMode = 'mstg' | 'webaudio';

export type StreamRenderMode = 'video' | WebCodecsRenderRequest;

export type StreamOverlayMode = 'intro' | 'off' | 'pinned';

export type KeyframeReason =
    | 'decoder-backlog'
    | 'decoder-error'
    | 'incomplete-frame'
    | 'missing-keyframe'
    | 'reassembly-timeout';

export type StreamPresentMode = 'immediate' | 'raf';

export type StreamState =
    'closed' | 'connected' | 'connecting' | 'failed' | 'idle' | 'starting';

export type StreamStage = 'live' | 'stalled' | 'starting';

export type StreamFailureReason =
    | 'connection-failed'
    | 'decoder-failed'
    | 'sender-failed'
    | 'stall-timeout'
    | 'start-failed'
    | 'start-timeout'
    | 'unsupported';

export type StreamHealth =
    | 'connection-failed'
    | 'decoder-failed'
    | 'live'
    | 'stalled'
    | 'start-failed'
    | 'unsupported';

export type ErrorCode =
    | 'engine-error'
    | 'inactive-session'
    | 'invalid-command'
    | 'not-owner'
    | 'probe-busy'
    | 'probe-failed'
    | 'start-failed'
    | 'unsupported';

/** The screen in physical pixels. */
export interface DisplaySize {
    readonly height: number;
    readonly width: number;
}

export interface StreamStatus {
    readonly captureStrategy: CaptureStrategy | null;
    readonly mode: StreamMode;
    readonly overlayMode: StreamOverlayMode;
    readonly sessionId: string;
    readonly stage: StreamStage;
}

export interface StreamFailure {
    readonly message: string | null;
    readonly reason: StreamFailureReason;
    readonly sessionId: string;
}

export interface SimpleCommand {
    readonly requestId: string | null;
    readonly type: 'PING' | 'PROBE' | 'STREAM_STATS' | 'STREAM_STOP';
}

export interface StopCommand {
    /** Why the sender ends it; null for no reason or one not known here. */
    readonly reason: StopReason | null;
    readonly requestId: string | null;
    readonly type: 'STOP';
}

export interface StreamOverlayCommand {
    readonly overlay: StreamOverlayMode;
    readonly requestId: string | null;
    readonly type: 'STREAM_OVERLAY';
}

export interface StreamStartCommand {
    readonly audio: boolean;
    readonly audioRender: WebCodecsAudioRenderMode;
    readonly captureStrategy: CaptureStrategy | null;
    readonly dcAudio: boolean;
    readonly frameKeepalive: boolean;
    readonly hintMs: number | null;
    readonly mode: StreamMode;
    readonly overlay: StreamOverlayMode;
    readonly present: StreamPresentMode;
    readonly render: StreamRenderMode;
    readonly requestId: string | null;
    readonly type: 'STREAM_START';
    readonly unorderedVideo: boolean;
    readonly videoSyncDelayMs: number;
}

export interface StreamSyncDelayCommand {
    readonly requestId: string | null;
    readonly type: 'STREAM_SYNC_DELAY';
    readonly videoSyncDelayMs: number;
}

export interface StreamAnswerCommand {
    readonly requestId: string | null;
    readonly sdp: string;
    readonly sessionId: string;
    readonly type: 'STREAM_ANSWER';
}

export interface StreamIceCommand {
    readonly candidate: string | null;
    readonly requestId: string | null;
    readonly sdpMid: string | null;
    readonly sdpMLineIndex: number | null;
    readonly sessionId: string;
    readonly type: 'STREAM_ICE';
}

export type IncomingCommand =
    | SimpleCommand
    | StopCommand
    | StreamAnswerCommand
    | StreamIceCommand
    | StreamOverlayCommand
    | StreamStartCommand
    | StreamSyncDelayCommand;

export type ParsedCommand =
    | { readonly command: IncomingCommand; readonly ok: true }
    | {
          readonly error: string;
          readonly ok: false;
          readonly requestId: string | null;
      };

export type ReceiverPhase = 'probing' | 'ready' | 'starting' | 'streaming';

export interface WebGpuAdapterInfo {
    readonly architecture: string;
    readonly available: boolean;
    readonly description: string;
    readonly device: string;
    readonly isFallbackAdapter: boolean;
    readonly reason: string | null;
    readonly vendor: string;
}

export interface WebRtcMediaMetrics {
    readonly audioArrivalE2eP50Ms: number | null;
    readonly audioChannels: number | null;
    readonly audioCodec: string | null;
    readonly audioConcealedSamples: number | null;
    readonly audioDecodeP50Ms: number | null;
    readonly audioError: string | null;
    readonly audioFramesDecoded: number;
    readonly audioFramesDropped: number;
    readonly audioJbDelayMs: number | null;
    readonly audioJbMinDelayMs: number | null;
    readonly audioOutputLatencyMs: number | null;
    readonly audioPacketsLost: number | null;
    readonly audioPacketsReceived: number | null;
    readonly audioPlayoutDelayMs: number | null;
    readonly audioRender: ResolvedAudioRenderMode | null;
    readonly channelsRefused: number;
    readonly codec: string | null;
    readonly decodeMs: number | null;
    readonly e2eMinMs: number | null;
    readonly e2eP50Ms: number | null;
    readonly e2eP95Ms: number | null;
    readonly fps: number | null;
    readonly frameHeight: number | null;
    readonly framesDecoded: number | null;
    readonly framesDropped: number | null;
    readonly framesReceived: number | null;
    readonly frameWidth: number | null;
    readonly jbDelayMs: number | null;
    readonly playbackDropped: number | null;
    readonly playbackTotal: number | null;
    readonly presE2eP50Ms: number | null;
    readonly processingDelayMs: number | null;
    readonly rafFps: number | null;
    readonly rttMs: number | null;
    readonly rvfcFps: number | null;
    readonly rxInternalMs: number | null;
}

export interface WebCodecsDcMetrics {
    readonly arrivalE2eP50Ms: number | null;
    readonly audioArrivalE2eP50Ms: number | null;
    readonly audioChannels: number | null;
    readonly audioCodec: string | null;
    readonly audioDecodeP50Ms: number | null;
    readonly audioError: string | null;
    readonly audioFramesDecoded: number;
    readonly audioFramesDropped: number;
    readonly audioOutputLatencyMs: number | null;
    readonly audioRender: ResolvedAudioRenderMode | null;
    readonly channelsRefused: number;
    readonly codec: string | null;
    readonly decodeP50Ms: number | null;
    readonly decodeP95Ms: number | null;
    readonly drawP50Ms: number | null;
    readonly drawP95Ms: number | null;
    readonly fps: number | null;
    readonly frameHeight: number | null;
    readonly framesDecoded: number;
    readonly framesDropped: number;
    readonly frameWidth: number | null;
    readonly keyframeRequests: number;
    readonly present: StreamPresentMode;
    readonly presentE2eP50Ms: number | null;
    readonly presentE2eP95Ms: number | null;
    readonly qMax: number;
    readonly rafFps: number | null;
    readonly render: WebCodecsRenderMode;
    readonly rttMs: number | null;
    readonly unorderedVideo: boolean;
    readonly videoPlaybackDropped: number | null;
    readonly videoPlaybackTotal: number | null;
    readonly webgpuAdapter: WebGpuAdapterInfo | null;
}

export interface StreamKeyframeOutgoing {
    readonly frameId: number | null;
    readonly reason: KeyframeReason;
    readonly sessionId: string;
    readonly type: 'STREAM_KEYFRAME';
}

export type StreamIceOutgoing =
    | {
          readonly candidate: string;
          readonly sdpMid: string | null;
          readonly sdpMLineIndex: number | null;
          readonly sessionId: string;
          readonly type: 'STREAM_ICE';
      }
    | {
          readonly candidate: null;
          readonly sessionId: string;
          readonly type: 'STREAM_ICE';
      };

export type OutgoingMessage =
    | {
          readonly code: ErrorCode;
          readonly message: string;
          readonly requestId: string | null;
          readonly type: 'ERROR';
      }
    | {
          readonly display: DisplaySize | null;
          readonly phase: ReceiverPhase;
          readonly protocol: number;
          readonly requestId: string | null;
          readonly stream: StreamStatus | null;
          readonly streamFailure: StreamFailure | null;
          readonly type: 'STATUS';
          readonly version: string;
      }
    | {
          readonly report: CapabilityReport;
          readonly requestId: string | null;
          readonly type: 'CAPABILITIES';
      }
    | {
          readonly requestId: string | null;
          readonly sdp: string;
          readonly sessionId: string;
          readonly type: 'STREAM_OFFER';
      }
    | StreamIceOutgoing
    | StreamKeyframeOutgoing
    | {
          readonly requestId: string | null;
          readonly sessionId: string;
          readonly type: 'STREAM_ACK';
      }
    | {
          readonly metrics: WebCodecsDcMetrics | WebRtcMediaMetrics | null;
          readonly mode: StreamMode | null;
          readonly requestId: string | null;
          readonly sessionId: string | null;
          readonly state: StreamState;
          readonly type: 'STREAM_METRICS';
      };

/**
 * Narrow an unknown value to a plain object record.
 * @param value - Candidate value.
 * @returns True when value is a non-null, non-array object.
 */
function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read an own property from a record without walking its prototype chain.
 * @param record - Plain object record.
 * @param key - Property name to inspect.
 * @returns The own property value, or undefined when absent.
 */
function readOwn(
    record: Readonly<Record<string, unknown>>,
    key: string
): unknown {
    return Object.prototype.hasOwnProperty.call(record, key)
        ? record[key]
        : undefined;
}

/**
 * Build a frozen refusal result for parseCommand.
 * @param error - Human-readable validation reason.
 * @param requestId - Parsed requestId when available.
 * @returns Frozen failed ParsedCommand.
 */
function refuse(error: string, requestId: string | null): ParsedCommand {
    return Object.freeze({ error, ok: false, requestId });
}

/**
 * Read the optional request id a sender attached to a command. Both undefined
 * and null are accepted as absent so senders that serialize nullable fields
 * match the receiver's outgoing messages.
 * @param value - The command's requestId field.
 * @returns The id, null when absent, or undefined when it is malformed.
 */
function readRequestId(value: unknown): string | null | undefined {
    if (value === undefined || value === null) {
        return null;
    }

    return typeof value === 'string' && ID_PATTERN.test(value)
        ? value
        : undefined;
}

/**
 * Validate a required session id string.
 * @param value - Candidate sessionId field.
 * @returns Valid sessionId, or null when malformed.
 */
function readSessionId(value: unknown): string | null {
    return typeof value === 'string' && ID_PATTERN.test(value) ? value : null;
}

/**
 * Tell whether a value is a supported stream mode.
 * @param value - Candidate mode field.
 * @returns True for webrtc-media or webcodecs-dc.
 */
function isStreamMode(value: unknown): value is StreamMode {
    return value === 'webrtc-media' || value === 'webcodecs-dc';
}

/**
 * Tell whether a value is a supported WebCodecs render mode.
 * @param value - Candidate render field.
 * @returns True for 2d, webgl2, webgpu or mstg.
 */
export function isWebCodecsRenderMode(
    value: unknown
): value is WebCodecsRenderMode {
    return (
        value === '2d' ||
        value === 'webgl2' ||
        value === 'webgpu' ||
        value === 'mstg'
    );
}

/**
 * Tell whether a value is a supported WebCodecs render request.
 * @param value - Candidate render request.
 * @returns True for auto, 2d, webgl2, webgpu or mstg.
 */
export function isWebCodecsRenderRequest(
    value: unknown
): value is WebCodecsRenderRequest {
    return value === 'auto' || isWebCodecsRenderMode(value);
}

/**
 * Tell whether a value is a supported WebCodecs audio render mode.
 * @param value - Candidate audioRender field.
 * @returns True for auto, mstg or webaudio.
 */
export function isWebCodecsAudioRenderMode(
    value: unknown
): value is WebCodecsAudioRenderMode {
    return value === 'auto' || value === 'mstg' || value === 'webaudio';
}

/**
 * Tell whether a value is a supported stream overlay mode.
 * @param value - Candidate overlay field.
 * @returns True for off, intro or pinned.
 */
export function isStreamOverlayMode(
    value: unknown
): value is StreamOverlayMode {
    return value === 'off' || value === 'intro' || value === 'pinned';
}

/**
 * Tell whether a value is a supported capture strategy.
 * @param value - Candidate captureStrategy field.
 * @returns True for virtual or mirror.
 */
export function isCaptureStrategy(value: unknown): value is CaptureStrategy {
    return value === 'mirror' || value === 'virtual';
}

/**
 * Read a known STOP reason, collapsing any other value to null.
 * @param value - Candidate reason field.
 * @returns Recognized StopReason or null.
 */
function readStopReason(value: unknown): StopReason | null {
    return value === 'appExited' ||
        value === 'closed' ||
        value === 'failed' ||
        value === 'stopped'
        ? value
        : null;
}

/**
 * Tell whether a value is a supported stream presentation mode.
 * @param value - Candidate present field.
 * @returns True for immediate or raf.
 */
function isStreamPresentMode(value: unknown): value is StreamPresentMode {
    return value === 'immediate' || value === 'raf';
}

/**
 * Tell whether a value is a valid video sync delay integer in [0, 500].
 * @param value - Candidate videoSyncDelayMs field.
 * @returns True for finite integers between 0 and 500 inclusive.
 */
function isValidVideoSyncDelayMs(value: unknown): value is number {
    return (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= 0 &&
        value <= MAX_VIDEO_SYNC_DELAY_MS
    );
}

/**
 * Tell whether a value is a boolean.
 * @param value - Candidate field value.
 * @returns True for true or false.
 */
function isBoolean(value: unknown): value is boolean {
    return typeof value === 'boolean';
}

/**
 * Tell whether a value is a valid latency hint in [0, 4000] milliseconds.
 * @param value - Candidate hintMs field.
 * @returns True for finite numbers between 0 and 4000 inclusive.
 */
function isValidHintMs(value: unknown): value is number {
    return (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= 0 &&
        value <= MAX_HINT_MS
    );
}

/**
 * Tell whether a value is a valid ICE sdpMid string.
 * @param value - Candidate sdpMid field.
 * @returns True for strings of at most 256 characters.
 */
function isValidSdpMid(value: unknown): value is string {
    return typeof value === 'string' && value.length <= MAX_SDP_MID_CHARS;
}

/**
 * Tell whether a value is a valid ICE sdpMLineIndex integer in [0, 65535].
 * @param value - Candidate sdpMLineIndex field.
 * @returns True for integers between 0 and 65535 inclusive.
 */
function isValidSdpMLineIndex(value: unknown): value is number {
    return (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= 0 &&
        value <= MAX_SDP_MLINE_INDEX
    );
}

/**
 * Validation rule for an optional command field: absent (undefined or null)
 * takes the fallback, a valid value passes through, anything else is refused
 * with the rule's error.
 */
interface OptionalField<T> {
    readonly error: string;
    readonly fallback: T;
    readonly isValid: (value: unknown) => value is T;
    readonly key: string;
}

/**
 * Build a frozen acceptance result for parseCommand.
 * @param command - Validated command record.
 * @returns Frozen accepted ParsedCommand.
 */
function accept(command: IncomingCommand): ParsedCommand {
    return Object.freeze({ command: Object.freeze(command), ok: true });
}

/**
 * Build an optional field validation descriptor.
 * @param key - Command property name.
 * @param fallback - Default value when absent or null.
 * @param isValid - Predicate narrowing non-null values.
 * @param error - Validation error returned when malformed.
 * @returns OptionalField descriptor.
 */
function optionalField<T>(
    key: string,
    fallback: T,
    isValid: (value: unknown) => value is T,
    error: string
): OptionalField<T> {
    return { error, fallback, isValid, key };
}

/**
 * Build an optional boolean field descriptor defaulting to false.
 * @param key - Command property name.
 * @returns OptionalField descriptor for a boolean option.
 */
function boolField(key: string): OptionalField<boolean> {
    return optionalField(key, false, isBoolean, `${key} must be a boolean`);
}

const PRESENT_FIELD = optionalField<StreamPresentMode>(
    'present',
    'immediate',
    isStreamPresentMode,
    'present must be immediate or raf'
);
const AUDIO_FIELD = boolField('audio');
const AUDIO_RENDER_FIELD = optionalField<WebCodecsAudioRenderMode>(
    'audioRender',
    'auto',
    isWebCodecsAudioRenderMode,
    'audioRender must be auto, mstg or webaudio'
);
const OVERLAY_FIELD = optionalField<StreamOverlayMode>(
    'overlay',
    'off',
    isStreamOverlayMode,
    'overlay must be off, intro or pinned'
);
const CAPTURE_STRATEGY_FIELD = optionalField<CaptureStrategy | null>(
    'captureStrategy',
    null,
    isCaptureStrategy,
    'captureStrategy must be virtual or mirror'
);
const UNORDERED_VIDEO_FIELD = boolField('unorderedVideo');
const DC_AUDIO_FIELD = boolField('dcAudio');
const FRAME_KEEPALIVE_FIELD = boolField('frameKeepalive');
const HINT_MS_FIELD = optionalField<number | null>(
    'hintMs',
    null,
    isValidHintMs,
    'hintMs must be a finite number between 0 and 4000'
);
const VIDEO_SYNC_DELAY_FIELD = optionalField<number>(
    'videoSyncDelayMs',
    0,
    isValidVideoSyncDelayMs,
    'videoSyncDelayMs must be an integer between 0 and 500'
);
const SDP_MID_FIELD = optionalField<string | null>(
    'sdpMid',
    null,
    isValidSdpMid,
    'sdpMid must be a string or null'
);
const SDP_MLINE_INDEX_FIELD = optionalField<number | null>(
    'sdpMLineIndex',
    null,
    isValidSdpMLineIndex,
    'sdpMLineIndex must be an integer between 0 and 65535'
);

const RENDER_ERRORS: Readonly<Record<StreamMode, string>> = Object.freeze({
    'webcodecs-dc':
        'render must be auto, 2d, webgl2, webgpu or mstg for webcodecs-dc',
    'webrtc-media': 'render must be auto or video for webrtc-media'
});

/**
 * Read an optional command field through its validation rule.
 * @param data - Plain command record.
 * @param field - Validation rule for the field.
 * @returns The fallback when absent, the value when valid, or undefined when malformed.
 */
function readOptional<T>(
    data: Readonly<Record<string, unknown>>,
    field: OptionalField<T>
): T | undefined {
    const raw = readOwn(data, field.key);

    if (raw === undefined || raw === null) {
        return field.fallback;
    }

    return field.isValid(raw) ? raw : undefined;
}

/**
 * Resolve the requested render mode for a stream mode. WebRTC media always
 * renders through a video element; WebCodecs accepts auto or a concrete mode.
 * @param mode - Validated stream mode.
 * @param raw - The command's render field.
 * @returns Resolved render mode, or null when it is not valid for the mode.
 */
function readRender(mode: StreamMode, raw: unknown): StreamRenderMode | null {
    const absent = raw === undefined || raw === null || raw === 'auto';

    if (mode === 'webrtc-media') {
        return absent || raw === 'video' ? 'video' : null;
    }

    if (absent) {
        return 'auto';
    }

    return isWebCodecsRenderMode(raw) ? raw : null;
}

type StreamStartOptions = Omit<
    StreamStartCommand,
    'mode' | 'render' | 'requestId' | 'type'
>;

/**
 * Read the optional STREAM_START fields in their documented validation order,
 * stopping at the first malformed one.
 * @param data - Plain command record.
 * @returns The resolved options, or the error of the first malformed field.
 */
function readStreamStartOptions(
    data: Readonly<Record<string, unknown>>
): StreamStartOptions | string {
    const present = readOptional(data, PRESENT_FIELD);

    if (present === undefined) {
        return PRESENT_FIELD.error;
    }

    const audio = readOptional(data, AUDIO_FIELD);

    if (audio === undefined) {
        return AUDIO_FIELD.error;
    }

    const audioRender = readOptional(data, AUDIO_RENDER_FIELD);

    if (audioRender === undefined) {
        return AUDIO_RENDER_FIELD.error;
    }

    const overlay = readOptional(data, OVERLAY_FIELD);

    if (overlay === undefined) {
        return OVERLAY_FIELD.error;
    }

    const unorderedVideo = readOptional(data, UNORDERED_VIDEO_FIELD);

    if (unorderedVideo === undefined) {
        return UNORDERED_VIDEO_FIELD.error;
    }

    const dcAudio = readOptional(data, DC_AUDIO_FIELD);

    if (dcAudio === undefined) {
        return DC_AUDIO_FIELD.error;
    }

    const hintMs = readOptional(data, HINT_MS_FIELD);

    if (hintMs === undefined) {
        return HINT_MS_FIELD.error;
    }

    const videoSyncDelayMs = readOptional(data, VIDEO_SYNC_DELAY_FIELD);

    if (videoSyncDelayMs === undefined) {
        return VIDEO_SYNC_DELAY_FIELD.error;
    }

    const frameKeepalive = readOptional(data, FRAME_KEEPALIVE_FIELD);

    if (frameKeepalive === undefined) {
        return FRAME_KEEPALIVE_FIELD.error;
    }

    const captureStrategy = readOptional(data, CAPTURE_STRATEGY_FIELD);

    if (captureStrategy === undefined) {
        return CAPTURE_STRATEGY_FIELD.error;
    }

    return {
        audio,
        audioRender,
        captureStrategy,
        dcAudio,
        frameKeepalive,
        hintMs,
        overlay,
        present,
        unorderedVideo,
        videoSyncDelayMs
    };
}

/**
 * Parse and validate a STREAM_START command payload.
 * @param data - Plain command record.
 * @param requestId - Validated requestId.
 * @returns Frozen ParsedCommand.
 */
function parseStreamStart(
    data: Readonly<Record<string, unknown>>,
    requestId: string | null
): ParsedCommand {
    const mode = readOwn(data, 'mode');

    if (!isStreamMode(mode)) {
        return refuse('mode must be webrtc-media or webcodecs-dc', requestId);
    }

    const render = readRender(mode, readOwn(data, 'render'));

    if (render === null) {
        return refuse(RENDER_ERRORS[mode], requestId);
    }

    const options = readStreamStartOptions(data);

    if (typeof options === 'string') {
        return refuse(options, requestId);
    }

    return accept({
        ...options,
        mode,
        render,
        requestId,
        type: 'STREAM_START'
    });
}

/**
 * Parse and validate a STREAM_OVERLAY command payload, accepting either
 * overlay or overlayMode for live telemetry HUD toggling.
 * @param data - Plain command record.
 * @param requestId - Validated requestId.
 * @returns Frozen ParsedCommand.
 */
function parseStreamOverlay(
    data: Readonly<Record<string, unknown>>,
    requestId: string | null
): ParsedCommand {
    const rawOverlay = readOwn(data, 'overlay');
    const raw =
        rawOverlay === undefined ? readOwn(data, 'overlayMode') : rawOverlay;

    if (!isStreamOverlayMode(raw)) {
        return refuse(OVERLAY_FIELD.error, requestId);
    }

    return accept({
        overlay: raw,
        requestId,
        type: 'STREAM_OVERLAY'
    });
}

/**
 * Parse and validate a STREAM_SYNC_DELAY command payload.
 * @param data - Plain command record.
 * @param requestId - Validated requestId.
 * @returns Frozen ParsedCommand.
 */
function parseStreamSyncDelay(
    data: Readonly<Record<string, unknown>>,
    requestId: string | null
): ParsedCommand {
    const videoSyncDelayRaw = readOwn(data, 'videoSyncDelayMs');

    if (!isValidVideoSyncDelayMs(videoSyncDelayRaw)) {
        return refuse(VIDEO_SYNC_DELAY_FIELD.error, requestId);
    }

    return accept({
        requestId,
        type: 'STREAM_SYNC_DELAY',
        videoSyncDelayMs: videoSyncDelayRaw
    });
}

/**
 * Parse and validate a STREAM_ANSWER command payload.
 * @param data - Plain command record.
 * @param requestId - Validated requestId.
 * @returns Frozen ParsedCommand.
 */
function parseStreamAnswer(
    data: Readonly<Record<string, unknown>>,
    requestId: string | null
): ParsedCommand {
    const sessionId = readSessionId(readOwn(data, 'sessionId'));

    if (sessionId === null) {
        return refuse(SESSION_ID_ERROR, requestId);
    }

    const sdp = readOwn(data, 'sdp');

    if (
        typeof sdp !== 'string' ||
        sdp.length === 0 ||
        sdp.length > MAX_SDP_CHARS
    ) {
        return refuse('sdp must be a non-empty string', requestId);
    }

    return accept({
        requestId,
        sdp,
        sessionId,
        type: 'STREAM_ANSWER'
    });
}

/**
 * Read a required ICE candidate field. Null and the empty string both signal
 * end-of-candidates; an absent field is malformed.
 * @param raw - The command's candidate field.
 * @returns The candidate, null for end-of-candidates, or undefined when malformed.
 */
function readCandidate(raw: unknown): string | null | undefined {
    if (raw === null || raw === '') {
        return null;
    }

    return typeof raw === 'string' && raw.length <= MAX_CANDIDATE_CHARS
        ? raw
        : undefined;
}

/**
 * Parse and validate a STREAM_ICE command payload.
 * @param data - Plain command record.
 * @param requestId - Validated requestId.
 * @returns Frozen ParsedCommand.
 */
function parseStreamIce(
    data: Readonly<Record<string, unknown>>,
    requestId: string | null
): ParsedCommand {
    const sessionId = readSessionId(readOwn(data, 'sessionId'));

    if (sessionId === null) {
        return refuse(SESSION_ID_ERROR, requestId);
    }

    const candidate = readCandidate(readOwn(data, 'candidate'));

    if (candidate === undefined) {
        return refuse('candidate must be a string or null', requestId);
    }

    const sdpMid = readOptional(data, SDP_MID_FIELD);

    if (sdpMid === undefined) {
        return refuse(SDP_MID_FIELD.error, requestId);
    }

    const sdpMLineIndex = readOptional(data, SDP_MLINE_INDEX_FIELD);

    if (sdpMLineIndex === undefined) {
        return refuse(SDP_MLINE_INDEX_FIELD.error, requestId);
    }

    return accept({
        candidate,
        requestId,
        sdpMid,
        sdpMLineIndex,
        sessionId,
        type: 'STREAM_ICE'
    });
}

/**
 * Validate one message a sender put on the Dish Cast namespace.
 * @param data - The message payload as CAF delivered it.
 * @returns A frozen command result, or a frozen refusal with its reason.
 */
export function parseCommand(data: unknown): ParsedCommand {
    if (!isRecord(data)) {
        return refuse('message must be a JSON object', null);
    }

    const requestId = readRequestId(readOwn(data, 'requestId'));

    if (requestId === undefined) {
        return refuse('requestId must be 1-64 letters, digits or _.:-', null);
    }

    const type = readOwn(data, 'type');

    if (
        type === 'PING' ||
        type === 'PROBE' ||
        type === 'STREAM_STATS' ||
        type === 'STREAM_STOP'
    ) {
        return accept({ requestId, type });
    }

    if (type === 'STOP') {
        const reason = readStopReason(readOwn(data, 'reason'));

        return accept({ reason, requestId, type });
    }

    if (type === 'STREAM_OVERLAY') {
        return parseStreamOverlay(data, requestId);
    }

    if (type === 'STREAM_START') {
        return parseStreamStart(data, requestId);
    }

    if (type === 'STREAM_ANSWER') {
        return parseStreamAnswer(data, requestId);
    }

    if (type === 'STREAM_ICE') {
        return parseStreamIce(data, requestId);
    }

    if (type === 'STREAM_SYNC_DELAY') {
        return parseStreamSyncDelay(data, requestId);
    }

    return refuse('unknown message type', requestId);
}
