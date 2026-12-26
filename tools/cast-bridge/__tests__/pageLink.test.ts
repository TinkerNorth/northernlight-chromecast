import { runInNewContext, Script } from 'node:vm';
import { describe, expect, test } from 'vitest';
import { createPrng, objectPrototypeKeys } from '../../../src/test/prng.ts';
import { LINK_SCRIPT, parsePageMessage } from '../pageLink.ts';

const SEED = 0x70_61_67_65;

const PEER_LISTENERS: (() => void)[] = [];
let peerStatsCalls = 0;

/** Minimal RTCPeerConnection stand-in for testing LINK_SCRIPT peer cleanup. */
class FakeLinkPeerConnection {
    public connectionState = 'connected';

    public addEventListener(event: string, fn: () => void): void {
        if (event === 'connectionstatechange') {
            PEER_LISTENERS.push(fn);
        }
    }

    public close(): void {
        this.connectionState = 'closed';
    }

    public async getStats(): Promise<Map<string, unknown>> {
        peerStatsCalls += 1;

        return Promise.resolve(new Map<string, unknown>());
    }
}

const VALID: readonly unknown[] = [
    { namespaces: ['urn:x-cast:a'], type: 'started' },
    { namespace: 'n', senderId: null, text: '{}', type: 'send' },
    { namespace: 'n', senderId: 'c1:sender-0', text: '{}', type: 'send' },
    { text: 'Ready', type: 'applicationState' },
    { type: 'stop' },
    { id: 3, media: { video: null }, type: 'media' }
];

