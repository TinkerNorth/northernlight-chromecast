import {
    closeMstgWriter,
    isAudioMstgCtor,
    isMediaStreamCtor,
    isMstgWriterSaturated
} from './guards';
import type {
    StreamAudioDataLike,
    StreamAudioSink,
    StreamScope,
    StreamStagePort
} from './types';

const MSTG_MAX_LEAD_MS = 45;
const MSTG_UNDERFLOW_RESET_MS = 40;

interface MstgPacingState {
    playOriginMs: number | null;
    writtenDurationMs: number;
}

/**
 * Compute the playback duration of an AudioData frame in milliseconds,
 * preferring its duration and falling back to frames / sampleRate.
 * @param audioData - Decoded AudioData.
 * @returns Frame duration in milliseconds, or 0 when unknown.
 */
function audioFrameDurationMs(audioData: StreamAudioDataLike): number {
    const rawDurationUs = audioData.duration;

    if (Number.isFinite(rawDurationUs) && rawDurationUs > 0) {
        return rawDurationUs / 1000;
    }

    if (audioData.sampleRate > 0 && audioData.numberOfFrames > 0) {
        return (audioData.numberOfFrames / audioData.sampleRate) * 1000;
    }

    return 0;
}

/**
 * Admit a frame against the wall-clock pacing budget: re-anchor after an
 * underflow gap and refuse frames that would lead real time by too much.
 * @param pacing - Mutable pacing state.
 * @param nowMs - Current client time in milliseconds.
 * @param frameDurMs - Frame duration in milliseconds.
 * @returns True when the frame was admitted and accounted for.
 */
function admitPacedFrame(
    pacing: MstgPacingState,
    nowMs: number,
    frameDurMs: number
): boolean {
    if (pacing.playOriginMs === null) {
        pacing.playOriginMs = nowMs;
        pacing.writtenDurationMs = 0;
    } else {
        const elapsedMs = Math.max(0, nowMs - pacing.playOriginMs);

        if (pacing.writtenDurationMs < elapsedMs - MSTG_UNDERFLOW_RESET_MS) {
            pacing.playOriginMs = nowMs;
            pacing.writtenDurationMs = 0;
        } else if (
            pacing.writtenDurationMs + frameDurMs >
            elapsedMs + MSTG_MAX_LEAD_MS
        ) {
            return false;
        }
    }

    pacing.writtenDurationMs += frameDurMs;

    return true;
}

/**
 * Create a MediaStreamTrackGenerator audio sink feeding a hidden audio element
 * so multichannel PCM bypasses AudioContext.destination.maxChannelCount.
 * @param scope - Injected browser scope.
 * @param stage - Stage container port.
 * @returns Frozen StreamAudioSink backed by MSTG.
 */
export function createMstgAudioSink(
    scope: StreamScope,
    stage: StreamStagePort
): StreamAudioSink {
    if (
        !isAudioMstgCtor(scope.MediaStreamTrackGenerator) ||
        !isMediaStreamCtor(scope.MediaStream)
    ) {
        throw new Error('Audio MediaStreamTrackGenerator unavailable');
    }

    const generator = new scope.MediaStreamTrackGenerator({ kind: 'audio' });
    const writer = generator.writable.getWriter();
    const stream = new scope.MediaStream([generator]);
    const audioEl = stage.mountAudio();
    const pacing: MstgPacingState = {
        playOriginMs: null,
        writtenDurationMs: 0
    };

    audioEl.setSrcObject(stream);
    void audioEl.play();

    let destroyed = false;
    let dropped = 0;
    let inFlightWrites = 0;

    const writeAudioData = async (
        clone: StreamAudioDataLike
    ): Promise<void> => {
        try {
            await writer.write(clone);
        } catch {
            clone.close();
            dropped += 1;
        } finally {
            inFlightWrites -= 1;
        }
    };

    return Object.freeze({
        destroy: (): void => {
            if (destroyed) {
                return;
            }

            destroyed = true;
            void closeMstgWriter(writer);
            generator.stop();
            audioEl.pause();
            audioEl.setSrcObject(null);
            audioEl.unmount();
        },
        droppedCount: (): number => dropped,
        mode: 'mstg',
        outputLatencyMs: (): number | null => null,
        play: (audioData: StreamAudioDataLike): void => {
            if (destroyed) {
                return;
            }

            if (
                isMstgWriterSaturated(writer, inFlightWrites) ||
                !admitPacedFrame(
                    pacing,
                    scope.performance.now(),
                    audioFrameDurationMs(audioData)
                )
            ) {
                dropped += 1;

                return;
            }

            const clone = audioData.clone();

            inFlightWrites += 1;
            void writeAudioData(clone);
        }
    });
}
