import type {
    CapabilityReport,
    SectionName,
    SectionOutcome
} from '../../domain/report';
import { chooseScreenWords } from '../../domain/words';
import type { ProbeCancelSignal } from '../../probe/runProbe';
import {
    createFakeCastRuntime,
    createFakeOverlayRenderer,
    createFakeRenderer,
    createFakeStreamEngine,
    createFakeTimers,
    type FakeCastRuntimeOptions,
    type FakeStreamEngineOptions
} from '../../test/fakes';
import { createReceiver, type ProbeRunner, type TimerPort } from '../receiver';
import { createStreamHud } from '../streamHud';

export const REPORT: CapabilityReport = {
    finishedAt: 't2',
    receiverVersion: '0.1.0',
    schema: 1,
    sections: {
        apis: { ok: true, value: { webGpu: false } },
        audio: { ok: true, value: { available: true } },
        decodingInfo: { ok: true, value: { available: true } },
        frameRate: { ok: true, value: { fps: 60 } },
        identity: { ok: true, value: { userAgent: 'CrKey' } },
        mediaSource: { ok: true, value: { available: true } },
        screen: { ok: true, value: { screen: [1920, 1080] } },
        video: { ok: true, value: { available: true } },
        webCodecs: { ok: true, value: { available: true } },
        webGl: { ok: true, value: { available: true } },
        webRtc: { ok: true, value: { available: true } }
    },
    startedAt: 't1'
};

export interface DeferredProbe {
    readonly emitSection: (name: SectionName, outcome: SectionOutcome) => void;
    readonly reject: (error: unknown) => void;
    readonly resolve: (report: CapabilityReport) => void;
    readonly runner: ProbeRunner;
    readonly signals: (ProbeCancelSignal | undefined)[];
}

/**
 * Create a manually controllable probe runner for concurrency and cancellation tests.
 * @returns Handles to emit sections, settle the probe and inspect signals.
 */
export function createDeferredProbe(): DeferredProbe {
    let onSectionRef:
        ((name: SectionName, outcome: SectionOutcome) => void) | null = null;
    let rejectRef: ((error: unknown) => void) | null = null;
    let resolveRef: ((report: CapabilityReport) => void) | null = null;
    const signals: (ProbeCancelSignal | undefined)[] = [];

    return {
        emitSection: (name, outcome): void => {
            onSectionRef?.(name, outcome);
        },
        reject: (error): void => {
            rejectRef?.(error);
        },
        resolve: (report): void => {
            resolveRef?.(report);
        },
        runner: async (onSection, signal): Promise<CapabilityReport> => {
            onSectionRef = onSection;
            signals.push(signal);

            return new Promise<CapabilityReport>((resolve, reject) => {
                resolveRef = resolve;
                rejectRef = reject;
            });
        },
        signals
    };
}

export interface SetupOptions {
    readonly autoStart?: boolean | undefined;
    readonly castOptions?: FakeCastRuntimeOptions | undefined;
    readonly now?: (() => number) | undefined;
    readonly runProbe?: ProbeRunner | undefined;
    readonly streamOptions?: FakeStreamEngineOptions | undefined;
    readonly timers?: TimerPort | undefined;
}

/**
 * Wire a receiver to fakes.
 * @param options - Optional probe runner, runtime hooks, stream hooks, timers and autoStart flag.
 * @returns The receiver and its fakes.
 */
export function setup(options: SetupOptions = {}): {
    readonly advanceNow: (ms: number) => void;
    readonly cast: ReturnType<typeof createFakeCastRuntime>;
    readonly overlay: ReturnType<typeof createFakeOverlayRenderer>;
    readonly receiver: ReturnType<typeof createReceiver>;
    readonly screen: ReturnType<typeof createFakeRenderer>;
    readonly stream: ReturnType<typeof createFakeStreamEngine>;
    readonly timers: ReturnType<typeof createFakeTimers>;
} {
    let nowMs = 1000;
    const cast = createFakeCastRuntime(options.castOptions);
    const overlay = createFakeOverlayRenderer();
    const screen = createFakeRenderer();
    const stream = createFakeStreamEngine(options.streamOptions);
    const timers = createFakeTimers();
    const runProbe: ProbeRunner =
        options.runProbe ??
        (async (onSection): Promise<CapabilityReport> => {
            onSection('screen', { ok: true, value: { screen: [1920, 1080] } });

            return Promise.resolve(REPORT);
        });
    const receiverTimers = options.timers ?? timers.port;
    const receiver = createReceiver({
        castRuntime: cast.port,
        display: { height: 1080, width: 1920 },
        hud: createStreamHud({
            now: options.now ?? ((): number => nowMs),
            overlay: overlay.overlay,
            streamEngine: stream.port,
            timers: receiverTimers
        }),
        renderer: screen.renderer,
        runProbe,
        streamEngine: stream.port,
        timers: receiverTimers,
        version: '0.1.0',
        words: chooseScreenWords(['en'])
    });

    if (options.autoStart !== false) {
        receiver.start();
    }

    return {
        advanceNow: (ms: number): void => {
            nowMs += ms;
        },
        cast,
        overlay,
        receiver,
        screen,
        stream,
        timers
    };
}

/**
 * Let pending microtasks and timers settle.
 * @returns A promise that resolves on the next macrotask.
 */
export async function flush(): Promise<void> {
    await new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
}
