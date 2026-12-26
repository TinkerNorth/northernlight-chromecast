import { stripVTControlCharacters } from 'node:util';

/**
 * Make text safe for a terminal: whoever sends us a string must not be able to
 * move the cursor, change colours or fake a line of the log with it.
 * @param text - Text that may come from the network.
 * @returns The text with every control and format character written out.
 */
export function escapeControls(text: string): string {
    return text.replaceAll(
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
        (character) => `\\u{${Number(character.codePointAt(0)).toString(16)}}`
    );
}

/**
 * Cut text that may be long.
 * @param text - Text.
 * @param length - Longest result, with the ellipsis of a cut one.
 * @returns The text, or its start and an ellipsis.
 */
export function clip(text: string, length: number): string {
    return text.length <= length ? text : `${text.slice(0, length - 1)}…`;
}

/**
 * Split an error's text into plain lines, one log entry each.
 * @param error - What was thrown.
 * @returns Lines without colours, none of them blank.
 */
export function errorLines(error: unknown): readonly string[] {
    return stripVTControlCharacters(String(error))
        .split('\n')
        .filter((line) => line.trim() !== '');
}
