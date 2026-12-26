/** The real one, also while a test has a clock of its own. */
const { setTimeout: wait } = globalThis;

const PAUSE_MS = 5;

/** At least twenty seconds: a slow computer is no failure. */
const MOST_TRIES = 4000;

/**
 * Wait until a check passes. It takes as long as this computer needs, and moves
 * no clock a test has put in place of the real one.
 * @param check - Throws until what it looks for is there.
 * @returns What the check returns.
 */
export async function eventually<T>(check: () => Promise<T> | T): Promise<T> {
    for (let tries = 1; tries < MOST_TRIES; tries += 1) {
        try {
            return await check();
        } catch {
            await new Promise((resolve) => {
                wait(resolve, PAUSE_MS);
            });
        }
    }

    return check();
}
