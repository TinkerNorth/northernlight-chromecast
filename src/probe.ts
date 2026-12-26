import { version } from '../package.json';
import { runProbePage } from './app/probePage';
import './css/dish-tokens.css';
import './css/screen.css';
import { describeError } from './domain/report';
import { encodeReport } from './probe/encodeReport';
import { createBrowserProbeRunner } from './probe/runProbe';
import { createProbeScreenRenderer } from './ui/probeScreen';

const renderer = createProbeScreenRenderer(document);

try {
    await runProbePage({
        encode: async (report) =>
            encodeReport(report, {
                CompressionStream: window.CompressionStream,
                encodeUtf8: (text: string): Uint8Array<ArrayBuffer> =>
                    new TextEncoder().encode(text)
            }),
        location: window.location,
        renderer,
        runProbe: createBrowserProbeRunner(window, version),
        version
    });
} catch (error) {
    renderer.setStatus(`The probe stopped: ${describeError(error)}`);
}
