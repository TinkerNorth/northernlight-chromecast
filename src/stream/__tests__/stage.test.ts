// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createDomStreamStage, requireStreamStage } from '../stage';

beforeEach(() => {
    document.body.replaceChildren();
});

describe('requireStreamStage and createDomStreamStage', () => {
    test('throws when #streamStage is missing and returns it when present', () => {
        expect(() => requireStreamStage(document)).toThrow(
            'the page has no #streamStage element'
        );

        const stageEl = document.createElement('div');

        stageEl.id = 'streamStage';
        document.body.append(stageEl);

        expect(requireStreamStage(document)).toBe(stageEl);
    });

    test('mounts a canvas and hides once it is unmounted', () => {
        const stageEl = document.createElement('div');

        stageEl.id = 'streamStage';
        stageEl.hidden = true;
        document.body.append(stageEl);

        const stage = createDomStreamStage(document, stageEl);

        expect(Object.isFrozen(stage)).toBe(true);

        const canvas = stage.mountCanvas();

        expect(stageEl.hidden).toBe(false);
        expect(stageEl.children).toHaveLength(1);
        expect(stageEl.firstElementChild?.className).toBe('streamSurface');

        canvas.resize(1920, 1080);
        expect(canvas.getWidth()).toBe(1920);
        expect(canvas.getHeight()).toBe(1080);
        expect(canvas.getContext('2d')).toBeNull();

        canvas.unmount();
        expect(stageEl.hidden).toBe(true);
        expect(stageEl.children).toHaveLength(0);
    });

    test('never takes down an element through the handle of another', () => {
        const stageEl = document.createElement('div');

        stageEl.hidden = true;
        document.body.append(stageEl);

        const stage = createDomStreamStage(document, stageEl);
        const older = stage.mountVideo(false);
        const newer = stage.mountCanvas();

        older.unmount();
        older.unmount();
        expect([...stageEl.children].map(({ tagName }) => tagName)).toEqual([
            'CANVAS'
        ]);
        expect(stageEl.hidden).toBe(false);
        newer.unmount();
        expect(stageEl.childElementCount).toBe(0);
        expect(stageEl.hidden).toBe(true);
    });

    test('mounts video and feature-detects rVFC, playback quality and play rejections', async () => {
        const stageEl = document.createElement('div');

        stageEl.id = 'streamStage';
        stageEl.hidden = true;
        document.body.append(stageEl);

        const stage = createDomStreamStage(document, stageEl);
        const videoHandle = stage.mountVideo(true);
        const videoEl = stageEl.firstElementChild;

        expect(videoEl?.tagName).toBe('VIDEO');
        expect(videoHandle.hasRvfc()).toBe(false);
        expect(videoHandle.requestVideoFrameCallback(() => undefined)).toBe(0);
        expect(() => {
            videoHandle.cancelVideoFrameCallback(1);
        }).not.toThrow();
        expect(videoHandle.getPlaybackQuality()).toBeNull();

        const firstPicture = vi.fn<() => void>();

        videoHandle.onFirstPicture(firstPicture);
        expect(firstPicture).not.toHaveBeenCalled();
        videoEl?.dispatchEvent(new Event('loadeddata'));
        videoEl?.dispatchEvent(new Event('loadeddata'));
        expect(firstPicture).toHaveBeenCalledTimes(1);

        const pauseSpy = vi.fn<() => void>();
        const abortErr = Object.assign(new Error('load aborted'), {
            name: 'AbortError'
        });
        const autoplayErr = Object.assign(new Error('autoplay blocked'), {
            name: 'NotAllowedError'
        });
        const playSpy = vi
            .fn<() => Promise<void>>()
            .mockRejectedValueOnce(abortErr)
            .mockRejectedValueOnce(autoplayErr)
            .mockRejectedValueOnce(null)
            .mockResolvedValueOnce(undefined);

        if (videoEl !== null) {
            Reflect.set(videoEl, 'pause', pauseSpy);
            Reflect.set(videoEl, 'play', playSpy);
        }

        await expect(videoHandle.play()).resolves.toBeUndefined();
        await expect(videoHandle.play()).rejects.toThrow('autoplay blocked');
        await expect(videoHandle.play()).rejects.toBeNull();
        await expect(videoHandle.play()).resolves.toBeUndefined();
        videoHandle.pause();
        videoHandle.setSrcObject(null);
        expect(pauseSpy).toHaveBeenCalledTimes(1);

        const cancelRvfc = vi.fn<(id: number) => void>();
        const requestRvfc = vi
            .fn<() => unknown>()
            .mockReturnValueOnce(42)
            .mockReturnValueOnce('non-number');
        const getQuality = vi
            .fn<() => unknown>()
            .mockReturnValueOnce(null)
            .mockReturnValueOnce({
                droppedVideoFrames: 'bad',
                totalVideoFrames: 10
            })
            .mockReturnValueOnce({
                droppedVideoFrames: 2,
                totalVideoFrames: 120
            });

        if (videoEl !== null) {
            Reflect.set(videoEl, 'requestVideoFrameCallback', requestRvfc);
            Reflect.set(videoEl, 'cancelVideoFrameCallback', cancelRvfc);
            Reflect.set(videoEl, 'getVideoPlaybackQuality', getQuality);
        }

        expect(videoHandle.hasRvfc()).toBe(true);
        expect(videoHandle.requestVideoFrameCallback(() => undefined)).toBe(42);
        expect(videoHandle.requestVideoFrameCallback(() => undefined)).toBe(0);
        videoHandle.cancelVideoFrameCallback(42);
        expect(cancelRvfc).toHaveBeenCalledWith(42);

        expect(videoHandle.getPlaybackQuality()).toBeNull();
        expect(videoHandle.getPlaybackQuality()).toBeNull();
        expect(videoHandle.getPlaybackQuality()).toEqual({
            droppedVideoFrames: 2,
            totalVideoFrames: 120
        });
    });

    test('mounts hidden audio alongside an existing canvas, swallows play rejections, and unmounts alone', async () => {
        const stageEl = document.createElement('div');

        stageEl.id = 'streamStage';
        stageEl.hidden = true;
        document.body.append(stageEl);

        const stage = createDomStreamStage(document, stageEl);

        const canvas = stage.mountCanvas();
        const audioHandle = stage.mountAudio();
        const audioEl = stageEl.children[1];

        expect(Object.isFrozen(audioHandle)).toBe(true);
        expect(stageEl.children).toHaveLength(2);
        expect(stageEl.children[0]?.tagName).toBe('CANVAS');
        expect(audioEl?.tagName).toBe('AUDIO');
        expect(Reflect.get(audioEl ?? {}, 'autoplay')).toBe(true);
        expect(Reflect.get(audioEl ?? {}, 'hidden')).toBe(true);
        expect(Reflect.get(audioEl ?? {}, 'muted')).toBe(false);

        const pauseSpy = vi.fn<() => void>();
        const playSpy = vi
            .fn<() => Promise<void>>()
            .mockRejectedValueOnce(new Error('autoplay blocked'))
            .mockResolvedValueOnce(undefined);

        if (audioEl !== undefined) {
            Reflect.set(audioEl, 'pause', pauseSpy);
            Reflect.set(audioEl, 'play', playSpy);
        }

        await expect(audioHandle.play()).resolves.toBeUndefined();
        await expect(audioHandle.play()).resolves.toBeUndefined();
        audioHandle.pause();
        audioHandle.setSrcObject(null);
        expect(pauseSpy).toHaveBeenCalledTimes(1);

        audioHandle.unmount();
        expect(stageEl.children).toHaveLength(1);
        expect(stageEl.children[0]?.tagName).toBe('CANVAS');

        expect(stageEl.hidden).toBe(false);
        canvas.unmount();
        expect(stageEl.children).toHaveLength(0);
        expect(stageEl.hidden).toBe(true);
    });
});
