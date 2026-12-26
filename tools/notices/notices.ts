const HEADER = /^(?:\s*\/\*[\s\S]*?\*\/)+/u;
const LICENSE_LINE = /^SPDX-License-Identifier:\s*\S/u;
const COPYRIGHT_LINE = /^(?:Copyright|SPDX-FileCopyrightText:)\s*\S/u;

/** The sentence of THIRD_PARTY.md; a test keeps the two the same. */
const COMBINATION =
    'That file is LGPL-3.0-or-later and this project is GPL-2.0-or-later; the two go together under version 3 of the GPL or later, so a build that contains the file is distributed on those terms.';

/**
 * Read who holds the design tokens and on what terms from their file.
 * @param tokensCss - The design system's dish-tokens.css.
 * @returns The license and copyright lines of its header, in order.
 */
export function readTokenNotice(tokensCss: string): readonly string[] {
    const lines = (HEADER.exec(tokensCss)?.[0] ?? '')
        .split(/\r?\n|\*\//u)
        .map((line) => line.replace(/^\s*(?:\/\*)?[\s*]*/u, '').trimEnd());

    for (const [name, pattern] of [
        ['license', LICENSE_LINE],
        ['copyright', COPYRIGHT_LINE]
    ] as const) {
        if (!lines.some((line) => pattern.test(line))) {
            throw new Error(
                `src/css/dish-tokens.css has no ${name} line in its header, and the build may not ship it without one`
            );
        }
    }

    return lines.filter(
        (line) => LICENSE_LINE.test(line) || COPYRIGHT_LINE.test(line)
    );
}

/**
 * Read a text of package.json that the notices cannot do without.
 * @param value - Object it is a field of.
 * @param field - Name of the field.
 * @returns The text.
 */
function requireText(value: unknown, field: string): string {
    const text: unknown = Reflect.get(Object(value), field);

    if (typeof text !== 'string' || text === '') {
        throw new Error(`package.json has no ${field}`);
    }

    return text;
}

/**
 * Write the notices that go out with every build.
 * @param packageJson - Text of package.json.
 * @param tokensCss - The design system's dish-tokens.css.
 * @returns Plain text.
 */
export function buildNotices(packageJson: string, tokensCss: string): string {
    const manifest: unknown = JSON.parse(packageJson);
    const name = requireText(manifest, 'name');
    const source = requireText(
        Reflect.get(Object(manifest), 'repository'),
        'url'
    ).replace(/^git\+|\.git$/gu, '');

    return [
        `${name} ${requireText(manifest, 'version')}`,
        requireText(manifest, 'description'),
        '',
        `License: ${requireText(manifest, 'license')} (LICENSE.txt)`,
        `Source: ${source}`,
        '',
        'The colours come from the Dish design tokens, src/css/dish-tokens.css in the source:',
        '',
        ...readTokenNotice(tokensCss).map((line) => `    ${line}`),
        '',
        COMBINATION,
        '',
        'The texts of version 3 are in COPYING.GPL3.txt and COPYING.LGPL3.txt.',
        ''
    ].join('\n');
}
