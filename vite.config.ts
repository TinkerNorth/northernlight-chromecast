import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
    defineConfig,
    type IndexHtmlTransformContext,
    type Plugin
} from 'vite';
import { pruneTokens } from './tools/design-tokens/pruneTokens.ts';
import { buildNotices } from './tools/notices/notices.ts';

const SCREEN_CSS = resolve(import.meta.dirname, 'src/css/screen.css');
/** License texts that go out with every build, by their name in dist/. */
const LICENSE_TEXTS = Object.entries({
    'COPYING.GPL3.txt': 'COPYING.GPL3',
    'COPYING.LGPL3.txt': 'COPYING.LGPL3',
    'LICENSE.txt': 'LICENSE.md'
});
/**
 * What both pages load at once, in one chunk: apart, these small modules cost
 * more in requests and gzip headers than they hold.
 */
const BOTH_PAGES_CHUNK = {
    name: 'screen',
    test: /\/(?:package\.json|src\/(?:domain\/report|probe\/(?:cancel|summary)|ui\/screen)\.ts)$/u
};
const CSP_META_RE =
    /(<meta\b[^>]*http-equiv="Content-Security-Policy"[^>]*content=")([^"]*)(")/i;

/**
 * Relaxes a Content Security Policy string for Vite's local dev server by
 * permitting inline dev styles and the localhost HMR WebSocket.
 * @param policy - Strict production CSP directive list.
 * @returns Relaxed CSP directive list for local development.
 */
function relaxProbeDevCsp(policy: string): string {
    const directives = policy
        .split(';')
        .map((directive: string): string => directive.trim())
        .filter((directive: string): boolean => directive.length > 0);
    const hasConnectSrc = directives.some((directive: string): boolean =>
        directive.startsWith('connect-src ')
    );
    const updated = directives.map((directive: string): string => {
        if (directive.startsWith('style-src ')) {
            return directive.includes("'unsafe-inline'")
                ? directive
                : `${directive} 'unsafe-inline'`;
        }

        if (directive.startsWith('connect-src ')) {
            return directive.includes('ws://localhost:*')
                ? directive
                : `${directive} ws://localhost:*`;
        }

        return directive;
    });

    if (!hasConnectSrc) {
        updated.push("connect-src 'self' ws://localhost:*");
    }

    return updated.join('; ');
}

/**
 * Creates a serve-only Vite plugin that relaxes probe.html's strict CSP during
 * `npm start` for Vite's injected dev CSS and HMR socket, while leaving
 * production builds untouched.
 * @returns Serve-only Vite plugin.
 */
function probeDevCspPlugin(): Plugin {
    return {
        apply: 'serve',
        name: 'probe-dev-csp',
        transformIndexHtml(
            html: string,
            ctx: IndexHtmlTransformContext
        ): string {
            if (!ctx.path.endsWith('/probe.html')) {
                return html;
            }

            return html.replace(
                CSP_META_RE,
                (
                    _match: string,
                    prefix: string,
                    policy: string,
                    suffix: string
                ): string => `${prefix}${relaxProbeDevCsp(policy)}${suffix}`
            );
        }
    };
}

/**
 * Creates a Vite plugin that ships only the design tokens screen.css reads.
 * src/css/dish-tokens.css stays the design system's file, byte for byte.
 * @returns Vite plugin.
 */
function designTokensPlugin(): Plugin {
    return {
        enforce: 'pre',
        name: 'design-tokens',
        transform(code: string, id: string): string | null {
            if (!id.endsWith('/dish-tokens.css')) {
                return null;
            }

            this.addWatchFile(SCREEN_CSS);

            return pruneTokens(code, readFileSync(SCREEN_CSS, 'utf8'));
        }
    };
}

/**
 * Creates a build-only Vite plugin that puts the license texts and the notices
 * beside the pages. No page refers to them.
 * @returns Build-only Vite plugin.
 */
function noticesPlugin(): Plugin {
    const read = (path: string): Buffer =>
        readFileSync(resolve(import.meta.dirname, path));

    return {
        apply: 'build',
        generateBundle(): void {
            for (const [fileName, path] of LICENSE_TEXTS) {
                this.emitFile({ fileName, source: read(path), type: 'asset' });
            }

            this.emitFile({
                fileName: 'NOTICES.txt',
                source: buildNotices(
                    read('package.json').toString('utf8'),
                    read('src/css/dish-tokens.css').toString('utf8')
                ),
                type: 'asset'
            });
        },
        name: 'notices'
    };
}

export default defineConfig({
    base: './',
    build: {
        assetsInlineLimit: 1024,
        cssTarget: 'chrome90',
        emptyOutDir: true,
        modulePreload: { polyfill: false },
        outDir: '../dist',
        rolldownOptions: {
            input: {
                index: resolve(import.meta.dirname, 'src/index.html'),
                probe: resolve(import.meta.dirname, 'src/probe.html')
            },
            output: {
                codeSplitting: { groups: [BOTH_PAGES_CHUNK] }
            }
        },
        target: 'chrome90'
    },
    cacheDir: '../node_modules/.vite',
    plugins: [designTokensPlugin(), noticesPlugin(), probeDevCspPlugin()],
    root: 'src',
    server: {
        port: 9000
    }
});
