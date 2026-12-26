import { afterAll, describe, expect, test } from 'vitest';
import {
    createPrng,
    objectPrototypeKeys,
    POLLUTION_KEYS,
    type Prng
} from '../../test/prng';
import { parseCommand, type ParsedCommand } from '../protocol';

const SEEDS: readonly number[] = [1, 7, 42, 0xdeadbeef];
const ITERATIONS = 400;
const PROTOTYPE_KEYS = objectPrototypeKeys();

const COMMAND_TYPES: readonly string[] = [
    'PING',
    'PROBE',
    'STOP',
    'STREAM_ANSWER',
    'STREAM_ICE',
    'STREAM_OVERLAY',
    'STREAM_START',
    'STREAM_STATS',
    'STREAM_STOP',
    'STREAM_SYNC_DELAY'
];

const TEMPLATES: readonly Readonly<Record<string, unknown>>[] = [
    { requestId: 'r-1', type: 'PING' },
    { requestId: 'r-2', type: 'PROBE' },
    { type: 'STOP' },
    { reason: 'appExited', type: 'STOP' },
    { reason: 'closed', type: 'STOP' },
    { reason: 'failed', type: 'STOP' },
    { reason: 'stopped', type: 'STOP' },
    {
        audio: true,
        audioRender: 'webaudio',
        captureStrategy: 'virtual',
        dcAudio: true,
        frameKeepalive: true,
        hintMs: 20,
        mode: 'webcodecs-dc',
        overlay: 'pinned',
        present: 'raf',
        render: 'webgl2',
        requestId: 's-1',
        type: 'STREAM_START',
        unorderedVideo: true,
        videoSyncDelayMs: 80
    },
    {
        requestId: 'a-1',
        sdp: 'v=0\r\n',
        sessionId: 's-1',
        type: 'STREAM_ANSWER'
    },
    {
        candidate: 'candidate:1 1 UDP 1 192.0.2.1 5000 typ host',
        requestId: null,
        sdpMid: '0',
        sdpMLineIndex: 0,
        sessionId: 's-1',
        type: 'STREAM_ICE'
    },
    { requestId: 'm-1', type: 'STREAM_STATS' },
    { requestId: 'x-1', type: 'STREAM_STOP' },
    { overlay: 'pinned', requestId: 'o-1', type: 'STREAM_OVERLAY' },
    { overlayMode: 'off', requestId: 'o-2', type: 'STREAM_OVERLAY' },
    { requestId: 'd-1', type: 'STREAM_SYNC_DELAY', videoSyncDelayMs: 120 }
];

/**
 * Pick a key to mutate: an existing template key, a pollution key or noise.
 * @param prng - Seeded generator.
 * @param template - Command template being mutated.
 * @returns Property key.
 */
function mutationKey(
    prng: Prng,
    template: Readonly<Record<string, unknown>>
): string {
    const roll = prng.float();

    if (roll < 0.6) {
        return prng.pick(Object.keys(template));
    }

    return roll < 0.8 ? prng.pick(POLLUTION_KEYS) : prng.string(10);
}

/**
 * Build a hostile variant of a valid command by overwriting, deleting or
 * adding keys with random JSON-like values (own properties only, as
 * JSON.parse would create them).
 * @param prng - Seeded generator.
 * @returns Mutated command candidate.
 */
function mutatedCommand(prng: Prng): Record<string, unknown> {
    const template = prng.pick(TEMPLATES);
    const entries = new Map(Object.entries(template));
    const mutations = prng.int(0, 4);

    for (let index = 0; index < mutations; index += 1) {
        const key = mutationKey(prng, template);

        if (prng.bool(0.2)) {
            entries.delete(key);
        } else {
            entries.set(key, prng.jsonValue(2));
        }
    }

    return Object.fromEntries(entries);
}

/**
 * Assert the parseCommand contract for one input: it never throws, returns a
 * frozen result, refusals carry a string error and a string-or-null
 * requestId, and accepted commands are frozen with a known type.
 * @param input - Untrusted sender payload.
 * @param label - Seed and iteration for reproducing a failure.
 * @returns The parse result.
 */
