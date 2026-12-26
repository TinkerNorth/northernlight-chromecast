import type {
    StreamAudioHandle,
    StreamCanvasHandle,
    StreamStagePort,
    StreamVideoHandle,
    VideoFrameMetadataLike,
    VideoPlaybackQualityLike
} from './types';

/**
 * Read a numeric property from an unknown playback quality object.
 * @param quality - Value returned by getVideoPlaybackQuality().
 * @param key - Field name.
 * @returns Finite number or null.
 */
function readQualityField(quality: object, key: string): number | null {
    const value: unknown = Reflect.get(quality, key);

    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Tell whether a play() rejection is an AbortError caused by intentional
 * teardown or a superseding media load.
 * @param error - Value caught from HTMLMediaElement.play().
 * @returns True when error is an AbortError.
 */
function isAbortError(error: unknown): boolean {
    return (
        typeof error === 'object' &&
        error !== null &&
        Reflect.get(error, 'name') === 'AbortError'
    );
}

/**
 * Wrap an HTMLVideoElement in a Chrome 90 safe StreamVideoHandle that
 * feature-detects requestVideoFrameCallback and getVideoPlaybackQuality.
 * @param video - Mounted HTMLVideoElement.
 * @param unmount - Takes the element off the stage.
 * @returns Frozen StreamVideoHandle.
 */
function wrapVideoElement(
    video: HTMLVideoElement,
    unmount: () => void
): StreamVideoHandle {
    const readRvfc = (): unknown =>
        Reflect.get(video, 'requestVideoFrameCallback');
    const readCancelRvfc = (): unknown =>
        Reflect.get(video, 'cancelVideoFrameCallback');
    const readQualityFn = (): unknown =>
        Reflect.get(video, 'getVideoPlaybackQuality');

    return Object.freeze({
        cancelVideoFrameCallback: (handle: number): void => {
            const cancel = readCancelRvfc();

            if (typeof cancel === 'function') {
                Reflect.apply(cancel, video, [handle]);
            }
        },
        getPlaybackQuality: (): VideoPlaybackQualityLike | null => {
            const getter = readQualityFn();

            if (typeof getter !== 'function') {
                return null;
            }

            const quality: unknown = Reflect.apply(getter, video, []);

            if (typeof quality !== 'object' || quality === null) {
                return null;
            }

            const total = readQualityField(quality, 'totalVideoFrames');
            const dropped = readQualityField(quality, 'droppedVideoFrames');

            if (total === null || dropped === null) {
                return null;
            }

            return Object.freeze({
                droppedVideoFrames: dropped,
                totalVideoFrames: total
            });
        },
        hasRvfc: (): boolean => typeof readRvfc() === 'function',
        onFirstPicture: (listener: () => void): void => {
            video.addEventListener('loadeddata', listener, { once: true });
        },
        pause: (): void => {
            video.pause();
        },
        play: async (): Promise<void> => {
            try {
                await video.play();
            } catch (error) {
                if (!isAbortError(error)) {
                    throw error;
                }
            }
        },
        requestVideoFrameCallback: (
            onFrame: (now: number, metadata: VideoFrameMetadataLike) => void
        ): number => {
            const request = readRvfc();

            if (typeof request !== 'function') {
                return 0;
            }

            const handle: unknown = Reflect.apply(request, video, [onFrame]);

            return typeof handle === 'number' ? handle : 0;
        },
        setSrcObject: (stream: unknown): void => {
            Reflect.set(video, 'srcObject', stream);
        },
        unmount
    });
}

/**
 * Wrap an HTMLAudioElement in a minimal frozen StreamAudioHandle.
 * @param audio - Mounted hidden HTMLAudioElement.
 * @param unmount - Takes the element off the stage.
 * @returns Frozen StreamAudioHandle.
 */
function wrapAudioElement(
    audio: HTMLAudioElement,
    unmount: () => void
): StreamAudioHandle {
    return Object.freeze({
        pause: (): void => {
            audio.pause();
        },
        play: async (): Promise<void> => {
            try {
                await audio.play();
            } catch {
                // play() rejects on autoplay policy or when srcObject is
                // cleared during teardown; the autoplay attribute retries.
            }
        },
        setSrcObject: (stream: unknown): void => {
            Reflect.set(audio, 'srcObject', stream);
        },
        unmount
    });
}

/**
 * Wrap an HTMLCanvasElement in a minimal frozen StreamCanvasHandle.
 * @param canvas - Mounted HTMLCanvasElement.
 * @param unmount - Takes the element off the stage.
 * @returns Frozen StreamCanvasHandle.
 */
function wrapCanvasElement(
    canvas: HTMLCanvasElement,
    unmount: () => void
): StreamCanvasHandle {
    return Object.freeze({
        getContext: (contextId: string, options?: object): unknown =>
            canvas.getContext(contextId, options),
        getHeight: (): number => canvas.height,
        getWidth: (): number => canvas.width,
        resize: (width: number, height: number): void => {
            canvas.width = width;
            canvas.height = height;
        },
        unmount
    });
}

/**
 * Find the #streamStage element that mounts fullscreen video or canvas surfaces.
 * @param doc - Page document.
 * @returns The #streamStage HTMLElement.
 */
export function requireStreamStage(doc: Document): HTMLElement {
    const stage = doc.getElementById('streamStage');

    if (stage === null) {
        throw new Error('the page has no #streamStage element');
    }

    return stage;
}

/**
 * Create a DOM-backed StreamStagePort that mounts fresh elements per stream
 * session. Two sessions can overlap for a moment, so a mount never takes
 * another element down and a handle unmounts only its own; the container
 * hides once it is empty.
 * @param doc - Page document.
 * @param stage - Fullscreen stage container element.
 * @returns Frozen StreamStagePort.
 */
export function createDomStreamStage(
    doc: Document,
    stage: HTMLElement
): StreamStagePort {
    const mount = (element: HTMLElement): (() => void) => {
        stage.append(element);
        stage.hidden = false;

        return (): void => {
            element.remove();
            stage.hidden = stage.childElementCount === 0;
        };
    };

    return Object.freeze({
        mountAudio: (): StreamAudioHandle => {
            const audio = doc.createElement('audio');

            audio.autoplay = true;
            audio.hidden = true;
            audio.muted = false;

            return wrapAudioElement(audio, mount(audio));
        },
        mountCanvas: (): StreamCanvasHandle => {
            const canvas = doc.createElement('canvas');

            canvas.className = 'streamSurface';

            return wrapCanvasElement(canvas, mount(canvas));
        },
        mountVideo: (muted: boolean): StreamVideoHandle => {
            const video = doc.createElement('video');

            video.autoplay = true;
            video.className = 'streamSurface';
            video.muted = muted;
            video.playsInline = true;

            return wrapVideoElement(video, mount(video));
        }
    });
}