describe('page link', () => {
    test.each(VALID)('takes %j as it is', (message) => {
        expect(parsePageMessage(JSON.stringify(message))).toEqual(message);
    });

    test.each([
        ['text that is not JSON', '{'],
        ['a list', '[]'],
        ['null', 'null'],
        ['an unknown type', '{"type":"hello"}'],
        ['namespaces that are not text', '{"type":"started","namespaces":[1]}'],
        ['no namespaces', '{"type":"started"}'],
        [
            'a sender id that is a number',
            '{"type":"send","senderId":1,"namespace":"n","text":""}'
        ],
        ['no namespace', '{"type":"send","senderId":null,"text":""}'],
        ['no text', '{"type":"send","senderId":null,"namespace":"n"}'],
        ['a state without text', '{"type":"applicationState"}'],
        ['media without an id', '{"type":"media","media":{}}'],
        ['media that is not an object', '{"type":"media","id":1,"media":1}']
    ])('refuses %s', (_case, text) => {
        expect(parsePageMessage(text)).toBeNull();
    });

    test('damaged and random messages never throw and never pollute a prototype', () => {
        const prng = createPrng(SEED);
        const before = objectPrototypeKeys();

        for (let index = 0; index < 3000; index += 1) {
            const base = prng.pick(VALID);
            const mutated =
                typeof base === 'object' && base !== null && prng.bool(0.7)
                    ? {
                          ...base,
                          [prng.pick([
                              'id',
                              'media',
                              'namespace',
                              'namespaces',
                              'senderId',
                              'text',
                              'type'
                          ])]: prng.jsonValue(2)
                      }
                    : prng.jsonValue(3);
            const parsed = parsePageMessage(
                JSON.stringify({ mutated }.mutated)
            );

            if (parsed !== null) {
                expect(
                    parsePageMessage(JSON.stringify(parsed)),
                    `seed ${prng.seed} iteration ${index}`
                ).toEqual(parsed);
            }
        }

        expect(objectPrototypeKeys()).toEqual(before);
    });

    test('the script is valid JavaScript that reads its address from the page and holds none', () => {
        expect(LINK_SCRIPT).toContain(
            'new WebSocket(window.__bridgeSocketUrl)'
        );
        expect(LINK_SCRIPT).not.toContain('ws:');
        expect(() => new Script(LINK_SCRIPT)).not.toThrow();
    });

    /**
     * Run the script in a page of its own.
     * @returns What the receiver was told, and how to tell the page something.
     */
    function runScript(): {
        readonly events: unknown[];
        readonly tell: (command: unknown) => void;
    } {
        const events: unknown[] = [];
        const link: { onmessage?: (event: { readonly data: string }) => void } =
            {};
        const cast = {
            deliver: (...message: readonly unknown[]): void => {
                events.push(message);
            },
            emit: (name: string, details: unknown): void => {
                events.push([name, details]);
            },
            observe: (): void => undefined,
            setSenders: (senders: readonly string[]): void => {
                events.push(senders);
            }
        };

        runInNewContext(LINK_SCRIPT, {
            WebSocket: function WebSocket(): unknown {
                return link;
            },
            window: { __testCast: cast, RTCPeerConnection: Object }
        });
        events.length = 0;

        return {
            events,
            tell: (command): void => {
                link.onmessage?.({ data: JSON.stringify(command) });
            }
        };
    }

    test('the script reads the JSON a sender sent, as CAF does', () => {
        const { events, tell } = runScript();

        tell({
            namespace: 'urn:x-cast:a',
            senderId: 'connection-1:sender-0',
            text: '{ "at": 1e3, "type" : "PING" }',
            type: 'message'
        });
        expect(JSON.parse(JSON.stringify(events))).toEqual([
            [
                'urn:x-cast:a',
                'connection-1:sender-0',
                { at: 1000, type: 'PING' }
            ]
        ]);
    });

    test('the script tells the receiver who left, from the list of those that stay', () => {
        const { events, tell } = runScript();

        for (const senderId of ['a', 'b', 'c']) {
            tell({
                senderId,
                senders: ['a', 'b', 'c'],
                type: 'senderConnected'
            });
        }

        events.length = 0;
        // Nobody heard of d: what it sent was thrown away.
        tell({ reason: 'unknown', senders: ['b', 'd'], type: 'sendersLeft' });
        tell({ reason: 'unknown', senders: ['b'], type: 'sendersLeft' });
        expect(JSON.parse(JSON.stringify(events))).toEqual([
            ['b', 'd'],
            ['senderdisconnected', { reason: 'unknown', senderId: 'a' }],
            ['senderdisconnected', { reason: 'unknown', senderId: 'c' }],
            ['b']
        ]);
    });

    test('drops closed RTCPeerConnections on close() and connectionstatechange so peers never leak', async () => {
        PEER_LISTENERS.length = 0;
        peerStatsCalls = 0;

        const sent: string[] = [];
        const link: {
            onmessage?: (event: { readonly data: string }) => void;
            readyState: number;
            send: (text: string) => void;
        } = {
            readyState: 1,
            send: (text: string): void => {
                sent.push(text);
            }
        };
        const sandbox = {
            document: { querySelector: (): null => null },
            setTimeout: (fn: () => void): void => {
                fn();
            },
            WebSocket: Object.assign(
                function WebSocket(): unknown {
                    return link;
                },
                { OPEN: 1 }
            ),
            window: {
                __testCast: {
                    deliver: (): void => undefined,
                    emit: (): void => undefined,
                    observe: (): void => undefined,
                    setSenders: (): void => undefined
                },
                RTCPeerConnection: FakeLinkPeerConnection
            }
        };

        runInNewContext(LINK_SCRIPT, sandbox);

        const WrappedPc = sandbox.window.RTCPeerConnection;
        const pcByClose = new WrappedPc();
        const pcByEvent = new WrappedPc();

        pcByClose.close();
        pcByEvent.connectionState = 'closed';
        PEER_LISTENERS[1]?.();

        link.onmessage?.({ data: JSON.stringify({ id: 7, type: 'media' }) });
        await Promise.resolve();
        await Promise.resolve();

        expect(peerStatsCalls).toBe(0);
        expect(sent.map((text): unknown => JSON.parse(text))).toContainEqual({
            id: 7,
            media: { audio: null, video: null },
            type: 'media'
        });
    });
});
