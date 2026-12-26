import type {
    CaptureStrategy,
    ResolvedAudioRenderMode,
    StreamMode,
    StreamOverlayMode,
    StreamState,
    WebCodecsDcMetrics,
    WebRtcMediaMetrics
} from './protocol';

interface DcAudioMetricsFields {
    readonly audioArrivalE2eP50Ms: number | null;
    readonly audioChannels: number | null;
    readonly audioCodec: string | null;
    readonly audioDecodeP50Ms: number | null;
    readonly audioError: string | null;
    readonly audioFramesDecoded: number;
    readonly audioFramesDropped: number;
    readonly audioOutputLatencyMs: number | null;
    readonly audioRender: ResolvedAudioRenderMode | null;
}

export const OVERLAY_INTRO_HOLD_MS = 8000;
export const OVERLAY_INTRO_FADE_MS = 1200;
export const OVERLAY_REFRESH_MS = 500;

const OVERLAY_TITLE = 'Dish';

const HIDDEN_OVERLAY_MODEL: OverlayViewModel = Object.freeze({
    badges: Object.freeze([]),
    lines: Object.freeze([]),
    phase: 'hidden',
    title: OVERLAY_TITLE
});

const PENDING_MODE_BADGES: Readonly<Record<StreamMode, string>> = Object.freeze(
    {
        'webcodecs-dc': 'WC-DC',
        'webrtc-media': 'WEBRTC'
    }
);

const AUDIO_SINK_BADGES: Readonly<Record<ResolvedAudioRenderMode, string>> =
    Object.freeze({
        mstg: 'MSTG',
        webaudio: 'WA'
    });

const CAPTURE_STRATEGY_LABELS: Readonly<Record<CaptureStrategy, string>> =
    Object.freeze({
        mirror: 'Mirror',
        virtual: 'Virtual'
    });

export type OverlayPhase = 'fading' | 'hidden' | 'visible';

export interface OverlayMetricsSnapshot {
    readonly metrics: WebCodecsDcMetrics | WebRtcMediaMetrics | null;
    readonly mode: StreamMode | null;
    readonly state: StreamState;
}

export interface OverlayViewModel {
    readonly badges: readonly string[];
    readonly lines: readonly string[];
    readonly phase: OverlayPhase;
    readonly title: string;
}

/**
 * Narrow a stream metrics union to WebCodecs DataChannel metrics.
 * @param metrics - Active stream metrics object.
 * @returns True when the metrics belong to a webcodecs-dc session.
 */
function isWebCodecsDcMetrics(
    metrics: WebCodecsDcMetrics | WebRtcMediaMetrics
): metrics is WebCodecsDcMetrics {
    return 'render' in metrics;
}

/**
 * Format a nullable millisecond value to one decimal place or '--'.
 * @param value - Millisecond reading or null.
 * @returns Compact millisecond string.
 */
function formatMs(value: number | null): string {
    return value === null ? '--' : `${value.toFixed(1)}ms`;
}

/**
 * Format a nullable frame rate reading to one decimal place or '--'.
 * @param value - Frames per second or null.
 * @returns Compact frame rate string.
 */
function formatFps(value: number | null): string {
    return value === null ? '--' : value.toFixed(1);
}

/**
 * Normalize a WebCodecs or WebRTC video codec name into a concise badge label.
 * @param codec - Wire codec or MIME name.
 * @returns Concise uppercase codec badge.
 */
function formatVideoCodecBadge(codec: string): string {
    if (codec.startsWith('h264')) {
        return 'H264';
    }

    if (codec.startsWith('hevc')) {
        return 'HEVC';
    }

    if (codec.startsWith('video/')) {
        return codec.slice('video/'.length).toUpperCase();
    }

    return codec.toUpperCase();
}

/**
 * Build a concise audio badge summarizing codec, channel layout and sink.
 * @param metrics - Active WebCodecs or hybrid DataChannel audio metrics.
 * @returns Audio summary badge or null when DataChannel audio is inactive.
 */
function formatAudioBadge(metrics: DcAudioMetricsFields): string | null {
    if (metrics.audioCodec === null) {
        return null;
    }

    const codec = metrics.audioCodec.toUpperCase();
    const layout = metrics.audioChannels === 6 ? '5.1' : '2.0';

    return metrics.audioRender === null
        ? `${codec} ${layout}`
        : `${codec} ${layout} \u00b7 ${AUDIO_SINK_BADGES[metrics.audioRender]}`;
}

/**
 * Format the WebCodecs DataChannel audio HUD telemetry line when active.
 * @param metrics - Active WebCodecs or hybrid DataChannel audio metrics.
 * @returns Formatted audio status line, or null when DataChannel audio is inactive.
 */
