import { MAX_LINES_A_SECOND, MAX_ORDINARY_LINES_A_SECOND } from './limits.ts';

const SECOND_MS = 1000;

/** Lines a second for each kind of event a peer can cause as often as it likes. */
const LINES_A_SECOND = Object.freeze({
    app: MAX_ORDINARY_LINES_A_SECOND,
    authentication: MAX_LINES_A_SECOND,
    badAuthentication: MAX_LINES_A_SECOND,
    badId: MAX_LINES_A_SECOND,
    badRequest: MAX_LINES_A_SECOND,
    connected: MAX_ORDINARY_LINES_A_SECOND,
    connectionError: MAX_ORDINARY_LINES_A_SECOND,
    disconnected: MAX_ORDINARY_LINES_A_SECOND,
    failedHandshake: MAX_LINES_A_SECOND,
    floodedPage: MAX_LINES_A_SECOND,
    longMessage: MAX_LINES_A_SECOND,
    malformedMessage: MAX_LINES_A_SECOND,
    mdns: MAX_ORDINARY_LINES_A_SECOND,
    noConnect: MAX_LINES_A_SECOND,
    noSuchApp: MAX_LINES_A_SECOND,
    page: MAX_ORDINARY_LINES_A_SECOND,
    refusedConnect: MAX_LINES_A_SECOND,
    refusedConnection: MAX_LINES_A_SECOND,
    refusedLaunch: MAX_LINES_A_SECOND,
    refusedPage: MAX_LINES_A_SECOND,
    unknownNamespace: MAX_LINES_A_SECOND,
    unknownPageMessage: MAX_LINES_A_SECOND
});

export type TallyKind = keyof typeof LINES_A_SECOND;

/** Counts an event, and logs it unless its kind had its lines this second. */
export type CountEvent = (kind: TallyKind, text: string) => void;

export interface Tally {
    readonly count: CountEvent;
    /** How often each kind has happened. */
    readonly counts: () => Readonly<Record<string, number>>;
}

/**
 * Count what peers cause, with a few log lines per kind in any second, so that
 * a flood cannot fill the log.
 * @param log - Writes a line.
 * @param now - Reads a clock, in milliseconds.
 * @returns The tally.
 */
export function createTally(
    log: (text: string) => void,
    now: () => number = (): number => performance.now()
): Tally {
    const kinds = new Map<
        TallyKind,
        { lines: readonly number[]; total: number; unlogged: number }
    >();

    return {
        count: (kind, text): void => {
            const at = now();
            const seen = kinds.get(kind) ?? {
                lines: [],
                total: 0,
                unlogged: 0
            };

            kinds.set(kind, seen);
            seen.total += 1;
            seen.lines = seen.lines.filter((line) => at - line < SECOND_MS);

            if (seen.lines.length >= LINES_A_SECOND[kind]) {
                seen.unlogged += 1;

                return;
            }

            log(
                seen.unlogged === 0
                    ? text
                    : `${text} (and ${seen.unlogged} more like it before)`
            );
            seen.lines = [...seen.lines, at];
            seen.unlogged = 0;
        },
        counts: () =>
            Object.fromEntries(
                [...kinds].map(([kind, { total }]) => [kind, total])
            )
    };
}
