import { expectDefined } from './report';

export interface PercentileSummary {
    readonly count: number;
    readonly max: number | null;
    readonly mean: number | null;
    readonly min: number | null;
    readonly p50: number | null;
    readonly p95: number | null;
}

export interface SampleWindow {
    readonly percentiles: () => PercentileSummary;
    readonly push: (value: number) => void;
    readonly reset: () => void;
}

export interface FpsWindow {
    readonly fps: (nowMs?: number) => number | null;
    readonly push: (timestampMs: number) => void;
    readonly reset: () => void;
}

export interface InFlightTiming {
    readonly arrivalMs: number;
    readonly decodeStartMs: number;
    readonly hostMs: number;
}

export interface InFlightDecodeRing {
    readonly clear: () => void;
    readonly push: (
        timestampUs: number,
        arrivalMs: number,
        decodeStartMs: number,
        hostMs: number
    ) => void;
    readonly take: (
        timestampUs: number,
        fallbackOldest: boolean
    ) => InFlightTiming | null;
}

const FPS_WINDOW_CAPACITY = 512;

/**
 * Round a finite number to fixed decimal places, or return null.
 * @param value - Candidate number or null.
 * @param decimals - Decimal precision (default 3).
 * @returns Rounded number or null.
 */
export function roundOrNull(value: number | null, decimals = 3): number | null {
    if (value === null || !Number.isFinite(value)) {
        return null;
    }

    const factor = 10 ** decimals;

    return Math.round(value * factor) / factor;
}

const EMPTY_PERCENTILES: PercentileSummary = Object.freeze({
    count: 0,
    max: null,
    mean: null,
    min: null,
    p50: null,
    p95: null
});

/**
 * Round a finite number to 3 decimal places without string formatting,
 * normalising negative zero to 0.
 * @param value - Finite number.
 * @returns Number rounded to 3 decimals.
 */
function round3(value: number): number {
    const rounded = Math.round(value * 1000) / 1000;

    return rounded === 0 ? 0 : rounded;
}

/**
 * Read a numeric element at a validated index.
 * @param values - Numeric array or Float64Array.
 * @param index - Validated element index.
 * @returns Element value.
 */
function readAt(
    values: Float64Array | readonly number[],
    index: number
): number {
    return expectDefined(values[index], 'index');
}

/**
 * Summarize a pre-sorted, non-empty array or Float64Array of finite numbers.
 * @param sorted - Ascending sorted finite samples.
 * @param sum - Sum of all samples in sorted.
 * @returns Frozen PercentileSummary rounded to 3 decimal places.
 */
function summarizeSorted(
    sorted: Float64Array | readonly number[],
    sum: number
): PercentileSummary {
    const length = sorted.length;
    const pick = (quantile: number): number =>
        round3(readAt(sorted, Math.floor(quantile * (length - 1))));

    return Object.freeze({
        count: length,
        max: round3(readAt(sorted, length - 1)),
        mean: round3(sum / length),
        min: round3(readAt(sorted, 0)),
        p50: pick(0.5),
        p95: pick(0.95)
    });
}

/**
 * Compute count, min, p50, p95, max and mean over finite numeric samples.
 * @param values - Raw numeric sample sequence.
 * @returns Frozen PercentileSummary rounded to 3 decimal places.
 */
export function computePercentiles(
    values: readonly number[]
): PercentileSummary {
    const clean: number[] = [];
    let sum = 0;

    for (const value of values) {
        if (Number.isFinite(value)) {
            clean.push(value);
            sum += value;
        }
    }

    if (clean.length === 0) {
        return EMPTY_PERCENTILES;
    }

    clean.sort((left, right) => left - right);

    return summarizeSorted(clean, sum);
}

/**
 * Create a bounded circular window of finite numeric samples so long streaming
 * sessions keep constant memory while reporting rolling percentiles via native
 * Float64Array sorting.
 * @param capacity - Maximum samples retained (default 256).
 * @returns Frozen SampleWindow.
 */
export function createSampleWindow(capacity = 256): SampleWindow {
    const limit = Math.max(1, Math.floor(capacity));
    const buffer = new Float64Array(limit);
    const scratch = new Float64Array(limit);
    let count = 0;
    let cursor = 0;

    return Object.freeze({
        percentiles: (): PercentileSummary => {
            if (count === 0) {
                return EMPTY_PERCENTILES;
            }

            const sorted = scratch.subarray(0, count);

            sorted.set(buffer.subarray(0, count));

            let sum = 0;

            for (const value of sorted) {
                sum += value;
            }

            sorted.sort();

            return summarizeSorted(sorted, sum);
        },
        push: (value: number): void => {
            if (!Number.isFinite(value)) {
                return;
            }

            buffer[cursor] = value;
            cursor = (cursor + 1) % limit;

            if (count < limit) {
                count += 1;
            }
        },
        reset: (): void => {
            count = 0;
            cursor = 0;
        }
    });
}

