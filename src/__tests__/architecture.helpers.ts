import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import * as ts from 'typescript';

export const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

export const MAX_CASTOS_SHADOW_BLUR_PX = 24;

const COMPOSITOR_ONLY_PROPERTIES: ReadonlySet<string> = new Set([
    'opacity',
    'transform'
]);

const CSS_LENGTH_TOKEN = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:px|em|rem|vh|vw)?$/u;

/**
 * Read a repository file as UTF-8 text with line endings normalised to LF.
 * @param relPath - Path relative to the repository root.
 * @returns File text.
 */
export function readRepoFile(relPath: string): string {
    return readFileSync(join(REPO_ROOT, relPath), 'utf8').replace(
        /\r\n/gu,
        '\n'
    );
}

/**
 * Recursively list repository-relative POSIX file paths below a directory.
 * @param relDir - Directory relative to the repository root.
 * @param keep - Predicate on the repository-relative path.
 * @returns Sorted matching paths.
 */
export function listRepoFiles(
    relDir: string,
    keep: (relPath: string) => boolean
): readonly string[] {
    const absolute = join(REPO_ROOT, relDir);
    const entries = readdirSync(absolute, {
        recursive: true,
        withFileTypes: true
    });

    return entries
        .filter((entry) => entry.isFile())
        .map((entry) =>
            relative(REPO_ROOT, join(entry.parentPath, entry.name))
                .split(sep)
                .join('/')
        )
        .filter(keep)
        .sort();
}

/**
 * List repository root files (not directories, not recursive).
 * @param keep - Predicate on the file name.
 * @returns Sorted matching file names.
 */
export function listRootFiles(
    keep: (name: string) => boolean
): readonly string[] {
    return readdirSync(REPO_ROOT, { withFileTypes: true })
        .filter((entry) => entry.isFile() && keep(entry.name))
        .map((entry) => entry.name)
        .sort();
}

/**
 * Extract the Content-Security-Policy meta content of an HTML document as a
 * directive map.
 * @param html - HTML document text.
 * @returns Map of directive name to its source list, or null without a CSP meta.
 */
export function parseCspMeta(
    html: string
): ReadonlyMap<string, readonly string[]> | null {
    const match =
        /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/iu.exec(
            html
        );
    const policy = match?.[1];

    if (policy === undefined) {
        return null;
    }

    const directives = new Map<string, readonly string[]>();

    for (const raw of policy.split(';')) {
        const [name, ...sources] = raw.trim().split(/\s+/u);

        if (name !== undefined && name.length > 0) {
            directives.set(name, Object.freeze(sources));
        }
    }

    return directives;
}

/**
 * List every script element of an HTML document with its attributes text.
 * @param html - HTML document text.
 * @returns Attribute strings of each opening script tag.
 */
export function listScriptTags(html: string): readonly string[] {
    return [...html.matchAll(/<script\b([^>]*)>/giu)].map(
        (match) => match[1] ?? ''
    );
}

/**
 * Remove CSS block comments.
 * @param css - Stylesheet text.
 * @returns Stylesheet text without comments.
 */
