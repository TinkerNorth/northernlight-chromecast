import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

const configuredChromePath = process.env['PLAYWRIGHT_CHROME_PATH'];

if (
    configuredChromePath !== undefined &&
    configuredChromePath.length > 0 &&
    !existsSync(configuredChromePath)
) {
    throw new Error(
        `PLAYWRIGHT_CHROME_PATH does not exist: ${configuredChromePath}`
    );
}

const chromePath =
    configuredChromePath !== undefined && configuredChromePath.length > 0
        ? configuredChromePath
        : undefined;

/** Longest spec files, scheduled first so no worker trails at the end. */
const LONG_SPECS = [
    '**/probe.spec.ts',
    '**/receiver.hud.spec.ts',
    '**/receiver.pc-sender.spec.ts',
    '**/receiver.robustness.spec.ts'
];

const ciWorkers =
    process.env['CI'] !== undefined && process.env['CI'].length > 0
        ? 4
        : undefined;

export default defineConfig({
    fullyParallel: false,
    projects: [
        {
            name: 'long',
            testMatch: LONG_SPECS
        },
        {
            name: 'chromium',
            testIgnore: LONG_SPECS
        }
    ],
    reporter: 'list',
    testDir: './e2e',
    timeout: 30000,
    use: {
        browserName: 'chromium',
        headless: true,
        ...(chromePath !== undefined
            ? { launchOptions: { executablePath: chromePath } }
            : {}),
        screenshot: 'only-on-failure',
        trace: 'on-first-retry',
        viewport: { height: 720, width: 1280 }
    },
    ...(ciWorkers !== undefined ? { workers: ciWorkers } : {})
});
