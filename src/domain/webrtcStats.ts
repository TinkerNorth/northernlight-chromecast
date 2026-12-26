import { roundOrNull } from './rollingStats';
import { expectDefined } from './report';

export interface StatsReportLike {
    readonly forEach: (callback: (value: unknown) => void) => void;
    readonly get: (key: string) => unknown;
    readonly has: (key: string) => boolean;
}

export interface WebRtcAudioCursor {
    readonly jbDelay: number | null;
    readonly jbEmitted: number | null;
    readonly jbMinDelay: number | null;
    readonly lastAudioJbDelayMs: number | null;
    readonly lastAudioJbMinDelayMs: number | null;
    readonly lastAudioPlayoutDelayMs: number | null;
    readonly playoutDelay: number | null;
    readonly playoutSamples: number | null;
}

export interface WebRtcStatsCursor {
    readonly audio: WebRtcAudioCursor | null;
    readonly framesDecoded: number | null;
    readonly jbDelay: number | null;
    readonly jbEmitted: number | null;
    readonly lastDecodeMs: number | null;
    readonly lastJbDelayMs: number | null;
    readonly lastProcessingDelayMs: number | null;
    readonly timestamp: number;
    readonly totalDecode: number | null;
    readonly totalProc: number | null;
}

export interface ExtractedWebRtcStats {
    readonly audioConcealedSamples: number | null;
    readonly audioJbDelayMs: number | null;
    readonly audioJbMinDelayMs: number | null;
    readonly audioPacketsLost: number | null;
    readonly audioPacketsReceived: number | null;
    readonly audioPlayoutDelayMs: number | null;
    readonly codec: string | null;
    readonly cursor: WebRtcStatsCursor;
    readonly decodeMs: number | null;
    readonly fps: number | null;
    readonly frameHeight: number | null;
    readonly framesDecoded: number | null;
    readonly framesDropped: number | null;
    readonly framesReceived: number | null;
    readonly frameWidth: number | null;
    readonly jbDelayMs: number | null;
    readonly processingDelayMs: number | null;
    readonly rttMs: number | null;
}

export type MetaChannelMessage =
    | {
          readonly drawMs: number;
          readonly rtpTs: number | null;
          readonly t: 'frame';
      }
    | {
          readonly senderNowMs: number;
          readonly t: 'pong';
          readonly t0: number;
      };

export interface MetaFrameTable {
    readonly matchDrawMs: (rtpTimestamp: number | null) => number | null;
    readonly record: (drawMs: number, rtpTs: number | null) => void;
    readonly reset: () => void;
}

/**
 * Narrow an unknown value to a plain non-array record.
 * @param value - Candidate value.
 * @returns True when value is a plain object.
 */
function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read an own property from a plain record without walking its prototype chain.
 * @param record - Plain record.
 * @param key - Own key name.
 * @returns Own property value, or undefined when absent.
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
 * Read a finite numeric property from an object, or null.
 * @param source - Candidate record or null.
 * @param key - Property name.
 * @returns Finite number or null.
 */
