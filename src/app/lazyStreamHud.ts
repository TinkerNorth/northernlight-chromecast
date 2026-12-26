import type { CaptureStrategy } from '../domain/protocol';
import type { HudMode, StreamHudPort } from './streamHud';

export type StreamHudLoader = () => Promise<StreamHudPort>;

interface LazyHudState {
    loaded: StreamHudPort | null;
    startToken: number;
}

/**
 * Start the HUD once it has loaded, unless a later start or stop superseded
 * this request meanwhile. A failed load leaves the stream without its HUD,
 * which is only telemetry, and the next start tries the load again.
 * @param state - Lazy HUD state.
 * @param load - HUD loader.
 * @param token - Start token taken when the request arrived.
 * @param mode - HUD mode.
 * @param isCurrent - Whether the stream the HUD belongs to is still active.
 * @param captureStrategy - Optional capture strategy from Satellite.
 * @returns A promise that always resolves once the request is handled.
 */
async function startAfterLoad(
    state: LazyHudState,
    load: StreamHudLoader,
    token: number,
    mode: HudMode,
    isCurrent: () => boolean,
    captureStrategy: CaptureStrategy | null
): Promise<void> {
    let hud: StreamHudPort;

    try {
        hud = await load();
    } catch {
        return;
    }

    state.loaded = hud;

    if (token === state.startToken) {
        hud.start(mode, isCurrent, captureStrategy);
    }
}

/**
 * Create a StreamHudPort that loads the real HUD the first time one starts,
 * so Cast cold launch never parses the HUD's view model and DOM code. The
 * HUD only ever starts after a stream rendered, by which time the stream
 * bundle it ships in has loaded. Stopping before the load does nothing but
 * cancel a pending start.
 * @param load - Loader resolving the real HUD (a dynamic import).
 * @returns Frozen lazy StreamHudPort.
 */
export function createLazyStreamHud(load: StreamHudLoader): StreamHudPort {
    const state: LazyHudState = { loaded: null, startToken: 0 };

    return Object.freeze({
        start: (
            mode: HudMode,
            isCurrent: () => boolean,
            captureStrategy: CaptureStrategy | null = null
        ): void => {
            state.startToken += 1;

            if (state.loaded !== null) {
                state.loaded.start(mode, isCurrent, captureStrategy);

                return;
            }

            void startAfterLoad(
                state,
                load,
                state.startToken,
                mode,
                isCurrent,
                captureStrategy
            );
        },
        stop: (): void => {
            state.startToken += 1;
            state.loaded?.stop();
        }
    });
}
