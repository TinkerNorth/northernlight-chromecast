import { describe, expect, test, vi } from 'vitest';
import type { CapabilityReport } from '../../domain/report';
import type { EncodedReport } from '../../domain/reportTarget';
import { createFakeProbeRenderer } from '../../test/fakes';
import { runProbePage } from '../probePage';

const REPORT: CapabilityReport = {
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
        webCodecs: { error: 'timed out', ok: false },
        webGl: { ok: true, value: { available: true } },
        webRtc: { ok: true, value: { available: true } }
    },
    startedAt: 't1'
};

interface RunOptions {
    readonly encode?:
        ((report: CapabilityReport) => Promise<EncodedReport>) | undefined;
    readonly onReplace?: ((url: string) => void) | undefined;
}

/**
 * Run the probe page against fakes and capture all side effects.
 * @param search - The page's query string.
 * @param options - Optional encoder and navigation hook overrides.
 * @returns Recorded reports, navigations and screen output.
 */
async function run(
    search: string,
    options: RunOptions = {}
): Promise<{
    readonly encodedReports: CapabilityReport[];
    readonly navigations: string[];
    readonly screen: ReturnType<typeof createFakeProbeRenderer>;
}> {
    const encodedReports: CapabilityReport[] = [];
    const navigations: string[] = [];
    const screen = createFakeProbeRenderer();
    const encode =
        options.encode ??
        (async (): Promise<EncodedReport> =>
            Promise.resolve({ data: 'abc', format: 'zlib' }));

    await runProbePage({
        encode: async (report) => {
            encodedReports.push(report);

            return encode(report);
        },
        location: {
            replace: (url: string): void => {
                navigations.push(url);

                if (options.onReplace !== undefined) {
                    options.onReplace(url);
                }
            },
            search
        },
        renderer: screen.renderer,
        runProbe: async (onSection) => {
            onSection('apis', { ok: true, value: { webGpu: false } });
            onSection('webCodecs', { error: 'timed out', ok: false });

            return Promise.resolve(REPORT);
        },
        version: '0.1.0'
    });

    return { encodedReports, navigations, screen };
}

describe('runProbePage', () => {
    test('shows ok and error rows, encodes REPORT and navigates with zlib URL', async () => {
        const { encodedReports, navigations, screen } = await run(
            '?device=cast-device&report=http%3A%2F%2F192.168.1.20%3A8765%2Fresult'
        );

        expect(screen.versions).toEqual(['Dish Cast probe 0.1.0']);
        expect(screen.rows).toEqual([
            ['apis', '{webGpu:false}'],
            ['webCodecs', 'error: timed out']
        ]);
        expect(screen.statuses).toEqual([
            'Probing this device (cast-device)',
            'Done. Sending the report to 192.168.1.20:8765.'
        ]);
        expect(encodedReports).toEqual([REPORT]);
        expect(navigations).toEqual([
            'http://192.168.1.20:8765/result?device=cast-device&f=zlib&d=abc'
        ]);
    });

    test('supports json format URLs and falls back malformed device labels to unnamed', async () => {
        const { encodedReports, navigations, screen } = await run(
            '?device=bad%20name&report=http%3A%2F%2F10.0.0.2%2Fresult',
            {
                encode: async () =>
                    Promise.resolve({ data: 'xyz', format: 'json' })
            }
        );

        expect(screen.statuses).toEqual([
            'Probing this device (unnamed)',
            'Done. Sending the report to 10.0.0.2.'
        ]);
        expect(encodedReports).toEqual([REPORT]);
        expect(navigations).toEqual([
            'http://10.0.0.2/result?device=unnamed&f=json&d=xyz'
        ]);
    });

    test('keeps results on screen and does not encode without a report address', async () => {
        const { encodedReports, navigations, screen } = await run('');

        expect(screen.statuses).toEqual([
            'Probing this device (unnamed)',
            'Done. No report address was given, so the results stay on this screen.'
        ]);
        expect(encodedReports).toEqual([]);
        expect(navigations).toEqual([]);
    });

    test('refuses a report address outside the LAN without encoding', async () => {
        const { encodedReports, navigations, screen } = await run(
            '?report=http%3A%2F%2Fexample.com%2Fresult'
        );

        expect(screen.statuses.slice(-1)).toEqual([
            'Done. The report address was refused: it must be a private IPv4 address.'
        ]);
        expect(encodedReports).toEqual([]);
        expect(navigations).toEqual([]);
    });

    test('reports Error and non-Error encode rejections and location.replace throws', async () => {
        const errorReject = await run(
            '?report=http%3A%2F%2F10.0.0.2%2Fresult',
            {
                encode: async () =>
                    Promise.reject(new Error('compression failed'))
            }
        );

        expect(errorReject.screen.statuses.slice(-1)).toEqual([
            'Done, but the report could not be sent: compression failed'
        ]);
        expect(errorReject.navigations).toEqual([]);

        const nonErrorEncode = vi
            .fn<() => Promise<EncodedReport>>()
            .mockRejectedValue(Object.create(null));
        const nonErrorReject = await run(
            '?report=http%3A%2F%2F10.0.0.2%2Fresult',
            { encode: nonErrorEncode }
        );

        expect(nonErrorReject.screen.statuses.slice(-1)).toEqual([
            'Done, but the report could not be sent: unknown error'
        ]);
        expect(nonErrorReject.navigations).toEqual([]);

        const replaceThrows = await run(
            '?report=http%3A%2F%2F10.0.0.2%2Fresult',
            {
                onReplace: (): never => {
                    throw new Error('navigation blocked');
                }
            }
        );

        expect(replaceThrows.screen.statuses.slice(-1)).toEqual([
            'Done, but the report could not be sent: navigation blocked'
        ]);
    });
});
