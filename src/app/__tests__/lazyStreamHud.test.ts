import { describe, expect, test } from 'vitest';
import type { CaptureStrategy } from '../../domain/protocol';
import { createLazyStreamHud } from '../lazyStreamHud';
import type { HudMode, StreamHudPort } from '../streamHud';
import * as streamParts from '../streamParts';
import { flush } from './receiver.helpers';

interface RecordingHud {
    readonly hud: StreamHudPort;
    readonly starts: {
        readonly captureStrategy: CaptureStrategy | null;
        readonly isCurrent: () => boolean;
        readonly mode: HudMode;
    }[];
    readonly stops: () => number;
}

/**
 * Create a HUD that records how it was started and stopped.
 * @returns The recording HUD and its inspection handles.
 */
function createRecordingHud(): RecordingHud {
    const starts: {
        readonly captureStrategy: CaptureStrategy | null;
        readonly isCurrent: () => boolean;
        readonly mode: HudMode;
    }[] = [];
    let stops = 0;

    return {
        hud: {
            start: (mode, isCurrent, captureStrategy = null): void => {
                starts.push({ captureStrategy, isCurrent, mode });
            },
            stop: (): void => {
                stops += 1;
            }
        },
        starts,
        stops: (): number => stops
    };
}

describe('createLazyStreamHud', () => {
    test('loads the HUD on the first start, starts it once loaded and loads it only once', async () => {
        const recording = createRecordingHud();
        const isCurrent = (): boolean => true;
        let loads = 0;
        const hud = createLazyStreamHud(async () => {
            loads += 1;

            return Promise.resolve(recording.hud);
        });

        expect(Object.isFrozen(hud)).toBe(true);
        expect(loads).toBe(0);

        hud.start('pinned', isCurrent, 'virtual');
        expect(recording.starts).toEqual([]);

        await flush();
        expect(loads).toBe(1);
        expect(recording.starts).toEqual([
            { captureStrategy: 'virtual', isCurrent, mode: 'pinned' }
        ]);

        hud.start('intro', isCurrent, 'mirror');
        expect(loads).toBe(1);
        expect(recording.starts).toHaveLength(2);
        expect(recording.starts[1]?.mode).toBe('intro');
        expect(recording.starts[1]?.captureStrategy).toBe('mirror');
    });

    test('stopping before the load only cancels the pending start, and stops the HUD once it is loaded', async () => {
        const recording = createRecordingHud();
        const hud = createLazyStreamHud(async () =>
            Promise.resolve(recording.hud)
        );

        hud.stop();
        expect(recording.stops()).toBe(0);

        hud.start('pinned', () => true);
        hud.stop();
        await flush();
        expect(recording.starts).toEqual([]);
        expect(recording.stops()).toBe(0);

        hud.stop();
        expect(recording.stops()).toBe(1);
    });

    test('a later start supersedes one still waiting for the load', async () => {
        const recording = createRecordingHud();
        const hud = createLazyStreamHud(async () =>
            Promise.resolve(recording.hud)
        );

        hud.start('intro', () => false);
        hud.start('pinned', () => true);
        await flush();

        expect(recording.starts.map((start) => start.mode)).toEqual(['pinned']);
        expect(recording.starts[0]?.isCurrent()).toBe(true);
    });

    test('a failed load leaves the stream without a HUD and the next start tries again', async () => {
        const recording = createRecordingHud();
        let attempts = 0;
        const hud = createLazyStreamHud(async () => {
            attempts += 1;

            return attempts === 1
                ? Promise.reject(new Error('chunk failed'))
                : Promise.resolve(recording.hud);
        });

        hud.start('pinned', () => true);
        await flush();
        expect(recording.starts).toEqual([]);

        hud.start('pinned', () => true);
        await flush();
        expect(attempts).toBe(2);
        expect(recording.starts).toHaveLength(1);
    });
});

describe('the stream bundle', () => {
    test('exposes exactly the stream engine, the HUD and its renderer', () => {
        expect(Object.keys(streamParts).sort()).toEqual([
            'createOverlayRenderer',
            'createStreamEngine',
            'createStreamHud'
        ]);
        expect(typeof streamParts.createStreamEngine).toBe('function');
        expect(typeof streamParts.createStreamHud).toBe('function');
        expect(typeof streamParts.createOverlayRenderer).toBe('function');
    });
});
