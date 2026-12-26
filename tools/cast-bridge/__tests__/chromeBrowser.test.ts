import { chromium } from '@playwright/test';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createPageOpener } from '../chromeBrowser.ts';

afterEach(() => {
    vi.restoreAllMocks();
});

describe('browser of the bridge', () => {
    test('always runs in its sandbox', async () => {
        const launch = vi
            .spyOn(chromium, 'launch')
            .mockRejectedValue(new Error('not now'));

        await expect(
            createPageOpener(
                'chromium',
                true
            )({
                linkUrl: 'ws://127.0.0.1:1/link/x',
                log: vi.fn<(text: string) => void>(),
                onClosed: vi.fn<() => void>(),
                url: 'http://127.0.0.1:1/index.html'
            })
        ).rejects.toThrow('not now');
        expect(launch.mock.calls[0]?.[0]?.chromiumSandbox).toBe(true);
    });
});
