import { expectDefined } from '../domain/report';
import { roundOrNull } from '../domain/rollingStats';
import { isAudioContextCtor } from './guards';
import type {
    StreamAudioBufferLike,
    StreamAudioBufferSourceNodeLike,
    StreamAudioContextLike,
    StreamAudioDataCopyOptionsLike,
    StreamAudioDataLike,
    StreamAudioSink,
    StreamScope
} from './types';

const WEBAUDIO_MAX_ACTIVE_SOURCES = 16;
const WEBAUDIO_MAX_LEAD_SEC = 0.12;
const WEBAUDIO_MIN_LEAD_SEC = 0.005;
const WEBAUDIO_TARGET_LEAD_SEC = 0.025;

interface AudioBufferPool {
    readonly acquire: (
        channels: number,
        frames: number,
        sampleRate: number
    ) => StreamAudioBufferLike;
    readonly clear: () => void;
    readonly release: (buffer: StreamAudioBufferLike | null) => void;
}

/**
 * Create a bounded single-format AudioBuffer free-list so steady-state Web
 * Audio playback reuses buffers instead of allocating on every audio packet.
 * @param ctx - Owning AudioContext.
 * @returns Frozen AudioBufferPool.
 */
function createAudioBufferPool(ctx: StreamAudioContextLike): AudioBufferPool {
    const free: StreamAudioBufferLike[] = [];
    let poolChannels = 0;
    let poolFrames = 0;
    let poolRate = 0;

    return {
        acquire: (
            channels: number,
            frames: number,
            sampleRate: number
        ): StreamAudioBufferLike => {
            if (
                poolChannels !== channels ||
                poolFrames !== frames ||
                poolRate !== sampleRate
            ) {
                free.length = 0;
                poolChannels = channels;
                poolFrames = frames;
                poolRate = sampleRate;
            }

            return free.pop() ?? ctx.createBuffer(channels, frames, sampleRate);
        },
        clear: (): void => {
            free.length = 0;
        },
        release: (buffer: StreamAudioBufferLike | null): void => {
            if (
                buffer?.numberOfChannels === poolChannels &&
                buffer.length === poolFrames &&
                buffer.sampleRate === poolRate &&
                free.length < WEBAUDIO_MAX_ACTIVE_SOURCES
            ) {
                free.push(buffer);
            }
        }
    };
}

/**
 * Close an AudioContext during teardown.
 * @param ctx - Web Audio context.
 */
async function closeContext(ctx: StreamAudioContextLike): Promise<void> {
    try {
        await ctx.close();
    } catch {
        // close() rejects only when the context is already closed, in which
        // case there is nothing left to release.
    }
}

/**
 * Detach, stop and disconnect a buffer source, ignoring teardown races.
 * @param source - Scheduled AudioBufferSourceNode.
 */
function releaseSource(source: StreamAudioBufferSourceNodeLike): void {
    source.onended = null;

    try {
        source.stop();
    } catch {
        // Ignore stop errors for sources that already finished.
    }

    try {
        source.disconnect();
    } catch {
        // Ignore disconnect errors during teardown.
    }
}

/**
 * Read the AudioContext output latency in milliseconds.
 * @param ctx - Web Audio context.
 * @returns Rounded latency in milliseconds, or null when unreported.
 */
function readOutputLatencyMs(ctx: StreamAudioContextLike): number | null {
    const latencySec = ctx.outputLatency;

    return typeof latencySec === 'number' && Number.isFinite(latencySec)
        ? roundOrNull(latencySec * 1000, 3)
        : null;
}

/**
 * Clamp the AudioContext destination channel count and grow cached f32-planar
 * copy options for the incoming channel count.
 * @param ctx - Web Audio context.
 * @param copyOptions - Mutable f32-planar copy option table.
 * @param channels - Incoming AudioData channel count.
 */
function syncDestinationChannels(
    ctx: StreamAudioContextLike,
    copyOptions: StreamAudioDataCopyOptionsLike[],
    channels: number
): void {
    while (copyOptions.length < channels) {
        copyOptions.push(
            Object.freeze({
                format: 'f32-planar',
                planeIndex: copyOptions.length
            })
        );
    }

    const targetChannels = Math.max(
        1,
        Math.min(channels, ctx.destination.maxChannelCount)
    );

    try {
        ctx.destination.channelCount = targetChannels;
    } catch {
        // Ignore destination channelCount restrictions on constrained backends.
    }
}

