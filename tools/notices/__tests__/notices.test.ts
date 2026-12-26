import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { buildNotices, readTokenNotice } from '../notices.ts';

const ROOT = resolve(import.meta.dirname, '../../..');
const HEADER = [
    '/* SPDX-License-Identifier: LGPL-3.0-or-later */',
    '/* Copyright (C) 2026 Example. */'
];

/**
 * Read a file of the repository.
 * @param path - Path from its root.
 * @returns Text.
 */
function read(path: string): string {
    return readFileSync(resolve(ROOT, path), 'utf8');
}

describe('license texts', () => {
    test.each([
        [
            'COPYING.GPL3',
            '3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986'
        ],
        [
            'COPYING.LGPL3',
            'e3a994d82e644b03a792a930f574002658412f62407f5fee083f2555c5f23118'
        ]
    ])(
        'keeps %s exactly as the Free Software Foundation wrote it',
        (path, hash) => {
            expect(
                createHash('sha256')
                    .update(readFileSync(resolve(ROOT, path)))
                    .digest('hex')
            ).toBe(hash);
        }
    );
});

describe('token notice', () => {
    test('is the license and copyright lines of the header, as they stand', () => {
        expect(
            readTokenNotice(
                [...HEADER, '/* Generated. */', ':root {}'].join('\n')
            )
        ).toEqual([
            'SPDX-License-Identifier: LGPL-3.0-or-later',
            'Copyright (C) 2026 Example.'
        ]);
        expect(
            readTokenNotice(
                [
                    '/*',
                    ' * SPDX-FileCopyrightText: 2026 A',
                    ' * SPDX-FileCopyrightText: 2027 B',
                    ' * SPDX-License-Identifier: X',
                    ' */'
                ].join('\r\n')
            )
        ).toEqual([
            'SPDX-FileCopyrightText: 2026 A',
            'SPDX-FileCopyrightText: 2027 B',
            'SPDX-License-Identifier: X'
        ]);
    });

    test.each([
        ['license', HEADER.slice(1)],
        ['license', ['/* SPDX-License-Identifier: */', ...HEADER.slice(1)]],
        ['copyright', HEADER.slice(0, 1)],
        ['license', []],
        ['license', [':root {}', ...HEADER]]
    ])('is refused when the header has no %s line: %j', (missing, lines) => {
        expect(() =>
            readTokenNotice([...lines, ':root {}'].join('\n'))
        ).toThrow(
            `src/css/dish-tokens.css has no ${missing} line in its header`
        );
    });
});

describe('notices', () => {
    test('take the project from package.json and the token lines from the file', () => {
        const text = buildNotices(
            JSON.stringify({
                description: 'What it is',
                license: 'GPL-2.0-or-later',
                name: 'some-name',
                repository: { url: 'git+https://example.com/a/b.git' },
                version: '1.2.3'
            }),
            HEADER.join('\n')
        );

        for (const line of [
            'some-name 1.2.3',
            'What it is',
            'License: GPL-2.0-or-later (LICENSE.txt)',
            'Source: https://example.com/a/b',
            '    SPDX-License-Identifier: LGPL-3.0-or-later',
            '    Copyright (C) 2026 Example.'
        ]) {
            expect(text.split('\n')).toContain(line);
        }
    });

    test('are refused when package.json leaves something out', () => {
        expect(() => buildNotices('{}', HEADER.join('\n'))).toThrow(
            'package.json has no name'
        );
        expect(() => buildNotices('null', HEADER.join('\n'))).toThrow(
            'package.json has no name'
        );
    });

    test('say how the licenses combine in the words of THIRD_PARTY.md, about the licenses there are', () => {
        const tokens = read('src/css/dish-tokens.css');
        const manifest = read('package.json');
        const sentence =
            read('THIRD_PARTY.md')
                .split('\n')
                .find((line) => line.startsWith('That file is ')) ??
            expect.fail('no such sentence');
        const licenses = [tokens, manifest].map(
            (text) =>
                /(?:SPDX-License-Identifier: |"license": ")([\w.-]+)/u.exec(
                    text
                )?.[1] ?? expect.fail('no license')
        );

        expect(buildNotices(manifest, tokens).split('\n')).toContain(sentence);

        for (const license of licenses) {
            expect(sentence).toContain(license);
        }
    });
});