/**
 * Create a bounded fixed-capacity rolling frame-rate window recording frame
 * timestamps over the most recent windowMs milliseconds (default 1000 ms) in a
 * Float64Array(512) circular ring so startup ramps, pauses and bursts never
 * allocate or grow unboundedly.
 * @param windowMs - Sliding window duration in milliseconds (default 1000).
 * @returns Frozen FpsWindow.
 */
export function createFpsWindow(windowMs = 1000): FpsWindow {
    const limitMs = Math.max(1, windowMs);
    const ring = new Float64Array(FPS_WINDOW_CAPACITY);
    let count = 0;
    let head = 0;

    const prune = (cutoffMs: number): void => {
        while (count > 0 && readAt(ring, head) < cutoffMs) {
            head = (head + 1) % FPS_WINDOW_CAPACITY;
            count -= 1;
        }
    };

    return Object.freeze({
        fps: (nowMs?: number): number | null => {
            if (nowMs !== undefined && Number.isFinite(nowMs)) {
                prune(nowMs - limitMs);
            }

            if (count < 2) {
                return null;
            }

            const first = readAt(ring, head);
            const last = readAt(ring, (head + count - 1) % FPS_WINDOW_CAPACITY);
            const spanSec = (last - first) / 1000;

            return spanSec <= 0 ? null : roundOrNull((count - 1) / spanSec, 2);
        },
        push: (timestampMs: number): void => {
            if (!Number.isFinite(timestampMs)) {
                return;
            }

            ring[(head + count) % FPS_WINDOW_CAPACITY] = timestampMs;

            if (count === FPS_WINDOW_CAPACITY) {
                head = (head + 1) % FPS_WINDOW_CAPACITY;
            } else {
                count += 1;
            }

            prune(timestampMs - limitMs);
        },
        reset: (): void => {
            count = 0;
            head = 0;
        }
    });
}

/**
 * Create a bounded circular ring of in-flight decode timestamps and timing
 * metadata backed by parallel Float64Arrays, avoiding per-frame Map entries
 * and iterator allocations on steady-state video and audio decode paths.
 * @param capacity - Maximum entries retained (default 120).
 * @returns Frozen InFlightDecodeRing.
 */
export function createInFlightDecodeRing(capacity = 120): InFlightDecodeRing {
    const limit = Math.max(1, Math.floor(capacity));
    const buf = new Float64Array(limit * 4);
    const out = { arrivalMs: 0, decodeStartMs: 0, hostMs: 0 };
    let count = 0;
    let head = 0;

    const slotOf = (offset: number): number => ((head + offset) % limit) * 4;

    const removeAt = (offset: number): void => {
        if (offset === 0) {
            head = (head + 1) % limit;
        } else {
            for (let idx = offset; idx < count - 1; idx += 1) {
                const src = slotOf(idx + 1);

                buf.copyWithin(slotOf(idx), src, src + 4);
            }
        }

        count -= 1;
    };

    const findOffset = (timestampUs: number): number => {
        for (let offset = 0; offset < count; offset += 1) {
            if (buf[slotOf(offset)] === timestampUs) {
                return offset;
            }
        }

        return -1;
    };

    return Object.freeze({
        clear: (): void => {
            count = 0;
            head = 0;
        },
        push: (
            timestampUs: number,
            arrivalMs: number,
            decodeStartMs: number,
            hostMs: number
        ): void => {
            const pos = slotOf(count);

            buf[pos] = timestampUs;
            buf[pos + 1] = arrivalMs;
            buf[pos + 2] = decodeStartMs;
            buf[pos + 3] = hostMs;

            if (count === limit) {
                head = (head + 1) % limit;
            } else {
                count += 1;
            }
        },
        take: (
            timestampUs: number,
            fallbackOldest: boolean
        ): InFlightTiming | null => {
            if (count === 0) {
                return null;
            }

            let offset = findOffset(timestampUs);

            if (offset === -1) {
                if (!fallbackOldest) {
                    return null;
                }

                offset = 0;
            }

            const pos = slotOf(offset);

            out.arrivalMs = readAt(buf, pos + 1);
            out.decodeStartMs = readAt(buf, pos + 2);
            out.hostMs = readAt(buf, pos + 3);
            removeAt(offset);

            return out;
        }
    });
}