/**
 * Resume a suspended AudioContext once, signalling completion in finally.
 * @param ctx - Web Audio context.
 * @param onDone - Callback invoked once resume() settles.
 */
async function resumeContext(
    ctx: StreamAudioContextLike,
    onDone: () => void
): Promise<void> {
    try {
        await ctx.resume();
    } catch {
        // resume() rejects while autoplay is blocked or closing; play()
        // retries on the next frame while still suspended.
    } finally {
        onDone();
    }
}

/**
 * Create a Web Audio API AudioContext audio sink with bounded jitter
 * scheduling, f32-planar copyTo conversion, pooled AudioBuffers and safe
 * maxChannelCount clamping.
 * @param scope - Injected browser scope.
 * @returns Frozen StreamAudioSink backed by AudioContext.
 */
export function createWebAudioSink(scope: StreamScope): StreamAudioSink {
    if (!isAudioContextCtor(scope.AudioContext)) {
        throw new Error('AudioContext unavailable');
    }

    const ctx = new scope.AudioContext({ latencyHint: 'interactive' });
    const active = new Set<StreamAudioBufferSourceNodeLike>();
    const copyOptions: StreamAudioDataCopyOptionsLike[] = [];
    const pool = createAudioBufferPool(ctx);
    let configuredChannels = 0;
    let destroyed = false;
    let dropped = 0;
    let nextPlayTime = 0;
    let resuming = false;
    const clearResuming = (): void => {
        resuming = false;
    };

    /**
     * Shared onended handler bound to this sink, receiving the ended source
     * node as `this`.
     */
    function onSourceEnded(this: StreamAudioBufferSourceNodeLike): void {
        active.delete(this);
        this.onended = null;
        pool.release(this.buffer);

        try {
            this.disconnect();
        } catch {
            // Ignore disconnect races after teardown.
        }
    }

    const play = (audioData: StreamAudioDataLike): void => {
        if (destroyed) {
            return;
        }

        if (ctx.state === 'suspended' && !resuming) {
            resuming = true;
            void resumeContext(ctx, clearResuming);
        }

        const channels = audioData.numberOfChannels;

        if (
            channels <= 0 ||
            audioData.numberOfFrames <= 0 ||
            audioData.sampleRate <= 0
        ) {
            dropped += 1;

            return;
        }

        if (channels !== configuredChannels) {
            configuredChannels = channels;
            syncDestinationChannels(ctx, copyOptions, channels);
        }

        const now = ctx.currentTime;

        if (
            active.size >= WEBAUDIO_MAX_ACTIVE_SOURCES ||
            nextPlayTime > now + WEBAUDIO_MAX_LEAD_SEC
        ) {
            dropped += 1;
            nextPlayTime = now + WEBAUDIO_TARGET_LEAD_SEC;

            return;
        }

        if (nextPlayTime < now + WEBAUDIO_MIN_LEAD_SEC) {
            nextPlayTime = now + WEBAUDIO_TARGET_LEAD_SEC;
        }

        const buffer = pool.acquire(
            channels,
            audioData.numberOfFrames,
            audioData.sampleRate
        );

        for (let ch = 0; ch < channels; ch += 1) {
            audioData.copyTo(
                buffer.getChannelData(ch),
                expectDefined(copyOptions[ch], 'copy')
            );
        }

        const source = ctx.createBufferSource();

        source.buffer = buffer;
        source.connect(ctx.destination);
        active.add(source);
        source.onended = onSourceEnded;
        source.start(nextPlayTime);
        nextPlayTime += buffer.duration;
    };

    return Object.freeze({
        destroy: (): void => {
            if (destroyed) {
                return;
            }

            destroyed = true;
            pool.clear();

            for (const source of [...active]) {
                releaseSource(source);
            }

            active.clear();
            void closeContext(ctx);
        },
        droppedCount: (): number => dropped,
        mode: 'webaudio',
        outputLatencyMs: (): number | null => readOutputLatencyMs(ctx),
        play
    });
}