function stripCssComments(css: string): string {
    return css.replace(/\/\*[\s\S]*?\*\//gu, '');
}

/**
 * Parse a CSS length token into pixels, treating non-px non-zero lengths as
 * unbounded so they are reported.
 * @param token - CSS length token such as 12px or 0.
 * @returns Pixel value.
 */
function lengthToPx(token: string): number {
    const value = Number.parseFloat(token);

    if (value === 0) {
        return 0;
    }

    return token.endsWith('px') ? value : Number.POSITIVE_INFINITY;
}

/**
 * Split a comma-separated CSS value at top level, ignoring commas inside
 * function parentheses.
 * @param value - CSS declaration value.
 * @returns Top-level layers.
 */
function splitTopLevel(value: string): readonly string[] {
    const layers: string[] = [];
    let depth = 0;
    let current = '';

    for (const char of value) {
        if (char === '(') {
            depth += 1;
        } else if (char === ')') {
            depth -= 1;
        }

        if (char === ',' && depth === 0) {
            layers.push(current.trim());
            current = '';
        } else {
            current += char;
        }
    }

    layers.push(current.trim());

    return layers.filter((layer) => layer.length > 0);
}

/**
 * Report box-shadow and text-shadow layers whose blur radius exceeds the
 * CastOS budget.
 * @param css - Comment-free stylesheet text.
 * @returns Violation messages.
 */
function findShadowBlurViolations(css: string): readonly string[] {
    const violations: string[] = [];

    for (const match of css.matchAll(
        /(?:^|[;{\s])((?:box|text)-shadow)\s*:\s*([^;{}]+)/giu
    )) {
        const property = match[1] ?? '';

        for (const layer of splitTopLevel(match[2] ?? '')) {
            const withoutColors = layer.replace(/[a-z-]+\([^)]*\)/giu, ' ');
            const lengths = withoutColors
                .split(/\s+/u)
                .filter((token) => CSS_LENGTH_TOKEN.test(token));
            const blur = lengths[2];

            if (
                blur !== undefined &&
                lengthToPx(blur) > MAX_CASTOS_SHADOW_BLUR_PX
            ) {
                violations.push(
                    `${property} blur ${blur} exceeds ${MAX_CASTOS_SHADOW_BLUR_PX}px`
                );
            }
        }
    }

    return violations;
}

/**
 * Report properties animated by keyframes or transitions that are not
 * compositor-only (opacity, transform).
 * @param css - Comment-free stylesheet text.
 * @returns Violation messages.
 */
function findLayoutAnimationViolations(css: string): readonly string[] {
    const violations: string[] = [];

    for (const block of css.matchAll(
        /@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)[^{}]*\}/giu
    )) {
        for (const decl of (block[2] ?? '').matchAll(/([a-z-]+)\s*:/giu)) {
            const property = (decl[1] ?? '').toLowerCase();

            if (!COMPOSITOR_ONLY_PROPERTIES.has(property)) {
                violations.push(
                    `@keyframes ${block[1] ?? ''} animates ${property}`
                );
            }
        }
    }

    for (const match of css.matchAll(
        /(?:^|[;{\s])transition(?:-property)?\s*:\s*([^;{}]+)/giu
    )) {
        for (const layer of splitTopLevel(match[1] ?? '')) {
            const property = (layer.split(/\s+/u)[0] ?? '').toLowerCase();

            if (!COMPOSITOR_ONLY_PROPERTIES.has(property)) {
                violations.push(`transition on ${property}`);
            }
        }
    }

    return violations;
}

/**
 * Inspect a stylesheet for constructs known to stall Cast OS (Chromecast)
 * compositing: backdrop-filter, filter blur, large shadow blurs and
 * keyframes or transitions that animate layout properties.
 * @param css - Stylesheet text.
 * @returns Violation messages, empty when the stylesheet is CastOS-safe.
 */
