import { describe, expect, test } from 'vitest';
import { chooseScreenWords, SCREEN_LANGUAGES } from '../words';

describe('the words on the TV', () => {
    test('come in the six languages of the product, each with all three lines on one line', () => {
        expect(SCREEN_LANGUAGES.map(({ lang }) => lang)).toEqual([
            'en',
            'bs',
            'de',
            'es',
            'fr',
            'pt-BR'
        ]);

        for (const { lost, starting, unshown } of SCREEN_LANGUAGES) {
            for (const line of [lost, starting, unshown]) {
                expect(line).toMatch(/^\S.{4,38}\S$/u);
                expect(line).not.toMatch(/[.!\u2014]$/u);
            }

            expect(starting).toMatch(/…$/u);
        }

        expect(Object.isFrozen(SCREEN_LANGUAGES)).toBe(true);
        expect(SCREEN_LANGUAGES.every((words) => Object.isFrozen(words))).toBe(
            true
        );
    });

    test('follow the first language of the browser the receiver speaks, whatever its region or case', () => {
        const chosen = (languages: readonly string[]): string =>
            chooseScreenWords(languages).lang;

        expect(chosen(['de-AT', 'en-US'])).toBe('de');
        expect(chosen(['it-IT', 'FR-ca', 'de'])).toBe('fr');
        expect(chosen(['bs-Latn-BA'])).toBe('bs');
        expect(chosen(['es-419'])).toBe('es');
        expect(chosen(['pt-PT'])).toBe('pt-BR');
        expect(chosen(['pt'])).toBe('pt-BR');
        expect(chosen(['en-GB', 'de'])).toBe('en');
    });

    test('are English when the browser names no language the receiver speaks', () => {
        expect(chooseScreenWords(['ja-JP', 'desktop']).lost).toBe(
            'Connection lost'
        );
        expect(chooseScreenWords([]).lang).toBe('en');
        expect(chooseScreenWords(['']).lang).toBe('en');
    });
});
