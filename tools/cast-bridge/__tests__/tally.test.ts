import { describe, expect, test } from 'vitest';
import { createTally, type TallyKind } from '../tally.ts';

/** Every kind there is, and how many lines of it one second may have. */
const LINES: Readonly<Record<TallyKind, number>> = {
    app: 10,
    authentication: 1,
    badAuthentication: 1,
    badId: 1,
    badRequest: 1,
    connected: 10,
    connectionError: 10,
    disconnected: 10,
    failedHandshake: 1,
    floodedPage: 1,
    longMessage: 1,
    malformedMessage: 1,
    mdns: 10,
    noConnect: 1,
    noSuchApp: 1,
    page: 10,
    refusedConnect: 1,
    refusedConnection: 1,
    refusedLaunch: 1,
    refusedPage: 1,
    unknownNamespace: 1,
    unknownPageMessage: 1
};

/**
 * Tell whether a text names a kind.
 * @param text - Text.
 * @returns True for one of the kinds.
 */
function isKind(text: string): text is TallyKind {
    return text in LINES;
}

describe('tally', () => {
    test('no kind has more lines in a second than its own few', () => {
        const kinds = Object.keys(LINES).filter(isKind);
        const lines: string[] = [];
        let now = 0;
        const tally = createTally(
            (text) => {
                lines.push(text);
            },
            () => now
        );
        const logged = (): Readonly<Record<string, number>> =>
            Object.fromEntries(
                kinds.map((kind) => [
                    kind,
                    lines.filter((line) => line.split(' ')[0] === kind).length
                ])
            );

        for (const second of [1, 2, 3]) {
            lines.length = 0;

            for (let event = 0; event < 100; event += 1) {
                for (const kind of kinds) {
                    tally.count(kind, kind);
                }
            }

            expect(logged(), `second ${second}`).toEqual(LINES);
            now += 1000;
        }

        expect(kinds).toHaveLength(22);
        expect(tally.counts()).toEqual(
            Object.fromEntries(kinds.map((kind) => [kind, 300]))
        );
    });

    test('counts everything and logs one line per kind each second', () => {
        const lines: string[] = [];
        let now = 0;
        const tally = createTally(
            (text) => {
                lines.push(text);
            },
            () => now
        );

        for (let second = 0; second < 3; second += 1) {
            for (let event = 0; event < 1000; event += 1) {
                tally.count('badId', `long ${second}`);
                tally.count('noSuchApp', `app ${second}`);
                now += 1;
            }
        }

        expect(lines).toEqual([
            'long 0',
            'app 0',
            'long 1 (and 999 more like it before)',
            'app 1 (and 999 more like it before)',
            'long 2 (and 999 more like it before)',
            'app 2 (and 999 more like it before)'
        ]);
        expect(tally.counts()).toEqual({ badId: 3000, noSuchApp: 3000 });
    });

    test('logs each event of ordinary use, and never more than ten lines in any second', () => {
        const lines: number[] = [];
        let now = 0;
        const tally = createTally(
            () => {
                lines.push(now);
            },
            () => now
        );

        for (now = 0; now < 1000; now += 125) {
            tally.count('connected', 'connected');
        }

        expect(lines).toHaveLength(8);

        for (now = 1000; now < 6000; now += 1) {
            tally.count('connected', 'connected');
        }

        for (const start of lines) {
            expect(
                lines.filter((at) => at >= start && at < start + 1000).length
            ).toBeLessThanOrEqual(10);
        }

        expect(lines.length).toBeGreaterThan(50);
        expect(tally.counts()).toEqual({ connected: 5008 });
    });
});
