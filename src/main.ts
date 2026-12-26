import { version } from '../package.json';
import { createLazyProbeRunner } from './app/lazyProbeRunner';
import { createLazyStreamEngine } from './app/lazyStreamEngine';
import { createLazyStreamHud } from './app/lazyStreamHud';
import { createReceiver, type ProbeRunner } from './app/receiver';
import { showScreen } from './app/receiverProjection';
import type { StreamHudPort } from './app/streamHud';
import { createCafRuntime, readCaf4kSupport } from './cast/cafRuntime';
import './css/dish-tokens.css';
import './css/screen.css';
import { measureDisplay } from './domain/display';
import { deriveBootFailureView } from './domain/receiverView';
import { chooseScreenWords } from './domain/words';
import { createDomStreamStage, requireStreamStage } from './stream/stage';
import type { StreamEnginePort, StreamStagePort } from './stream/types';
import { createScreenRenderer } from './ui/screen';

const renderer = createScreenRenderer(document);
const words = chooseScreenWords(window.navigator.languages);
const timers = {
    clear: (id: number): void => {
        window.clearTimeout(id);
    },
    schedule: (callback: () => void, ms: number): number =>
        window.setTimeout(callback, ms)
};

/**
 * Dynamically import the probe module and bind it to window and version.
 * Kept here so Vite splits the probe bundle out of the cold-boot chunk.
 * @returns Browser probe runner.
 */
async function loadProbeRunner(): Promise<ProbeRunner> {
    const { createBrowserProbeRunner } = await import('./probe/runProbe');

    return createBrowserProbeRunner(window, version);
}

/**
 * Dynamically import the stream bundle and bind its engine to window and
 * stage. Kept here so Vite splits streaming out of the cold-boot chunk.
 * @param stage - Fullscreen stage container port.
 * @returns Stream engine.
 */
async function loadStreamEngine(
    stage: StreamStagePort
): Promise<StreamEnginePort> {
    const { createStreamEngine } = await import('./app/streamParts');

    return createStreamEngine(window, stage);
}

/**
 * Dynamically import the stream bundle and build the stats HUD over the
 * stream engine. A stream only shows its HUD after it rendered, so the bundle
 * is already loaded by then.
 * @param streamEngine - Stream engine the HUD reads its metrics from.
 * @returns Stream stats HUD.
 */
async function loadStreamHud(
    streamEngine: StreamEnginePort
): Promise<StreamHudPort> {
    const { createOverlayRenderer, createStreamHud } =
        await import('./app/streamParts');

    return createStreamHud({
        now: (): number => window.performance.now(),
        overlay: createOverlayRenderer(document),
        streamEngine,
        timers
    });
}

document.documentElement.lang = words.lang;

try {
    if (typeof cast === 'undefined') {
        throw new Error('Cast receiver framework did not load');
    }

    const streamStage = createDomStreamStage(
        document,
        requireStreamStage(document)
    );
    const streamEngine = createLazyStreamEngine(async () =>
        loadStreamEngine(streamStage)
    );
    const receiver = createReceiver({
        castRuntime: createCafRuntime(cast),
        display: measureDisplay(window, readCaf4kSupport(cast)),
        hud: createLazyStreamHud(async () => loadStreamHud(streamEngine)),
        renderer,
        runProbe: createLazyProbeRunner(loadProbeRunner),
        streamEngine,
        timers,
        version,
        words
    });

    receiver.start();
    window.addEventListener(
        'pagehide',
        () => {
            receiver.shutdown();
        },
        { once: true }
    );
} catch (error) {
    showScreen(renderer, null, deriveBootFailureView(words));

    // The TV says one line; the remote inspector's console gets the error.
    throw error;
}
