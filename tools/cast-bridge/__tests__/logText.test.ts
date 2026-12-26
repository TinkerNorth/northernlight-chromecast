import { describe, expect, test } from 'vitest';
import { errorLines, escapeControls } from '../logText.ts';

describe('log text', () => {
    test('keeps ordinary text of any script and writes control characters out', () => {
        expect(escapeControls('Prüfung 漢字 ok')).toBe('Prüfung 漢字 ok');
        expect(escapeControls('a\u001b[31m\r\n\u2028\u202e\u007f')).toBe(
            'a\\u{1b}[31m\\u{d}\\u{a}\\u{2028}\\u{202e}\\u{7f}'
        );
    });

    test('gives an error of several lines as lines without colours', () => {
        expect(
            errorLines(new Error('\u001b[31mno browser\u001b[0m\n\n  run this'))
        ).toEqual(['Error: no browser', '  run this']);
    });
});