function formatDcAudioLine(metrics: DcAudioMetricsFields): string | null {
    if (metrics.audioError !== null) {
        return `AUD ERR ${metrics.audioError}`;
    }

    if (
        metrics.audioCodec === null &&
        metrics.audioRender === null &&
        metrics.audioFramesDecoded === 0 &&
        metrics.audioFramesDropped === 0
    ) {
        return null;
    }

    const outPart =
        metrics.audioOutputLatencyMs === null
            ? ''
            : `  OUT ${formatMs(metrics.audioOutputLatencyMs)}`;

    return `AUD DEC ${formatMs(metrics.audioDecodeP50Ms)}  E2E ${formatMs(metrics.audioArrivalE2eP50Ms)}  DROP ${metrics.audioFramesDropped}${outPart}`;
}

/**
 * Compute the display visibility phase of the on-screen HUD for a given mode
 * and elapsed milliseconds since the first frame rendered.
 * @param mode - Configured overlay mode (off, intro or pinned).
 * @param elapsedSinceRenderMs - Elapsed milliseconds since rendering began, or null.
 * @returns Current OverlayPhase (hidden, visible or fading).
 */
export function computeOverlayPhase(
    mode: StreamOverlayMode,
    elapsedSinceRenderMs: number | null
): OverlayPhase {
    if (mode === 'off') {
        return 'hidden';
    }

    if (mode === 'pinned') {
        return 'visible';
    }

    if (
        elapsedSinceRenderMs === null ||
        !Number.isFinite(elapsedSinceRenderMs)
    ) {
        return 'hidden';
    }

    if (elapsedSinceRenderMs < OVERLAY_INTRO_HOLD_MS) {
        return 'visible';
    }

    if (elapsedSinceRenderMs < OVERLAY_INTRO_HOLD_MS + OVERLAY_INTRO_FADE_MS) {
        return 'fading';
    }

    return 'hidden';
}

/**
 * Format frame dimensions into standard broadcast tier labels or WxH.
 * @param width - Frame display width in pixels, or null.
 * @param height - Frame display height in pixels, or null.
 * @returns Resolution tier label ('4K', '1440p', '1080p', '720p', 'WxH'), or null.
 */
export function formatOverlayResolution(
    width: number | null,
    height: number | null
): string | null {
    if (
        width === null ||
        height === null ||
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        width <= 0 ||
        height <= 0
    ) {
        return null;
    }

    const w = Math.round(width);
    const h = Math.round(height);

    if (w === 3840 && h === 2160) {
        return '4K';
    }

    if (w === 2560 && h === 1440) {
        return '1440p';
    }

    if (w === 1920 && h === 1080) {
        return '1080p';
    }

    if (w === 1280 && h === 720) {
        return '720p';
    }

    return `${w}x${h}`;
}

/**
 * Drop null entries from a candidate string list and freeze the result.
 * @param items - Candidate strings with optional nulls.
 * @returns Frozen array of non-null strings.
 */
function compactStrings(items: readonly (string | null)[]): readonly string[] {
    return Object.freeze(items.filter((item): item is string => item !== null));
}

/**
 * Format the combined video codec and optional capture strategy badge.
 * @param codec - Wire codec or MIME name, or null.
 * @param captureStrategy - Optional capture strategy from Satellite.
 * @returns Formatted codec/strategy badge, or null when both are absent.
 */
function formatCodecStrategyBadge(
    codec: string | null,
    captureStrategy: CaptureStrategy | null
): string | null {
    const codecLabel = codec === null ? null : formatVideoCodecBadge(codec);
    const strategyLabel =
        captureStrategy === null
            ? null
            : CAPTURE_STRATEGY_LABELS[captureStrategy];

    return codecLabel !== null && strategyLabel !== null
        ? `${codecLabel} \u00b7 ${strategyLabel}`
        : (codecLabel ?? strategyLabel);
}

/**
 * Build the visible view model shown before the first metrics arrive.
 * @param snapshot - Latest stream metrics snapshot without metrics.
 * @param phase - Visible or fading HUD phase.
 * @param captureStrategy - Optional capture strategy from Satellite.
 * @returns Frozen OverlayViewModel with the mode badge and stream state.
 */
function buildPendingViewModel(
    snapshot: OverlayMetricsSnapshot,
    phase: OverlayPhase,
    captureStrategy: CaptureStrategy | null
): OverlayViewModel {
    return Object.freeze({
        badges: compactStrings([
            snapshot.mode === null ? null : PENDING_MODE_BADGES[snapshot.mode],
            formatCodecStrategyBadge(null, captureStrategy)
        ]),
        lines: Object.freeze([`STATE ${snapshot.state.toUpperCase()}`]),
        phase,
        title: OVERLAY_TITLE
    });
}

/**
 * Append the codec, resolution and audio badges shared by both stream modes.
 * @param leading - Mode-specific leading badges.
 * @param metrics - Active stream metrics.
 * @param captureStrategy - Optional capture strategy from Satellite.
 * @returns Frozen badge list.
 */
