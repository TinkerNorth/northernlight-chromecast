const TOKEN_DECLARATION = /[ \t]*(--dish-[a-z0-9-]+)\s*:[^;{}]*;\n?/gu;
const TOKEN_NAME = /--dish-[a-z0-9-]+(?=\s*:)/gu;
const TOKEN_USE = /(?<=var\(\s*)--dish-[a-z0-9-]+/gu;
const LIGHT_THEME =
    /\[data-theme="light"\]\s*\{[^{}]*\}|@media\s*\(prefers-color-scheme:\s*light\)\s*\{[^{}]*\{[^{}]*\}\s*\}/gu;
const EMPTY_RULE = /[^{}]+\{\s*\}\n?/gu;

/**
 * List the design tokens a stylesheet reads.
 * @param css - Stylesheet text.
 * @returns Custom property names, each once.
 */
export function usedTokens(css: string): ReadonlySet<string> {
    return new Set([...css.matchAll(TOKEN_USE)].map(([name]) => name));
}

/**
 * Cut the design system's token file down to what one page ships: the dark
 * theme, because a TV is dark whatever its setting says, and only the custom
 * properties the page reads, or that one of those refers to. Every value
 * stays the one in the token file.
 * @param tokensCss - The design system's dish-tokens.css.
 * @param pageCss - Stylesheet that reads the tokens.
 * @returns The token rules the page needs.
 */
export function pruneTokens(tokensCss: string, pageCss: string): string {
    const used = new Set(usedTokens(pageCss));
    const dark = tokensCss.replace(LIGHT_THEME, '');
    const declarations = [...dark.matchAll(TOKEN_DECLARATION)];

    // A set visits what is added to it while it is walked.
    for (const name of used) {
        for (const [declaration, declared] of declarations) {
            if (declared === name) {
                for (const reference of usedTokens(declaration)) {
                    used.add(reference);
                }
            }
        }
    }

    const defined = new Set(
        [...dark.matchAll(TOKEN_NAME)].map(([name]) => name)
    );
    const missing = [...used].filter((name) => !defined.has(name));

    if (missing.length > 0) {
        throw new Error(`dish-tokens.css has no ${missing.join(', ')}`);
    }

    return dark
        .replace(TOKEN_DECLARATION, (declaration: string, name: string) =>
            used.has(name) ? declaration : ''
        )
        .replace(EMPTY_RULE, '');
}
