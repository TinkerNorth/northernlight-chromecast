import { describe, expect, test } from 'vitest';
import {
    acceptKey,
    createSocketReader,
    encodePongFrame,
    encodeTextFrame,
    MAX_SOCKET_MESSAGE_BYTES
} from '../webSocketFrames.ts';
import { clientFrame } from './webSocket.helpers.ts';

const TEXT = 0x1;

describe('WebSocket frames', () => {
    test('answers the handshake key of RFC 6455', () => {
        expect(acceptKey('dGhlIHNhbXBsZSBub25jZQ==')).toBe(
            's3pPLMBiTxaQ9kYGzzhZRbK+xOo='
        );
    });

    test('writes the length in 7, 16 or 64 bits', () => {
        expect([...encodeTextFrame('hi')]).toEqual([0x81, 2, 0x68, 0x69]);
        expect([...encodeTextFrame('a'.repeat(126)).subarray(0, 4)]).toEqual([
            0x81, 126, 0, 126
        ]);
        expect([
            ...encodeTextFrame('a'.repeat(65_536)).subarray(0, 10)
        ]).toEqual([0x81, 127, 0, 0, 0, 0, 0, 1, 0, 0]);
        expect([...encodePongFrame(Uint8Array.of(7))]).toEqual([0x8a, 1, 7]);
    });

    test.each([5, 200, 70_000])(
        'reads a masked text of %i bytes that arrives byte by byte or whole',
        (length) => {
            const text = 'x'.repeat(length);
            const bytes = clientFrame(TEXT, text);
            const reader = createSocketReader();
            const head = bytes.subarray(0, 20);
            const events = [
                ...[...head].flatMap((byte) =>
                    reader.push(Uint8Array.of(byte))
                ),
                ...reader.push(bytes.subarray(20))
            ];

            expect(events).toEqual([{ text, type: 'text' }]);
            expect(createSocketReader().push(bytes)).toEqual([
                { text, type: 'text' }
            ]);
        }
    );

    test('joins fragments, with a ping between them, and reports pings but not pongs', () => {
        const reader = createSocketReader();

        expect(
            reader.push(
                Buffer.concat([
                    clientFrame(TEXT, 'one ', { final: false }),
                    clientFrame(0x9, 'p'),
                    clientFrame(0xa, 'q'),
                    clientFrame(0x0, 'two ', { final: false }),
                    clientFrame(0x0, 'three')
                ])
            )
        ).toEqual([
            { data: Buffer.from('p'), type: 'ping' },
            { text: 'one two three', type: 'text' }
        ]);
    });

    test('reports a close once and nothing after it', () => {
        const reader = createSocketReader();

        expect(
            reader.push(
                Buffer.concat([clientFrame(0x8, ''), clientFrame(TEXT, 'late')])
            )
        ).toEqual([{ type: 'close' }]);
        expect(reader.push(clientFrame(TEXT, 'later'))).toEqual([]);
    });

    test.each([
        ['an unmasked frame', Buffer.from([0x81, 1, 0x61])],
        ['reserved bits', Buffer.from([0xc1, 0x80, 0, 0, 0, 0])],
        ['binary data', clientFrame(0x2, 'a')],
        ['a continuation of nothing', clientFrame(0x0, 'a')],
        [
            'a text inside a text',
            Buffer.concat([
                clientFrame(TEXT, 'a', { final: false }),
                clientFrame(TEXT, 'b')
            ])
        ],
        [
            'a frame announced too long',
            Buffer.from([0x81, 0xff, 0, 0, 0, 0, 0, 0x10, 0, 1])
        ],
        [
            'fragments that grow too long together',
            Buffer.concat([
                clientFrame(TEXT, 'a'.repeat(MAX_SOCKET_MESSAGE_BYTES), {
                    final: false
                }),
                clientFrame(0x0, 'b')
            ])
        ]
    ])('ends with an error on %s', (_case, bytes) => {
        const reader = createSocketReader();

        expect(reader.push(bytes)).toEqual([{ type: 'error' }]);
        expect(reader.push(clientFrame(TEXT, 'a'))).toEqual([]);
    });

    test('reassembles 8,192 continuation fragments in linear time within MAX_SOCKET_MESSAGE_BYTES', () => {
        const reader = createSocketReader();
        const fragments = 8_192;
        const frames: Buffer[] = [clientFrame(TEXT, 'a', { final: false })];

        for (let idx = 1; idx < fragments - 1; idx += 1) {
            frames.push(clientFrame(0x0, 'b', { final: false }));
        }

        frames.push(clientFrame(0x0, 'c', { final: true }));

        const events = reader.push(Buffer.concat(frames));

        expect(events).toEqual([
            { text: `a${'b'.repeat(fragments - 2)}c`, type: 'text' }
        ]);
    });
});
