import { describe, expect, test } from 'vitest';
import {
    decodeCastMessage,
    encodeCastMessage,
    type CastMessage
} from '../castMessage.ts';

const PING: CastMessage = {
    destinationId: 'receiver-0',
    namespace: 'n',
    payload: { kind: 'string', text: '{}' },
    sourceId: 'sender-0'
};

/** The bytes of PING, written out field by field. */
const PING_BYTES = Buffer.from(
    [
        '0800',
        `1208${Buffer.from('sender-0').toString('hex')}`,
        `1a0a${Buffer.from('receiver-0').toString('hex')}`,
        '22016e',
        '2800',
        '32027b7d'
    ].join(''),
    'hex'
);

describe('CastMessage codec', () => {
    test('writes the field numbers of cast_channel.proto', () => {
        expect(Buffer.from(encodeCastMessage(PING)).toString('hex')).toBe(
            PING_BYTES.toString('hex')
        );
        expect(decodeCastMessage(PING_BYTES)).toEqual(PING);
    });

    test('carries bytes in payload_binary and text longer than one varint byte', () => {
        const binary: CastMessage = {
            ...PING,
            payload: { bytes: Uint8Array.of(0, 255, 7), kind: 'binary' }
        };
        const long: CastMessage = {
            ...PING,
            payload: { kind: 'string', text: 'é'.repeat(20_000) }
        };

        expect(decodeCastMessage(encodeCastMessage(binary))).toEqual(binary);
        expect(decodeCastMessage(encodeCastMessage(long))).toEqual(long);
    });

    test('skips fields it does not know, of every wire type', () => {
        const unknown = Buffer.from(
            [
                '4001',
                '4801',
                `51${'00'.repeat(8)}`,
                `5d${'00'.repeat(4)}`,
                '620161'
            ].join(''),
            'hex'
        );

        expect(decodeCastMessage(Buffer.concat([PING_BYTES, unknown]))).toEqual(
            PING
        );
    });

    test('lets the last value of a repeated field win', () => {
        expect(
            decodeCastMessage(
                Buffer.concat([PING_BYTES, Buffer.from('220178', 'hex')])
            )
        ).toEqual({ ...PING, namespace: 'x' });
    });

    test.each([
        ['an empty body', ''],
        ['a protocol version nobody defined', '0804'],
        ['a payload type nobody defined', '2802'],
        ['binary announced, text sent', '2801'],
        ['text that is not UTF-8', '3202c328'],
        ['a source id that is not UTF-8', '1202c328'],
        ['a field number of zero', '0000'],
        ['a varint that never ends', `08${'ff'.repeat(12)}`],
        ['a tag that never ends', 'ff'.repeat(12)],
        ['a length that runs past the end', '32ff01'],
        ['a length that never ends', `32${'ff'.repeat(12)}`],
        ['a group, which protobuf dropped', '3b']
    ])('refuses %s', (_case, hex) => {
        const tail = Buffer.from(hex, 'hex');

        expect(
            decodeCastMessage(
                tail.byteLength === 0 ? tail : Buffer.concat([PING_BYTES, tail])
            )
        ).toBeNull();
    });

    test.each([1, 2, 3, 4, 5, 6])(
        'refuses a message without field %i',
        (missing) => {
            const fields = [
                '0800',
                `1208${Buffer.from('sender-0').toString('hex')}`,
                `1a0a${Buffer.from('receiver-0').toString('hex')}`,
                '22016e',
                '2800',
                '32027b7d'
            ];

            expect(
                decodeCastMessage(
                    Buffer.from(
                        fields
                            .filter((_field, index) => index !== missing - 1)
                            .join(''),
                        'hex'
                    )
                )
            ).toBeNull();
        }
    );
});