function readNumber(
    source: Readonly<Record<string, unknown>> | null,
    key: string
): number | null {
    if (source === null) {
        return null;
    }

    const value = source[key];

    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Read a string property from an object, or null.
 * @param source - Candidate record or null.
 * @param key - Property name.
 * @returns String value or null.
 */
function readString(
    source: Readonly<Record<string, unknown>> | null,
    key: string
): string | null {
    if (source === null) {
        return null;
    }

    const value = source[key];

    return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Pick the first finite numeric property from primary or legacy fallback report.
 * @param primary - Modern inbound-rtp stats record.
 * @param fallback - Legacy Chrome 90 remote track stats record.
 * @param key - Stats property name.
 * @returns Finite number or null.
 */
function pickNum(
    primary: Readonly<Record<string, unknown>> | null,
    fallback: Readonly<Record<string, unknown>> | null,
    key: string
): number | null {
    return readNumber(primary, key) ?? readNumber(fallback, key);
}

/**
 * Compute scaled delta per unit count between two cumulative stats snapshots.
 * @param currTotal - Current cumulative numerator.
 * @param prevTotal - Previous cumulative numerator.
 * @param currCount - Current cumulative denominator.
 * @param prevCount - Previous cumulative denominator.
 * @param scale - Multiplier (for example 1000 to convert seconds to ms).
 * @returns Per-item scaled delta, or null when unavailable, non-monotonic or not finite.
 */
export function computeDeltaPerCount(
    currTotal: number | null,
    prevTotal: number | null,
    currCount: number | null,
    prevCount: number | null,
    scale = 1
): number | null {
    if (
        currTotal === null ||
        prevTotal === null ||
        currCount === null ||
        prevCount === null
    ) {
        return null;
    }

    const countDelta = currCount - prevCount;
    const totalDelta = currTotal - prevTotal;

    if (countDelta <= 0 || totalDelta < 0) {
        return null;
    }

    const rate = (totalDelta / countDelta) * scale;

    return Number.isFinite(rate) ? rate : null;
}

interface CumulativeRateStep {
    readonly count: number | null;
    readonly rate: number | null;
    readonly total: number | null;
}

/**
 * Advance one cumulative (total, count) stats counter pair while preserving
 * the previous counter and last computed rate across cached zero-delta polls.
 * Resets cleanly to null when either counter is missing or moves backwards.
 * @param currTotal - Current cumulative numerator.
 * @param currCount - Current cumulative denominator.
 * @param previous - Previous counter pair and rate from the cursor.
 * @returns Updated counter pair and rounded rate.
 */
function stepCumulativeRate(
    currTotal: number | null,
    currCount: number | null,
    previous: CumulativeRateStep
): CumulativeRateStep {
    const { count: prevCount, rate: prevRate, total: prevTotal } = previous;

    if (
        currTotal === null ||
        currCount === null ||
        prevTotal === null ||
        prevCount === null
    ) {
        return { count: currCount, rate: null, total: currTotal };
    }

    if (currCount === prevCount && currTotal >= prevTotal) {
        return { count: prevCount, rate: prevRate, total: prevTotal };
    }

    return {
        count: currCount,
        rate: roundOrNull(
            computeDeltaPerCount(
                currTotal,
                prevTotal,
                currCount,
                prevCount,
                1000
            ),
            3
        ),
        total: currTotal
    };
}

const NO_PREVIOUS_STEP: CumulativeRateStep = Object.freeze({
    count: null,
    rate: null,
    total: null
});

type StatsRecord = Readonly<Record<string, unknown>>;

/**
 * Mutable scratch record filled while walking one RTCStatsReport.
 */
interface FoundReports {
    activePair: StatsRecord | null;
    inboundAudio: StatsRecord | null;
    inboundVideo: StatsRecord | null;
    legacyTrack: StatsRecord | null;
    mediaPlayout: StatsRecord | null;
    selectedPairId: string | null;
}

/**
 * Record an inbound-rtp report as the video or audio stream by its kind,
 * falling back to the legacy mediaType field.
 * @param found - Scratch record being filled.
 * @param raw - Inbound-rtp stats report.
 */
function recordInboundRtp(found: FoundReports, raw: StatsRecord): void {
    const kind = raw['kind'] ?? raw['mediaType'];

    if (kind === 'video') {
        found.inboundVideo = raw;
    } else if (kind === 'audio') {
        found.inboundAudio = raw;
    }
}

/**
 * Record a Chrome 90 legacy remote video track report.
 * @param found - Scratch record being filled.
 * @param raw - Track stats report.
 */
function recordLegacyTrack(found: FoundReports, raw: StatsRecord): void {
    if (raw['kind'] === 'video' && raw['remoteSource'] === true) {
        found.legacyTrack = raw;
    }
}

/**
 * Record the transport's selected candidate pair id when present.
 * @param found - Scratch record being filled.
 * @param raw - Transport stats report.
 */
function recordTransport(found: FoundReports, raw: StatsRecord): void {
    const pairId = readString(raw, 'selectedCandidatePairId');

    if (pairId !== null) {
        found.selectedPairId = pairId;
    }
}

/**
 * Record a nominated or succeeded candidate pair, preferring nominated pairs
 * over the first succeeded one.
 * @param found - Scratch record being filled.
 * @param raw - Candidate-pair stats report.
 */
function recordCandidatePair(found: FoundReports, raw: StatsRecord): void {
    const nominated = raw['nominated'] === true;

    if (!nominated && raw['state'] !== 'succeeded') {
        return;
    }

    if (found.activePair === null || nominated) {
        found.activePair = raw;
    }
}

/**
 * Classify one RTCStatsReport entry into the scratch record.
 * @param found - Scratch record being filled.
 * @param raw - Stats report entry of unknown shape.
 */
function classifyStatsEntry(found: FoundReports, raw: unknown): void {
    if (!isRecord(raw)) {
        return;
    }

    const type = raw['type'];

    if (type === 'inbound-rtp') {
        recordInboundRtp(found, raw);
    } else if (type === 'track') {
        recordLegacyTrack(found, raw);
    } else if (type === 'media-playout') {
        found.mediaPlayout = raw;
    } else if (type === 'transport') {
        recordTransport(found, raw);
    } else if (type === 'candidate-pair') {
        recordCandidatePair(found, raw);
    }
}

/**
 * Look up a stats report by id, returning it only when it is a plain record.
 * @param stats - RTCStatsReport.
 * @param id - Report id, or null.
 * @returns The record, or null when the id is null, absent or not a record.
 */
function lookupRecord(
    stats: StatsReportLike,
    id: string | null
): StatsRecord | null {
    if (id === null || !stats.has(id)) {
        return null;
    }

    const report = stats.get(id);

    return isRecord(report) ? report : null;
}

/**
 * Walk an RTCStatsReport once and pick the reports the extractor needs. The
 * transport's selected candidate pair wins over any nominated pair.
 * @param stats - RTCStatsReport.
 * @returns Scratch record with the reports found.
 */
function collectReports(stats: StatsReportLike): FoundReports {
    const found: FoundReports = {
        activePair: null,
        inboundAudio: null,
        inboundVideo: null,
        legacyTrack: null,
        mediaPlayout: null,
        selectedPairId: null
    };

    stats.forEach((raw) => {
        classifyStatsEntry(found, raw);
    });

    found.activePair =
        lookupRecord(stats, found.selectedPairId) ?? found.activePair;

    return found;
}

/**
 * Derive a frame rate from decoded-frame and timestamp deltas when the stats
 * report carries no framesPerSecond.
 * @param prev - Previous stats cursor, or null.
 * @param timestamp - Current report timestamp in milliseconds.
 * @param framesDecoded - Current cumulative decoded frame count, or null.
 * @returns Derived frames per second, or null when it cannot be computed.
 */
function deriveFps(
    prev: WebRtcStatsCursor | null,
    timestamp: number,
    framesDecoded: number | null
): number | null {
    if (
        prev !== null &&
        timestamp > prev.timestamp &&
        framesDecoded !== null &&
        prev.framesDecoded !== null &&
        framesDecoded >= prev.framesDecoded
    ) {
        return (
            (framesDecoded - prev.framesDecoded) /
            ((timestamp - prev.timestamp) / 1000)
        );
    }

    return null;
}

interface AudioExtraction {
    readonly audioJbDelayMs: number | null;
    readonly audioJbMinDelayMs: number | null;
    readonly audioPlayoutDelayMs: number | null;
    readonly cursor: WebRtcAudioCursor | null;
}

const NO_AUDIO: AudioExtraction = Object.freeze({
    audioJbDelayMs: null,
    audioJbMinDelayMs: null,
    audioPlayoutDelayMs: null,
    cursor: null
});

interface AudioPreviousSteps {
    readonly jb: CumulativeRateStep;
    readonly jbMin: CumulativeRateStep;
    readonly playout: CumulativeRateStep;
}

/**
 * Build a cumulative counter step record from nullable fields.
 * @param total - Cumulative numerator.
 * @param count - Cumulative denominator.
 * @param rate - Last computed per-unit rate.
 * @returns CumulativeRateStep.
 */
function makeStep(
    total: number | null,
    count: number | null,
    rate: number | null
): CumulativeRateStep {
    return { count, rate, total };
}

/**
 * Unpack the previous audio cursor into its three counter steps. Both jitter
 * buffer counters share the emitted-count denominator.
 * @param prevAudio - Previous audio cursor, or null.
 * @returns Previous jitter-buffer, minimum-delay and playout steps.
 */
function previousAudioSteps(
    prevAudio: WebRtcAudioCursor | null
): AudioPreviousSteps {
    if (prevAudio === null) {
        return {
            jb: NO_PREVIOUS_STEP,
            jbMin: NO_PREVIOUS_STEP,
            playout: NO_PREVIOUS_STEP
        };
    }

    return {
        jb: makeStep(
            prevAudio.jbDelay,
            prevAudio.jbEmitted,
            prevAudio.lastAudioJbDelayMs
        ),
        jbMin: makeStep(
            prevAudio.jbMinDelay,
            prevAudio.jbEmitted,
            prevAudio.lastAudioJbMinDelayMs
        ),
        playout: makeStep(
            prevAudio.playoutDelay,
            prevAudio.playoutSamples,
            prevAudio.lastAudioPlayoutDelayMs
        )
    };
}

/**
 * Advance the audio jitter-buffer and playout-delay counters.
 * @param inboundAudio - Inbound audio stats report, or null.
 * @param mediaPlayout - Media playout stats report, or null.
 * @param prevAudio - Previous audio cursor, or null.
 * @returns Audio delay rates and next audio cursor, all null when no audio report exists.
 */
function extractAudio(
    inboundAudio: StatsRecord | null,
    mediaPlayout: StatsRecord | null,
    prevAudio: WebRtcAudioCursor | null
): AudioExtraction {
    if (inboundAudio === null && mediaPlayout === null) {
        return NO_AUDIO;
    }

    const previous = previousAudioSteps(prevAudio);
    const audioEmitted = readNumber(inboundAudio, 'jitterBufferEmittedCount');
    const jbStep = stepCumulativeRate(
        readNumber(inboundAudio, 'jitterBufferDelay'),
        audioEmitted,
        previous.jb
    );
    const jbMinStep = stepCumulativeRate(
        readNumber(inboundAudio, 'jitterBufferMinimumDelay'),
        audioEmitted,
        previous.jbMin
    );
    const playoutStep = stepCumulativeRate(
        readNumber(mediaPlayout, 'totalPlayoutDelay'),
        readNumber(mediaPlayout, 'totalSamplesCount'),
        previous.playout
    );

    return {
        audioJbDelayMs: jbStep.rate,
        audioJbMinDelayMs: jbMinStep.rate,
        audioPlayoutDelayMs: playoutStep.rate,
        cursor: Object.freeze({
            jbDelay: jbStep.total,
            jbEmitted: jbStep.count,
            jbMinDelay: jbMinStep.total,
            lastAudioJbDelayMs: jbStep.rate,
            lastAudioJbMinDelayMs: jbMinStep.rate,
            lastAudioPlayoutDelayMs: playoutStep.rate,
            playoutDelay: playoutStep.total,
            playoutSamples: playoutStep.count
        })
    };
}

interface VideoSteps {
    readonly decode: CumulativeRateStep;
    readonly jb: CumulativeRateStep;
    readonly proc: CumulativeRateStep;
}

/**
 * Unpack the previous stats cursor into its three video counter steps. Decode
 * and processing counters share the decoded-frame denominator.
 * @param prev - Previous stats cursor, or null.
 * @returns Previous decode, jitter-buffer and processing steps.
 */
function previousVideoSteps(prev: WebRtcStatsCursor | null): VideoSteps {
    if (prev === null) {
        return {
            decode: NO_PREVIOUS_STEP,
            jb: NO_PREVIOUS_STEP,
            proc: NO_PREVIOUS_STEP
        };
    }

    return {
        decode: makeStep(
            prev.totalDecode,
            prev.framesDecoded,
            prev.lastDecodeMs
        ),
        jb: makeStep(prev.jbDelay, prev.jbEmitted, prev.lastJbDelayMs),
        proc: makeStep(
            prev.totalProc,
            prev.framesDecoded,
            prev.lastProcessingDelayMs
        )
    };
}

/**
 * Advance the video jitter-buffer, decode and processing-delay counters.
 * @param inboundVideo - Inbound video stats report, or null.
 * @param legacyTrack - Legacy remote track stats report, or null.
 * @param prev - Previous stats cursor, or null.
 * @returns The three counter steps.
 */
function stepVideoCounters(
    inboundVideo: StatsRecord | null,
    legacyTrack: StatsRecord | null,
    prev: WebRtcStatsCursor | null
): VideoSteps {
    const previous = previousVideoSteps(prev);
    const framesDecoded = pickNum(inboundVideo, legacyTrack, 'framesDecoded');

    return {
        decode: stepCumulativeRate(
            pickNum(inboundVideo, legacyTrack, 'totalDecodeTime'),
            framesDecoded,
            previous.decode
        ),
        jb: stepCumulativeRate(
            pickNum(inboundVideo, legacyTrack, 'jitterBufferDelay'),
            pickNum(inboundVideo, legacyTrack, 'jitterBufferEmittedCount'),
            previous.jb
        ),
        proc: stepCumulativeRate(
            pickNum(inboundVideo, legacyTrack, 'totalProcessingDelay'),
            framesDecoded,
            previous.proc
        )
    };
}

/**
 * Extract inbound video, audio and ICE RTT metrics from an RTCStatsReport,
 * supporting both modern inbound-rtp and Chrome 90 legacy track reports.
 * @param stats - RTCStatsReport returned by RTCPeerConnection.getStats().
 * @param prev - Previous stats cursor for computing per-frame deltas.
 * @param nowMs - Fallback monotonic timestamp when inboundVideo has none.
 * @returns Frozen ExtractedWebRtcStats and next cursor.
 */
export function extractWebRtcStats(
    stats: StatsReportLike,
    prev: WebRtcStatsCursor | null,
    nowMs: number
): ExtractedWebRtcStats {
    const {
        activePair,
        inboundAudio,
        inboundVideo,
        legacyTrack,
        mediaPlayout
    } = collectReports(stats);
    const timestamp = readNumber(inboundVideo, 'timestamp') ?? nowMs;
    const framesDecoded = pickNum(inboundVideo, legacyTrack, 'framesDecoded');
    const fps =
        pickNum(inboundVideo, legacyTrack, 'framesPerSecond') ??
        deriveFps(prev, timestamp, framesDecoded);
    const steps = stepVideoCounters(inboundVideo, legacyTrack, prev);
    const codecReport = lookupRecord(
        stats,
        readString(inboundVideo, 'codecId')
    );
    const { cursor: audioCursor, ...audioDelays } = extractAudio(
        inboundAudio,
        mediaPlayout,
        prev?.audio ?? null
    );
    const rttSec = readNumber(activePair, 'currentRoundTripTime');

    return Object.freeze({
        ...audioDelays,
        audioConcealedSamples: readNumber(inboundAudio, 'concealedSamples'),
        audioPacketsLost: readNumber(inboundAudio, 'packetsLost'),
        audioPacketsReceived: readNumber(inboundAudio, 'packetsReceived'),
        codec: readString(codecReport, 'mimeType'),
        cursor: Object.freeze({
            audio: audioCursor,
            framesDecoded: steps.decode.count,
            jbDelay: steps.jb.total,
            jbEmitted: steps.jb.count,
            lastDecodeMs: steps.decode.rate,
            lastJbDelayMs: steps.jb.rate,
            lastProcessingDelayMs: steps.proc.rate,
            timestamp,
            totalDecode: steps.decode.total,
            totalProc: steps.proc.total
        }),
        decodeMs: steps.decode.rate,
        fps: roundOrNull(fps, 2),
        frameHeight: pickNum(inboundVideo, legacyTrack, 'frameHeight'),
        framesDecoded,
        framesDropped: pickNum(inboundVideo, legacyTrack, 'framesDropped'),
        framesReceived: pickNum(inboundVideo, legacyTrack, 'framesReceived'),
        frameWidth: pickNum(inboundVideo, legacyTrack, 'frameWidth'),
        jbDelayMs: steps.jb.rate,
        processingDelayMs: steps.proc.rate,
        rttMs: rttSec === null ? null : roundOrNull(rttSec * 1000, 3)
    });
}

/**
 * Parse a JSON message received over the WebRTC media 'meta' DataChannel.
 * @param raw - Event payload received from RTCDataChannel.
 * @returns Frozen MetaChannelMessage, or null when malformed or irrelevant.
 */
export function parseMetaChannelMessage(
    raw: unknown
): MetaChannelMessage | null {
    if (typeof raw !== 'string') {
        return null;
    }

    let parsed: unknown;

    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }

    if (!isRecord(parsed)) {
        return null;
    }

    const kind = readOwn(parsed, 't');

    if (kind === 'pong') {
        const senderNowMs = readOwn(parsed, 'senderNowMs');
        const t0 = readOwn(parsed, 't0');

        if (
            typeof t0 !== 'number' ||
            !Number.isFinite(t0) ||
            typeof senderNowMs !== 'number' ||
            !Number.isFinite(senderNowMs)
        ) {
            return null;
        }

        return Object.freeze({
            senderNowMs,
            t: 'pong',
            t0
        });
    }

    if (kind === 'frame') {
        const drawMs = readOwn(parsed, 'drawMs');

        if (typeof drawMs !== 'number' || !Number.isFinite(drawMs)) {
            return null;
        }

        const rtpTsRaw = readOwn(parsed, 'rtpTs');
        const rtpTs =
            typeof rtpTsRaw === 'number' && Number.isFinite(rtpTsRaw)
                ? rtpTsRaw >>> 0
                : null;

        return Object.freeze({
            drawMs,
            rtpTs,
            t: 'frame'
        });
    }

    return null;
}

/**
 * Create an O(1) bounded circular ring of recent sender frame draw timestamps
 * for matching requestVideoFrameCallback frames by 90 kHz RTP timestamp or
 * latest fallback without per-frame allocations or array shifting.
 * @param capacity - Maximum entries retained (default 256).
 * @returns Frozen MetaFrameTable.
 */
export function createMetaFrameTable(capacity = 256): MetaFrameTable {
    const limit = Math.max(1, Math.floor(capacity));
    const drawTimes = new Float64Array(limit);
    const rtpTimestamps = new Float64Array(limit);
    let count = 0;
    let write = 0;

    return Object.freeze({
        matchDrawMs: (rtpTimestamp: number | null): number | null => {
            if (count === 0) {
                return null;
            }

            const latestIndex = (write - 1 + limit) % limit;

            if (rtpTimestamp !== null && Number.isFinite(rtpTimestamp)) {
                const target = rtpTimestamp >>> 0;
                const steps = Math.min(count, 64);

                for (let step = 0; step < steps; step += 1) {
                    const index = (latestIndex - step + limit) % limit;

                    if (rtpTimestamps[index] === target) {
                        return expectDefined(drawTimes[index], 'drawMs');
                    }
                }
            }

            return Number.isNaN(rtpTimestamps[latestIndex])
                ? expectDefined(drawTimes[latestIndex], 'drawMs')
                : null;
        },
        record: (drawMs: number, rtpTs: number | null): void => {
            if (!Number.isFinite(drawMs)) {
                return;
            }

            drawTimes[write] = drawMs;
            rtpTimestamps[write] =
                rtpTs !== null && Number.isFinite(rtpTs)
                    ? rtpTs >>> 0
                    : Number.NaN;
            write = (write + 1) % limit;

            if (count < limit) {
                count += 1;
            }
        },
        reset: (): void => {
            count = 0;
            write = 0;
        }
    });
}
