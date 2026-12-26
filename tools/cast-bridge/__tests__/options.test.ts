import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
    chooseInterfaces,
    defaultStateDir,
    describeListening,
    parseOptions,
    USAGE
} from '../options.ts';

const LOOPBACK = {
    address: '127.0.0.1',
    internal: true,
    name: 'lo0',
    prefix: 8
};
const LAN = { address: '192.0.2.7', internal: false, name: 'en0', prefix: 24 };
const OTHER = {
    address: '198.51.100.7',
    internal: false,
    name: 'utun4',
    prefix: 32
};
const ALL = [LOOPBACK, LAN, OTHER];

describe('bridge options', () => {
    test('default to the Cast port, the status port, a visible Chrome and mDNS', () => {
        const options = parseOptions([], 'my-computer');

        expect(options.identity.id).toMatch(/^[0-9a-f]{32}$/u);
        expect(options).toEqual({
            browser: 'chrome',
            headless: false,
            help: false,
            identity: {
                id: options.identity.id,
                model: 'Chromecast',
                name: 'Cast bridge'
            },
            interfaces: [],
            lan: false,
            mdns: true,
            port: 8009,
            stateDir: null,
            statusPort: 8010
        });
    });

    test('take every flag', () => {
        expect(
            parseOptions(
                [
                    '--name',
                    'Test TV',
                    '--model=Chromecast Ultra',
                    '--id',
                    '0123456789ABCDEF0123456789ABCDEF',
                    '--port',
                    '18009',
                    '--status-port=0',
                    '--interface',
                    'lo0',
                    '--interface',
                    '192.0.2.7',
                    '--browser',
                    'chromium',
                    '--headless',
                    '--state-dir=/x/y',
                    '--no-mdns',
                    '--help'
                ],
                'my-computer'
            )
        ).toEqual({
            browser: 'chromium',
            headless: true,
            help: true,
            identity: {
                id: '0123456789abcdef0123456789abcdef',
                model: 'Chromecast Ultra',
                name: 'Test TV'
            },
            interfaces: ['lo0', '192.0.2.7'],
            lan: false,
            mdns: false,
            port: 18009,
            stateDir: '/x/y',
            statusPort: 0
        });
    });

    test('take --lan, but not next to --interface', () => {
        expect(parseOptions(['--lan'], 'h')).toMatchObject({
            interfaces: [],
            lan: true
        });
        expect(() =>
            parseOptions(['--lan', '--interface', 'lo0'], 'h')
        ).toThrow('Use --lan or --interface, not both');
    });

    test('keep the id of a name on one computer, and give another name or computer another', () => {
        const id = (name: string, host: string): string =>
            parseOptions(['--name', name], host).identity.id;

        expect(id('A', 'h')).toBe(id('A', 'h'));
        expect(id('A', 'h')).not.toBe(id('B', 'h'));
        expect(id('A', 'h')).not.toBe(id('A', 'i'));
    });

    test.each([
        [['--port', 'x'], '--port'],
        [['--port', '65536'], '--port'],
        [['--status-port', '-1'], '--status-port'],
        [['--id', 'abc'], '--id'],
        [['--name', ''], '--name'],
        [['--model', ''], '--model'],
        [['--state-dir', ''], '--state-dir'],
        [['--model', '漢'.repeat(11)], '--model'],
        [['--browser', 'firefox'], '--browser'],
        [['--what'], '--what']
    ])('refuse %j', (argv, flag) => {
        expect(() => parseOptions(argv, 'h')).toThrow(flag);
    });

    test('measure a model name in bytes, and only the part that becomes a label', () => {
        const model = (name: string): string =>
            parseOptions(['--model', name], 'h').identity.model;

        expect(model('漢'.repeat(10))).toBe('漢'.repeat(10));
        expect(model('x'.repeat(200))).toBe('x'.repeat(200));
    });

    test('keep credentials in the state folder of the user', () => {
        const usual = join('/home/u', '.local', 'state', 'dish-cast-bridge');

        expect(defaultStateDir(undefined, '/home/u')).toBe(usual);
        expect(defaultStateDir('relative', '/home/u')).toBe(usual);
        expect(defaultStateDir('/s', '/home/u')).toBe(
            join('/s', 'dish-cast-bridge')
        );
    });

    test('are all in the help text', () => {
        for (const flag of [
            'name',
            'model',
            'id',
            'port',
            'status-port',
            'state-dir',
            'interface',
            'lan',
            'browser',
            'headless',
            'no-mdns',
            'help'
        ]) {
            expect(USAGE).toContain(`--${flag}`);
        }
    });
});

describe('interfaces', () => {
    const byDefault = { interfaces: [], lan: false };
    const onLan = { interfaces: [], lan: true };

    test('are loopback only unless asked otherwise', () => {
        expect(chooseInterfaces(byDefault, ALL, null)).toEqual([LOOPBACK]);
        expect(chooseInterfaces(byDefault, ALL, LAN.address)).toEqual([
            LOOPBACK
        ]);
    });

    test('add the one with the default route for --lan, which must exist', () => {
        expect(chooseInterfaces(onLan, ALL, LAN.address)).toEqual([
            LOOPBACK,
            LAN
        ]);
        expect(() => chooseInterfaces(onLan, ALL, null)).toThrow(
            '--lan needs a network connection'
        );
    });

    test('can be named by name or by address, each once', () => {
        expect(
            chooseInterfaces(
                { interfaces: ['198.51.100.7', 'lo0', 'utun4'], lan: false },
                ALL,
                null
            )
        ).toEqual([LOOPBACK, OTHER]);
    });

    test('must exist', () => {
        expect(() =>
            chooseInterfaces({ interfaces: ['en9'], lan: false }, ALL, null)
        ).toThrow('en9');
        expect(() => chooseInterfaces(byDefault, [LAN], null)).toThrow(
            'No IPv4 interface'
        );
    });

    test('are named at the start, with a warning when others can reach them', () => {
        expect(describeListening([LOOPBACK], 8009)).toEqual([
            'Listening on 127.0.0.1:8009 (lo0).'
        ]);
        expect(describeListening([LOOPBACK, LAN], 8009)).toEqual([
            'Listening on 127.0.0.1:8009 (lo0) and 192.0.2.7:8009 (en0).',
            'Anyone on that network can launch the receiver on this computer.'
        ]);
    });
});
