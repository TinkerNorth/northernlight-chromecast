import {
    buildOverlayViewModel,
    computeOverlayPhase,
    OVERLAY_REFRESH_MS
} from '../domain/overlay';
import type { CaptureStrategy, StreamOverlayMode } from '../domain/protocol';
import type { StreamEnginePort, StreamMetricsSnapshot } from '../stream/types';
import type { OverlayRenderer } from '../ui/overlay';

export type HudMode = Exclude<StreamOverlayMode, 'off'>;

/**
 * The on-screen stats HUD of a stream. start begins a refresh loop that runs
 * while isCurrent() holds and the HUD is still due on screen; stop ends it and
 * hides the HUD.
 */
export interface StreamHudPort {
    readonly start: (
        mode: HudMode,
        isCurrent: () => boolean,
        captureStrategy?: CaptureStrategy | null
    ) => void;
    readonly stop: () => void;
}

export interface StreamHudTimers {
    readonly clear: (id: number) => void;
    readonly schedule: (callback: () => void, ms: number) => number;
}

export interface StreamHudDependencies {
    readonly now: () => number;
    readonly overlay: OverlayRenderer;
    readonly streamEngine: Pick<StreamEnginePort, 'getMetrics'>;
    readonly timers: StreamHudTimers;
}

interface HudRun {
    readonly captureStrategy: CaptureStrategy | null;
    readonly id: number;
    readonly isCurrent: () => boolean;
    readonly mode: HudMode;
    readonly startedAtMs: number;
}

interface HudState {
    runId: number;
    timer: number | null;
}

/**
 * Schedule the next HUD refresh of a run.
 * @param deps - HUD dependencies.
 * @param state - HUD timer state.
 * @param run - The run being refreshed.
 */
function scheduleRefresh(
    deps: StreamHudDependencies,
    state: HudState,
    run: HudRun
): void {
    state.timer = deps.timers.schedule(() => {
        state.timer = null;
        void refresh(deps, state, run);
    }, OVERLAY_REFRESH_MS);
}

/**
 * Render one HUD frame from fresh stream metrics and keep refreshing while
 * the HUD stays visible. A metrics failure skips the frame but keeps the
 * refresh loop alive while the HUD should still show.
 * @param deps - HUD dependencies.
 * @param state - HUD timer state.
 * @param run - The run being refreshed.
 * @returns A promise that settles once the frame is handled.
 */
async function refresh(
    deps: StreamHudDependencies,
    state: HudState,
    run: HudRun
): Promise<void> {
    const active = (): boolean => run.id === state.runId && run.isCurrent();
    const elapsedMs = (): number => Math.max(0, deps.now() - run.startedAtMs);
    let snapshot: StreamMetricsSnapshot;

    try {
        snapshot = await deps.streamEngine.getMetrics();
    } catch {
        if (
            active() &&
            computeOverlayPhase(run.mode, elapsedMs()) !== 'hidden'
        ) {
            scheduleRefresh(deps, state, run);
        }

        return;
    }

    if (!active()) {
        return;
    }

    const model = buildOverlayViewModel(
        run.mode,
        snapshot,
        elapsedMs(),
        run.captureStrategy
    );

    deps.overlay.render(model);

    if (model.phase !== 'hidden') {
        scheduleRefresh(deps, state, run);
    }
}

/**
 * Create the stream stats HUD: a refresh loop over the engine's metrics that
 * runs a few times a second on a timer, well away from the frame path.
 * @param deps - Clock, overlay renderer, metrics source and timers.
 * @returns Frozen StreamHudPort.
 */
export function createStreamHud(deps: StreamHudDependencies): StreamHudPort {
    const state: HudState = { runId: 0, timer: null };
    const stop = (): void => {
        state.runId += 1;

        if (state.timer !== null) {
            deps.timers.clear(state.timer);
            state.timer = null;
        }

        deps.overlay.hide();
    };

    return Object.freeze({
        start: (
            mode: HudMode,
            isCurrent: () => boolean,
            captureStrategy: CaptureStrategy | null = null
        ): void => {
            stop();
            void refresh(deps, state, {
                captureStrategy,
                id: state.runId,
                isCurrent,
                mode,
                startedAtMs: deps.now()
            });
        },
        stop
    });
}
