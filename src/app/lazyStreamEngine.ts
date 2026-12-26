import type {
    StreamEnginePort,
    StreamIceInput,
    StreamMetricsSnapshot,
    StreamOfferResult,
    StreamStartRequest
} from '../stream/types';

export type StreamEngineLoader = () => Promise<StreamEnginePort>;

const IDLE_STREAM_METRICS: StreamMetricsSnapshot = Object.freeze({
    metrics: null,
    mode: null,
    sessionId: null,
    state: 'idle'
});

const INACTIVE_SESSION = 'unknown or inactive stream session';

interface LazyEngineState {
    loaded: StreamEnginePort | null;
    pending: Promise<StreamEnginePort> | null;
    startToken: number;
}

/**
 * Record the engine once its load succeeds, or forget a failed load so the next
 * STREAM_START retries. Never rejects.
 * @param state - Lazy engine state.
 * @param pending - In-flight engine load.
 * @returns A promise that always resolves once the load settles.
 */
async function watchEngineLoad(
    state: LazyEngineState,
    pending: Promise<StreamEnginePort>
): Promise<void> {
    try {
        state.loaded = await pending;
    } catch {
        state.pending = null;
    }
}

/**
 * Return the cached engine load, starting and watching it on first demand.
 * @param state - Lazy engine state.
 * @param load - Engine loader.
 * @returns The engine load.
 */
async function getEngine(
    state: LazyEngineState,
    load: StreamEngineLoader
): Promise<StreamEnginePort> {
    if (state.pending !== null) {
        return state.pending;
    }

    const pending = load();

    state.pending = pending;
    void watchEngineLoad(state, pending);

    return pending;
}

/**
 * Start a stream once the engine has loaded, unless a later start or stop
 * superseded this request meanwhile.
 * @param state - Lazy engine state.
 * @param load - Engine loader.
 * @param request - Stream start request.
 * @param token - Start token taken when the request arrived.
 * @returns The engine offer.
 */
async function startAfterLoad(
    state: LazyEngineState,
    load: StreamEngineLoader,
    request: StreamStartRequest,
    token: number
): Promise<StreamOfferResult> {
    const engine = await getEngine(state, load);

    if (token !== state.startToken) {
        throw new Error('stream start superseded');
    }

    return engine.start(request);
}

/**
 * Return the loaded engine for a session-scoped call.
 * @param state - Lazy engine state.
 * @returns The loaded engine.
 * @throws {Error} When no engine has loaded, so no session can exist.
 */
function requireLoaded(state: LazyEngineState): StreamEnginePort {
    if (state.loaded === null) {
        throw new Error(INACTIVE_SESSION);
    }

    return state.loaded;
}

/**
 * Create a StreamEnginePort that loads the real engine on the first
 * STREAM_START so Cast cold launch parses only the core receiver shell.
 * Before the engine loads, metrics report idle, session-scoped calls fail as
 * an inactive session and stop does nothing; a start superseded by a later
 * start or stop while loading rejects with 'stream start superseded'.
 * @param load - Loader resolving the real engine (a dynamic import).
 * @returns Frozen lazy StreamEnginePort.
 */
export function createLazyStreamEngine(
    load: StreamEngineLoader
): StreamEnginePort {
    const state: LazyEngineState = {
        loaded: null,
        pending: null,
        startToken: 0
    };

    return Object.freeze({
        addIceCandidate: async (
            sessionId: string,
            candidate: StreamIceInput
        ): Promise<void> => {
            await requireLoaded(state).addIceCandidate(sessionId, candidate);
        },
        applyAnswer: async (sessionId: string, sdp: string): Promise<void> => {
            await requireLoaded(state).applyAnswer(sessionId, sdp);
        },
        getMetrics: async (): Promise<StreamMetricsSnapshot> =>
            state.loaded === null
                ? IDLE_STREAM_METRICS
                : state.loaded.getMetrics(),
        setSyncDelay: (videoSyncDelayMs: number): void => {
            requireLoaded(state).setSyncDelay(videoSyncDelayMs);
        },
        start: async (
            request: StreamStartRequest
        ): Promise<StreamOfferResult> => {
            state.startToken += 1;

            if (state.loaded !== null) {
                return state.loaded.start(request);
            }

            return startAfterLoad(state, load, request, state.startToken);
        },
        stop: (): void => {
            state.startToken += 1;
            state.loaded?.stop();
        }
    });
}
