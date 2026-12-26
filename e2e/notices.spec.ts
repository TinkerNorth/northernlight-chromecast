import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { DIST_DIR } from './support/server';

/** License texts in the build, and the file of the repository each one is. */
const TEXTS = {
    'COPYING.GPL3.txt': 'COPYING.GPL3',
    'COPYING.LGPL3.txt': 'COPYING.LGPL3',
    'LICENSE.txt': 'LICENSE.md'
};
const NOTICES = 'NOTICES.txt';

test('ships the pages, their assets and the four license files, and nothing else', () => {
    expect(readdirSync(DIST_DIR).sort()).toEqual(
        [
            'CNAME',
            'assets',
            'index.html',
            'probe.html',
            NOTICES,
            ...Object.keys(TEXTS)
        ].sort()
    );
});

for (const [built, source] of Object.entries(TEXTS)) {
    test(`ships ${source} byte for byte as ${built}`, () => {
        expect(
            readFileSync(join(DIST_DIR, built)).equals(
                readFileSync(resolve(process.cwd(), source))
            )
        ).toBe(true);
    });
}

test('names the source and the token file with its own license and copyright lines', () => {
    const notices = readFileSync(join(DIST_DIR, NOTICES), 'utf8');
    const header = readFileSync(
        resolve(process.cwd(), 'src/css/dish-tokens.css'),
        'utf8'
    )
        .split('\n')
        .slice(0, 2)
        .map((line) => line.replace(/^\/\* (.*) \*\/$/u, '$1'));

    expect(header[0]).toContain('SPDX-License-Identifier');
    expect(header[1]).toContain('Copyright');

    for (const line of header) {
        expect(notices).toContain(line);
    }

    for (const text of [
        'https://github.com/TinkerNorth/dish-chromecast',
        ...Object.keys(TEXTS)
    ]) {
        expect(notices).toContain(text);
    }
});

test('refers to none of the license files from a page, a script or a stylesheet', () => {
    const shipped = [
        'index.html',
        'probe.html',
        ...readdirSync(join(DIST_DIR, 'assets')).map((name) => `assets/${name}`)
    ];

    for (const path of shipped) {
        expect(readFileSync(join(DIST_DIR, path), 'utf8'), path).not.toMatch(
            /NOTICES|COPYING|LICENSE\.txt/u
        );
    }
});