export function findCastOsCssViolations(css: string): readonly string[] {
    const clean = stripCssComments(css);
    const violations: string[] = [];

    if (/(?:^|[;{\s])(?:-webkit-)?backdrop-filter\s*:/iu.test(clean)) {
        violations.push('backdrop-filter is forbidden');
    }

    for (const match of clean.matchAll(
        /(?:^|[;{\s])filter\s*:\s*([^;{}]+)/giu
    )) {
        if (/\bblur\s*\(/iu.test(match[1] ?? '')) {
            violations.push(`filter blur is forbidden: ${match[1] ?? ''}`);
        }
    }

    return [
        ...violations,
        ...findShadowBlurViolations(clean),
        ...findLayoutAnimationViolations(clean)
    ];
}

/**
 * Find colours written as literals in a stylesheet: hex, colour functions and
 * named colours. `transparent`, `currentcolor` and the system keywords name no
 * colour of their own.
 * @param css - Stylesheet text.
 * @returns Offending declarations, empty when every colour is a token.
 */
export function findColourLiterals(css: string): readonly string[] {
    const literal =
        /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\(/iu;
    const named =
        /(?<![\w-])(?:aqua|black|blue|cyan|fuchsia|gold|gr[ae]y|green|lime|magenta|maroon|navy|olive|orange|pink|purple|red|silver|teal|violet|white|yellow)(?![\w-])/iu;

    return [...stripCssComments(css).matchAll(/[\w-]+\s*:\s*[^;{}]+(?=[;}])/gu)]
        .map((match) => match[0].trim())
        .filter(
            (declaration) =>
                literal.test(declaration) || named.test(declaration)
        );
}

/**
 * Tell whether a TypeScript statement is erased entirely at compile time.
 * @param statement - Top-level statement.
 * @returns True for interfaces, type aliases and type-only imports/exports.
 */
function isErasedStatement(statement: ts.Statement): boolean {
    if (
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)
    ) {
        return true;
    }

    if (ts.isImportDeclaration(statement)) {
        return (
            statement.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
        );
    }

    if (ts.isExportDeclaration(statement)) {
        return statement.isTypeOnly;
    }

    return false;
}

/**
 * Tell whether a module contains only erasable type declarations and so
 * emits no runtime JavaScript; checked on the AST and by transpiling.
 * @param fileName - File name used for diagnostics.
 * @param sourceText - TypeScript module text.
 * @returns True when the module is type-only.
 */
export function isTypeOnlyModule(
    fileName: string,
    sourceText: string
): boolean {
    const source = ts.createSourceFile(
        fileName,
        sourceText,
        ts.ScriptTarget.ES2021,
        true
    );
    const astTypeOnly = source.statements.every(isErasedStatement);
    const emitted = ts
        .transpileModule(sourceText, {
            compilerOptions: {
                module: ts.ModuleKind.ESNext,
                removeComments: true,
                target: ts.ScriptTarget.ES2021,
                verbatimModuleSyntax: true
            },
            fileName
        })
        .outputText.replace(/export\s*\{\s*\};?/gu, '')
        .trim();

    return astTypeOnly && emitted.length === 0;
}

/**
 * Find calls to a Playwright page.waitForTimeout-style sleep in a module.
 * @param fileName - File name used for diagnostics.
 * @param sourceText - TypeScript module text.
 * @returns One-based line numbers of offending calls.
 */
export function findWaitForTimeoutCalls(
    fileName: string,
    sourceText: string
): readonly number[] {
    const source = ts.createSourceFile(
        fileName,
        sourceText,
        ts.ScriptTarget.ES2021,
        true
    );
    const lines: number[] = [];
    const visit = (node: ts.Node): void => {
        if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'waitForTimeout'
        ) {
            lines.push(
                source.getLineAndCharacterOfPosition(node.getStart()).line + 1
            );
        }

        ts.forEachChild(node, visit);
    };

    visit(source);

    return lines;
}

/**
 * Return the body of a markdown section up to the next heading of the same or
 * higher level.
 * @param markdown - Markdown document.
 * @param heading - Exact heading line, e.g. "## Verification".
 * @returns Section body, or an empty string when missing.
 */
export function markdownSection(markdown: string, heading: string): string {
    const lines = markdown.split('\n');
    const start = lines.indexOf(heading);

    if (start < 0) {
        return '';
    }

    const level = heading.indexOf(' ');
    const body: string[] = [];

    for (const line of lines.slice(start + 1)) {
        const hashes = /^(#+)\s/u.exec(line)?.[1];

        if (hashes !== undefined && hashes.length <= level) {
            break;
        }

        body.push(line);
    }

    return body.join('\n');
}

/**
 * Extract inline code spans from markdown text.
 * @param markdown - Markdown text.
 * @returns Code span contents in order.
 */
export function inlineCodeSpans(markdown: string): readonly string[] {
    return [...markdown.matchAll(/`([^`\n]+)`/gu)].map(
        (match) => match[1] ?? ''
    );
}

/**
 * Return the source text of a top-level function's body.
 * @param fileName - File name used for diagnostics.
 * @param sourceText - TypeScript module text.
 * @param functionName - Name of a top-level function declaration.
 * @returns The body text, or null when the module declares no such function.
 */
export function functionBodyText(
    fileName: string,
    sourceText: string,
    functionName: string
): string | null {
    const source = ts.createSourceFile(
        fileName,
        sourceText,
        ts.ScriptTarget.ES2021,
        true
    );

    for (const statement of source.statements) {
        if (
            ts.isFunctionDeclaration(statement) &&
            statement.name?.text === functionName &&
            statement.body !== undefined
        ) {
            return statement.body.getText(source);
        }
    }

    return null;
}

/**
 * List the string literal members of a top-level union type alias.
 * @param fileName - File name used for diagnostics.
 * @param sourceText - TypeScript module text.
 * @param typeName - Name of a top-level type alias.
 * @returns Sorted string members, empty when the alias is missing or not a union of strings.
 */
export function stringUnionMembers(
    fileName: string,
    sourceText: string,
    typeName: string
): readonly string[] {
    const source = ts.createSourceFile(
        fileName,
        sourceText,
        ts.ScriptTarget.ES2021,
        true
    );
    const members: string[] = [];

    for (const statement of source.statements) {
        if (
            ts.isTypeAliasDeclaration(statement) &&
            statement.name.text === typeName &&
            ts.isUnionTypeNode(statement.type)
        ) {
            for (const member of statement.type.types) {
                if (
                    ts.isLiteralTypeNode(member) &&
                    ts.isStringLiteral(member.literal)
                ) {
                    members.push(member.literal.text);
                }
            }
        }
    }

    return members.sort();
}

/**
 * Read the rows of a markdown table as cells, skipping its header and rule.
 * @param markdown - Markdown text containing one table.
 * @returns One array of trimmed cells per body row.
 */
export function markdownTableRows(
    markdown: string
): readonly (readonly string[])[] {
    return markdown
        .split('\n')
        .filter((line) => line.startsWith('|'))
        .slice(2)
        .map((line) =>
            line
                .slice(1, -1)
                .split('|')
                .map((cell) => cell.trim())
        );
}
