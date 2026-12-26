import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';

const MIME_TYPES: Readonly<Record<string, string>> = {
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8'
};

export type DistFile =
    | {
          readonly body: Uint8Array;
          readonly contentType: string;
          readonly status: 200;
      }
    | { readonly status: 403 | 404 };

/**
 * Verify that the built dist directory and both HTML entry points exist.
 * @param distDir - Absolute path of dist.
 */
export function assertBuiltDistExists(distDir: string): void {
    const requiredPaths = [
        distDir,
        join(distDir, 'index.html'),
        join(distDir, 'probe.html')
    ];

    for (const requiredPath of requiredPaths) {
        if (!existsSync(requiredPath)) {
            throw new Error(
                `Built artifact missing at ${requiredPath}; run "npm run build" first.`
            );
        }
    }
}

/**
 * Read one built file.
 * @param distDir - Absolute path of dist.
 * @param pathname - Path of the request URL.
 * @returns The file, or the HTTP status that says why there is none.
 */
export function readDistFile(distDir: string, pathname: string): DistFile {
    const path = normalize(join(distDir, pathname));

    if (path !== distDir && !path.startsWith(`${distDir}${sep}`)) {
        return { status: 403 };
    }

    try {
        return {
            body: readFileSync(path),
            contentType:
                MIME_TYPES[extname(path)] ?? 'application/octet-stream',
            status: 200
        };
    } catch {
        return { status: 404 };
    }
}
