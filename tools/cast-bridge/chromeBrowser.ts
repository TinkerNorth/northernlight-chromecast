import { chromium } from '@playwright/test';
import { CAF_SDK_URL, CAF_STUB } from '../../e2e/support/cafStub.ts';
import type { AppPage, OpenAppPage } from './appHost.ts';
import type { BrowserChoice } from './options.ts';
import { LINK_SCRIPT } from './pageLink.ts';

/** A TV starts streams without anyone touching it. */
const BROWSER_ARGS = ['--autoplay-policy=no-user-gesture-required'];

const HEADLESS_VIEWPORT = { height: 1080, width: 1920 };

/**
 * Make the function that opens the receiver in a desktop Chrome: a fresh
 * browser with an empty profile per launch, with the CAF stand-in served in
 * place of Google's script.
 * @param browser - Installed Google Chrome, or Playwright's Chromium.
 * @param headless - Whether to run without a window.
 * @returns Function the bridge calls on LAUNCH.
 */
export function createPageOpener(
    browser: BrowserChoice,
    headless: boolean
): OpenAppPage {
    return async (app: AppPage) => {
        const instance = await chromium.launch({
            args: BROWSER_ARGS,
            // The page decodes whatever a sender streams to it.
            chromiumSandbox: true,
            handleSIGHUP: false,
            handleSIGINT: false,
            handleSIGTERM: false,
            headless,
            ...(browser === 'chrome' ? { channel: 'chrome' } : {})
        });

        try {
            const page = await instance.newPage({
                viewport: headless ? HEADLESS_VIEWPORT : null
            });

            page.on('close', app.onClosed);
            page.on('crash', app.onClosed);
            page.on('pageerror', (error) => {
                app.log(`Receiver error: ${error.message}`);
            });
            page.on('console', (message) => {
                if (message.type() === 'error') {
                    app.log(`Receiver console: ${message.text()}`);
                }
            });
            await page.addInitScript((url) => {
                Reflect.set(window, '__bridgeSocketUrl', url);
            }, app.linkUrl);
            await page.route(CAF_SDK_URL, async (route) => {
                await route.fulfill({
                    body: `${CAF_STUB}\n${LINK_SCRIPT}`,
                    contentType: 'application/javascript'
                });
            });
            await page.goto(app.url);
        } catch (error) {
            await instance.close();
            throw error;
        }

        return async (): Promise<void> => {
            await instance.close();
        };
    };
}