function withMediaBadges(
    leading: readonly string[],
    metrics: WebCodecsDcMetrics | WebRtcMediaMetrics,
    captureStrategy: CaptureStrategy | null
): readonly string[] {
    return compactStrings([
        ...leading,
        formatCodecStrategyBadge(metrics.codec, captureStrategy),
        formatOverlayResolution(metrics.frameWidth, metrics.frameHeight),
        formatAudioBadge(metrics)
    ]);
}

/**
 * Format the WebRTC receiver-side audio jitter buffer line used when no
 * DataChannel audio is active.
 * @param metrics - Active WebRTC media metrics.
 * @returns Formatted audio jitter buffer line, or null when unavailable.
 */
function formatWebRtcAudioLine(metrics: WebRtcMediaMetrics): string | null {
    if (
        metrics.audioJbDelayMs === null &&
        metrics.audioPlayoutDelayMs === null
    ) {
        return null;
    }

    const outPart =
        metrics.audioPlayoutDelayMs === null
            ? ''
            : `  OUT ${formatMs(metrics.audioPlayoutDelayMs)}`;

    return `AUD JB ${formatMs(metrics.audioJbDelayMs)}${outPart}`;
}

/**
 * Build the visible view model for a WebCodecs DataChannel session.
 * @param metrics - Active WebCodecs DataChannel metrics.
 * @param phase - Visible or fading HUD phase.
 * @param captureStrategy - Optional capture strategy from Satellite.
 * @returns Frozen OverlayViewModel.
 */
function buildDcViewModel(
    metrics: WebCodecsDcMetrics,
    phase: OverlayPhase,
    captureStrategy: CaptureStrategy | null
): OverlayViewModel {
    return Object.freeze({
        badges: withMediaBadges(
            [
                metrics.unorderedVideo ? 'WC-DC U' : 'WC-DC',
                metrics.render.toUpperCase()
            ],
            metrics,
            captureStrategy
        ),
        lines: compactStrings([
            `FPS ${formatFps(metrics.fps)}  E2E ${formatMs(metrics.presentE2eP50Ms ?? metrics.arrivalE2eP50Ms)}  RTT ${formatMs(metrics.rttMs)}`,
            `DEC ${formatMs(metrics.decodeP50Ms)}  DRAW ${formatMs(metrics.drawP50Ms)}  DROP ${metrics.framesDropped}  Q ${metrics.qMax}  IDR ${metrics.keyframeRequests}`,
            formatDcAudioLine(metrics)
        ]),
        phase,
        title: OVERLAY_TITLE
    });
}

/**
 * Build the visible view model for a WebRTC media session.
 * @param metrics - Active WebRTC media metrics.
 * @param phase - Visible or fading HUD phase.
 * @param captureStrategy - Optional capture strategy from Satellite.
 * @returns Frozen OverlayViewModel.
 */
function buildWebRtcViewModel(
    metrics: WebRtcMediaMetrics,
    phase: OverlayPhase,
    captureStrategy: CaptureStrategy | null
): OverlayViewModel {
    return Object.freeze({
        badges: withMediaBadges(['WEBRTC', 'VIDEO'], metrics, captureStrategy),
        lines: compactStrings([
            `FPS ${formatFps(metrics.fps ?? metrics.rvfcFps)}  E2E ${formatMs(metrics.e2eP50Ms)}  RTT ${formatMs(metrics.rttMs)}`,
            `DEC ${formatMs(metrics.decodeMs)}  JB ${formatMs(metrics.jbDelayMs)}  DROP ${metrics.framesDropped ?? 0}`,
            formatDcAudioLine(metrics) ?? formatWebRtcAudioLine(metrics)
        ]),
        phase,
        title: OVERLAY_TITLE
    });
}

/**
 * Build a deeply frozen view model for the on-screen stream stats HUD.
 * @param mode - Requested overlay display mode.
 * @param snapshot - Latest stream metrics snapshot.
 * @param elapsedSinceRenderMs - Milliseconds since first frame rendered, or null.
 * @param captureStrategy - Optional capture strategy from Satellite.
 * @returns Deeply frozen OverlayViewModel.
 */
export function buildOverlayViewModel(
    mode: StreamOverlayMode,
    snapshot: OverlayMetricsSnapshot,
    elapsedSinceRenderMs: number | null,
    captureStrategy: CaptureStrategy | null = null
): OverlayViewModel {
    const phase = computeOverlayPhase(mode, elapsedSinceRenderMs);
    const { metrics } = snapshot;

    if (phase === 'hidden') {
        return HIDDEN_OVERLAY_MODEL;
    }

    if (metrics === null) {
        return buildPendingViewModel(snapshot, phase, captureStrategy);
    }

    return isWebCodecsDcMetrics(metrics)
        ? buildDcViewModel(metrics, phase, captureStrategy)
        : buildWebRtcViewModel(metrics, phase, captureStrategy);
}
