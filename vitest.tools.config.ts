import { defineConfig } from 'vitest/config';

export default defineConfig({
    root: 'tools',
    test: {
        coverage: {
            exclude: [
                '**/__tests__/**',
                'cast-bridge/chromeBrowser.ts',
                'cast-bridge/main.ts'
            ],
            include: ['**/*.ts'],
            provider: 'v8',
            reporter: ['text', 'lcov', 'json-summary'],
            reportsDirectory: '../coverage/tools',
            thresholds: {
                branches: 100,
                functions: 100,
                lines: 100,
                statements: 100
            }
        },
        // Real sockets, TLS and openssl: a slow computer is no failure.
        hookTimeout: 60_000,
        testTimeout: 60_000
    }
});