function expectContract(input: unknown, label: string): ParsedCommand {
    let result: ParsedCommand | undefined;

    expect(() => {
        result = parseCommand(input);
    }, label).not.toThrow();

    if (result === undefined) {
        throw new Error(`${label}: parseCommand returned nothing`);
    }

    expect(Object.isFrozen(result), label).toBe(true);

    if (result.ok) {
        expect(Object.isFrozen(result.command), label).toBe(true);
        expect(COMMAND_TYPES, label).toContain(result.command.type);
    } else {
        expect(typeof result.error, label).toBe('string');
        expect(result.error.length, label).toBeGreaterThan(0);
        expect(
            result.requestId === null || typeof result.requestId === 'string',
            label
        ).toBe(true);
    }

    return result;
}

describe('parseCommand seeded fuzzing', () => {
    afterAll(() => {
        expect(objectPrototypeKeys()).toEqual(PROTOTYPE_KEYS);
    });

    test.each(SEEDS)(
        'survives arbitrary JSON-like payloads (seed %i)',
        (seed) => {
            const prng = createPrng(seed);

            for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
                expectContract(
                    prng.jsonValue(3),
                    `seed ${seed} iteration ${iteration}`
                );
            }
        }
    );

    test.each(SEEDS)(
        'keeps the contract for mutated valid commands (seed %i)',
        (seed) => {
            const prng = createPrng(seed);

            for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
                const input = mutatedCommand(prng);
                const label = `seed ${seed} iteration ${iteration} input ${JSON.stringify(input)}`;
                const result = expectContract(input, label);

                if (result.ok) {
                    expect(result.command.type, label).toBe(
                        Reflect.get(input, 'type')
                    );
                }
            }
        }
    );

    test('never reads command fields through the prototype chain', () => {
        for (const template of TEMPLATES) {
            const inherited: unknown = Object.create(template);
            const result = expectContract(inherited, 'inherited template');

            expect(result.ok).toBe(false);
        }
    });

    test('ignores __proto__, constructor and prototype payloads without polluting Object.prototype', () => {
        const payloads = [
            '{"type":"PING","requestId":"p","__proto__":{"polluted":true,"type":"STOP"}}',
            '{"type":"PING","constructor":{"prototype":{"polluted":true}}}',
            '{"type":"STREAM_SYNC_DELAY","videoSyncDelayMs":10,"__proto__":{"videoSyncDelayMs":999}}',
            '{"__proto__":{"type":"STOP"}}',
            '{"type":"__proto__"}',
            '{"type":"constructor","prototype":{"polluted":true}}'
        ];

        for (const payload of payloads) {
            const parsed: unknown = JSON.parse(payload);

            expectContract(parsed, payload);
        }

        expect(Reflect.get({}, 'polluted')).toBeUndefined();
        expect(expectContract(JSON.parse(payloads[0] ?? '{}'), 'ping').ok).toBe(
            true
        );
        expect(expectContract(JSON.parse(payloads[3] ?? '{}'), 'stop').ok).toBe(
            false
        );
        expect(
            expectContract(JSON.parse(payloads[2] ?? '{}'), 'delay')
        ).toEqual({
            command: {
                requestId: null,
                type: 'STREAM_SYNC_DELAY',
                videoSyncDelayMs: 10
            },
            ok: true
        });
    });

    test('refuses non-object payloads, huge strings and hostile numbers', () => {
        const prng = createPrng(99);
        const inputs: unknown[] = [
            undefined,
            null,
            '',
            'PING',
            '{"type":"PING"}',
            [],
            [{ type: 'PING' }],
            Number.NaN,
            Symbol('ping'),
            (): string => 'PING',
            new Map([['type', 'PING']]),
            { requestId: 'x'.repeat(100_000), type: 'PING' },
            { type: 'STREAM_SYNC_DELAY', videoSyncDelayMs: Number.NaN },
            { type: 'STREAM_SYNC_DELAY', videoSyncDelayMs: Infinity },
            { type: 'STREAM_SYNC_DELAY', videoSyncDelayMs: 2 ** 53 },
            {
                sdp: 'x'.repeat(1_000_000),
                sessionId: 's',
                type: 'STREAM_ANSWER'
            }
        ];

        for (let index = 0; index < 64; index += 1) {
            inputs.push({
                type: 'STREAM_SYNC_DELAY',
                videoSyncDelayMs: prng.hostileNumber()
            });
        }

        inputs.forEach((input, index) => {
            const result = expectContract(input, `input ${index}`);

            if (index < 11) {
                expect(result.ok, `input ${index}`).toBe(false);
            }
        });
    });
});
