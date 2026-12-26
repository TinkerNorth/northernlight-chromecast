import { describe, expect, test } from 'vitest';
import {
    createFrameReader,
    encodeFrame,
    MAX_FRAME_BODY_BYTES
} from '../frames.ts';

/**
 * Frame a body that is known to fit.
 * @param body - Message body.
 * @returns The frame.
 */
function frame(body: Uint8Array): Uint8Array {
    return encodeFrame(body) ?? expect.fail('the body does not fit a frame');
}

describe('CASTV2 framing', () => {
    test('prefixes the body with its length, big-endian', () => {
        expect([...frame(Uint8Array.of(9, 8, 7))]).toEqual([
            0, 0, 0, 3, 9, 8, 7
        ]);
        expect([...frame(new Uint8Array(258)).subarray(0, 4)]).toEqual([
            0, 0, 1, 2
        ]);
    });

    test('takes a body of 65536 bytes and refuses a longer or an empty one', () => {
        expect(frame(new Uint8Array(MAX_FRAME_BODY_BYTES))).toHaveLength(
            MAX_FRAME_BODY_BYTES + 4
        );
        expect(
            encodeFrame(new Uint8Array(MAX_FRAME_BODY_BYTES + 1))
        ).toBeNull();
        expect(encodeFrame(new Uint8Array(0))).toBeNull();
    });

    test('finds frames that arrive in pieces and several at once', () => {
        const reader = createFrameReader();
        const stream = Buffer.concat([
            frame(Uint8Array.of(1)),
            frame(Uint8Array.of(2, 3)),
            frame(Uint8Array.of(4))
        ]);

        expect(reader.push(stream.subarray(0, 2)).frames).toEqual([]);
        expect(reader.push(stream.subarray(2, 9)).frames).toEqual([
            Uint8Array.of(1)
        ]);
        expect(reader.push(stream.subarray(9))).toEqual({
            broken: false,
            frames: [Uint8Array.of(2, 3), Uint8Array.of(4)]
        });
    });

    test.each([
        ['zero', 0],
        ['one more than the limit', MAX_FRAME_BODY_BYTES + 1]
    ])('stays broken after a length of %s', (_case, length) => {
        const reader = createFrameReader();
        const head = Buffer.alloc(4);

        head.writeUInt32BE(length);

        expect(
            reader.push(Buffer.concat([frame(Uint8Array.of(1)), head]))
        ).toEqual({ broken: true, frames: [Uint8Array.of(1)] });
        expect(reader.push(frame(Uint8Array.of(1)))).toEqual({
            broken: true,
            frames: []
        });
    });
});
