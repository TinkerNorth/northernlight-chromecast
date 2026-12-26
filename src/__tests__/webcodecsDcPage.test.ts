import { describe, expect, it } from 'vitest';
import {
    decodeClockPacket,
    DHPP_KIND_PING,
    DHPP_KIND_PONG,
    DHPP_PACKET_BYTES,
    encodeClockPacket
} from '../domain/dhpp';
import {
    decodeDhwaPacket,
    DHWA_FLAG,
    DHWA_HEADER_BYTES,
    encodeDhwaPacket,
    lookupDhwaCodec
} from '../domain/dhwa';
import {
    chunkDhwcFrame,
    decodeDhwcChunk,
    DHWC_FLAG,
    DHWC_HEADER_BYTES,
    DHWC_MAX_CHUNK_PAYLOAD,
    DHWC_MAX_MESSAGE_BYTES,
    encodeDhwcChunk,
    lookupDhwcCodec,
    type DhwcChunkMessage,
    type DhwcCodecSpec
} from '../domain/dhwc';
import { createFrameReassembler } from '../domain/dhwcReassembly';
import { OPUS_SURROUND_5_1 } from '../domain/opusHead';
import { parseCommand } from '../domain/protocol';
import {
    dcRequest,
    flush
} from '../stream/__tests__/webcodecsDcSession.helpers';
import type { StreamStartRequest } from '../stream/types';
import { startWebCodecsDcSession } from '../stream/webcodecsDcSession';
import {
    createFakeStage,
    createFakeStreamEnv,
    type FakeDataChannel,
    type FakeStreamEnv
} from '../test/fakeStreamScope';
import {
    inlineCodeSpans,
    markdownSection,
    readRepoFile,
    stringUnionMembers
} from './architecture.helpers';
import {
    layOut,
    numbersIn,
    PAGE,
    readExample,
    readIgnored,
    readLayout,
    readTable,
    sizeOf
} from './webcodecsDcPage.helpers';

const CLOCK = '### DHPP, the clock';
const PICTURE = '### DHWC, the picture';
const SOUND = '### DHWA, the sound';

const EVERY_BYTE = Array.from({ length: 256 }, (_value, byte) => byte);
const PAYLOAD = [7, 8, 9];

const PICTURE_VALUES = {
    chunkCount: 5,
    chunkIdx: 3,
    codec: 4,
    flags: 2,
    frameId: 0xfe_dc_ba_98,
    hostDrawMs: 1234.5,
    payloadLen: 3
};
const CLOCK_VALUES = {
    clientT0Ms: 12.5,
    hostNowMs: 99.25,
    kind: 2,
    seq: 0x01_02_03_04
} as const;
const SOUND_VALUES = {
    channels: 6,
    codec: 2,
    flags: 1,
    frameId: 0xfe_dc_ba_98,
    hostCaptureMs: 77.5,
    payloadLen: 3,
    sampleRate: 44_100
} as const;

type Values = Readonly<Record<string, number>>;

/** Messages that break a rule, by what the page calls them. */
type Broken = ReadonlyMap<string, readonly Uint8Array[]>;

interface Running {
    readonly channel: (label: string) => FakeDataChannel;
    readonly env: FakeStreamEnv;
    readonly metrics: () => Promise<object>;
    readonly requests: readonly unknown[];
}

/**
 * Start a session in this mode.
 * @param overrides - Fields of STREAM_START.
 * @returns The session's channels and what stands around it.
 */
async function start(
    overrides: Partial<StreamStartRequest> = {}
): Promise<Running> {
    const env = createFakeStreamEnv();
    const requests: unknown[] = [];
    const { session } = await startWebCodecsDcSession(
        env.scope,
        createFakeStage().port,
        dcRequest({
            onKeyframeRequest: (request) => {
                requests.push(request);
            },
            ...overrides
        })
    );

    return {
        channel: (label): FakeDataChannel => {
            const found = env.pcs[0]?.channels.find(
                (channel) => channel.label === label
            );

            if (found === undefined) {
                throw new Error(`The receiver opened no channel ${label}`);
            }

            return found;
        },
        env,
        metrics: async (): Promise<object> =>
            (await session.getMetrics()).metrics ?? {},
        requests
    };
}

/**
 * Write the values of a record the way the page does.
 * @param record - A record.
 * @returns The same names with the text of each value.
 */
function asWritten(record: object): Readonly<Record<string, string>> {
    return Object.fromEntries(
        Object.entries(record).map(([name, value]) => [name, String(value)])
    );
}

/**
 * Read pairs of a name and a value.
 * @param pairs - The pairs.
 * @returns The value of each name.
 */
function asRecord(
    pairs: readonly (readonly string[])[]
): Readonly<Record<string, string>> {
    return Object.fromEntries(
        pairs.map(([name = '', value = '']) => [name, value])
    );
}

/**
 * Lay out a chunk of a picture.
 * @param values - What is different from PICTURE_VALUES.
 * @param payload - Its part of the frame.
 * @returns The message.
 */
function layPicture(
    values: Values = {},
    payload: readonly number[] = PAYLOAD
): Uint8Array {
    return layOut(
        readLayout(PICTURE),
        { ...PICTURE_VALUES, payloadLen: payload.length, ...values },
        payload
    );
}

/**
 * Lay out a clock message.
 * @param values - What is different from CLOCK_VALUES.
 * @returns The message.
 */
function layClock(values: Values = {}): Uint8Array {
    return layOut(readLayout(CLOCK), { ...CLOCK_VALUES, ...values });
}

/**
 * Lay out a packet of sound.
 * @param values - What is different from SOUND_VALUES.
 * @returns The message.
 */
function laySound(values: Values = {}): Uint8Array {
    return layOut(readLayout(SOUND), { ...SOUND_VALUES, ...values }, PAYLOAD);
}

/**
 * Find what the page writes about one field.
 * @param heading - The heading of its message.
 * @param name - The field.
 * @returns Its cell in the last column.
 */
function valueOf(heading: string, name: string): string {
    return (
        readLayout(heading).find((field) => field.name === name)?.value ?? ''
    );
}

/**
 * Change each byte of the magic, one at a time.
 * @param message - A message.
 * @returns Four messages.
 */
function spoilMagic(message: Uint8Array): readonly Uint8Array[] {
    return [0, 1, 2, 3].map((at) =>
        message.map((byte, index) => (index === at ? byte ^ 1 : byte))
    );
}

/**
 * Find the messages a decoder reads although they break a rule.
 * @param broken - The messages.
 * @param decode - The decoder.
 * @returns What the page calls them.
 */
function findRead(
    broken: Broken,
    decode: (message: Uint8Array) => unknown
): readonly string[] {
    return [...broken]
        .filter(([, messages]) =>
            messages.some((message) => decode(message) !== null)
        )
        .map(([name]) => name);
}

describe('how docs/WEBCODECS_DC.md lays the messages out', () => {
    it.each([
        [PICTURE, DHWC_HEADER_BYTES],
        [CLOCK, DHPP_PACKET_BYTES],
        [SOUND, DHWA_HEADER_BYTES]
    ])('%s: accounts for every byte of the header', (heading, headerBytes) => {
        let at = 0;

        for (const field of readLayout(heading)) {
            expect(field.at, field.name).toBe(at);
            at += sizeOf(field.type);
        }

        expect(at).toBe(headerBytes);
    });

    it('is how the receiver reads them and writes them', () => {
        const payload = Uint8Array.from(PAYLOAD);

        expect(decodeDhwcChunk(layPicture())).toEqual({
            ...PICTURE_VALUES,
            payload
        });
        expect(encodeDhwcChunk(PICTURE_VALUES, payload)).toEqual(layPicture());
        expect(decodeClockPacket(layClock())).toEqual(CLOCK_VALUES);
        expect(encodeClockPacket(CLOCK_VALUES)).toEqual(layClock());
        expect(decodeDhwaPacket(laySound())).toEqual({
            ...SOUND_VALUES,
            payload
        });
        expect(encodeDhwaPacket(SOUND_VALUES, payload)).toEqual(laySound());
    });

    it('has the limits of the receiver', () => {
        const [slowest = 0, fastest = 0] = numbersIn(
            valueOf(SOUND, 'sampleRate')
        );

        expect(numbersIn(valueOf(PICTURE, 'chunkCount'))).toEqual([1, 255]);
        expect(
            EVERY_BYTE.filter(
                (chunkCount) =>
                    decodeDhwcChunk(layPicture({ chunkCount, chunkIdx: 0 })) !==
                    null
            )
        ).toEqual(EVERY_BYTE.slice(1));
        expect(numbersIn(valueOf(CLOCK, 'kind'))).toEqual([
            DHPP_KIND_PING,
            DHPP_KIND_PONG
        ]);
        expect(numbersIn(valueOf(CLOCK, 'kind'))).toEqual(
            EVERY_BYTE.filter(
                (kind) => decodeClockPacket(layClock({ kind })) !== null
            )
        );
        expect(numbersIn(valueOf(SOUND, 'channels'))).toEqual(
            EVERY_BYTE.filter(
                (channels) => decodeDhwaPacket(laySound({ channels })) !== null
            )
        );
        expect(
            [slowest - 1, slowest, fastest, fastest + 1].map(
                (sampleRate) =>
                    decodeDhwaPacket(laySound({ sampleRate })) !== null
            )
        ).toEqual([false, true, true, false]);
    });

    it('has the flags of the receiver', () => {
        const flags = (heading: string): readonly number[] =>
            inlineCodeSpans(valueOf(heading, 'flags')).map(Number);

        expect(flags(PICTURE)).toEqual([DHWC_FLAG.KEY, DHWC_FLAG.DESC, 0]);
        expect(flags(SOUND)).toEqual([DHWA_FLAG.KEY, DHWA_FLAG.DESC]);
    });

    it('has the sizes the receiver counts with', () => {
        const [, sentence = ''] =
            /\*\*How large:\*\* (.+)$/mu.exec(markdownSection(PAGE, PICTURE)) ??
            [];
        const [message, payload, chunks = 0, frame = 0] = numbersIn(
            sentence.replace(/\(\[.+?\)\)/u, '')
        );
        const largest = {
            codec: 1,
            flags: 0,
            frameId: 0,
            hostDrawMs: 0,
            payload: new Uint8Array(frame)
        };

        expect([message, payload]).toEqual([
            DHWC_MAX_MESSAGE_BYTES,
            DHWC_MAX_CHUNK_PAYLOAD
        ]);
        expect(
            chunkDhwcFrame(largest).map(({ byteLength }) => byteLength)
        ).toEqual(Array.from({ length: chunks }, () => message));
        expect(() =>
            chunkDhwcFrame({
                ...largest,
                payload: new Uint8Array(frame + 1)
            })
        ).toThrow(`max ${chunks}`);
    });

    it('names the codecs the receiver knows, and what each needs', () => {
        const pictures = EVERY_BYTE.map(lookupDhwcCodec).filter(
            (spec) => spec !== null
        );
        const sounds = EVERY_BYTE.map(lookupDhwaCodec).filter(
            (spec) => spec !== null
        );
        const describeFormat = ({ format }: DhwcCodecSpec): string =>
            ({ annexb: 'None', avc: '`avcC`', hevc: '`hvcC`', none: 'None' })[
                format ?? 'none'
            ];

        expect(
            readTable('### Picture codecs').map(([id, name, , needs]) => [
                id,
                name,
                needs
            ])
        ).toEqual(
            pictures.map((spec) => [
                String(spec.id),
                `\`${spec.name}\``,
                describeFormat(spec)
            ])
        );
        expect(
            readTable('### Sound codecs').map(([id, name]) => [id, name])
        ).toEqual(sounds.map(({ id, name }) => [String(id), `\`${name}\``]));
        expect(numbersIn(valueOf(PICTURE, 'codec'))).toEqual([
            1,
            pictures.length
        ]);
        expect(numbersIn(valueOf(SOUND, 'codec'))).toEqual([1, sounds.length]);
    });

    it('has the layout the receiver takes six channels of Opus for', () => {
        const [[, , layout = ''] = []] = readTable('### Sound codecs');

        expect(numbersIn(layout)).toEqual([
            OPUS_SURROUND_5_1.channels,
            1,
            7845,
            OPUS_SURROUND_5_1.streams,
            OPUS_SURROUND_5_1.coupledStreams,
            ...OPUS_SURROUND_5_1.mapping
        ]);
    });
});

describe('what docs/WEBCODECS_DC.md says is ignored', () => {
    it('is not read by the receiver: the picture', () => {
        const broken: Broken = new Map([
            [
                'a message shorter than its header',
                [layPicture().slice(0, 23), new Uint8Array(0)]
            ],
            ['another `magic`', spoilMagic(layPicture())],
            [
                'a `chunkCount` of 0',
                [layPicture({ chunkCount: 0, chunkIdx: 0 })]
            ],
            [
                'a `chunkIdx` not below `chunkCount`',
                [layPicture({ chunkIdx: 5 }), layPicture({ chunkIdx: 255 })]
            ],
            [
                'a `payloadLen` larger than what follows',
                [layPicture({ payloadLen: 4 })]
            ],
            [
                'a `hostDrawMs` that is not finite',
                [
                    layPicture({ hostDrawMs: Infinity }),
                    layPicture({ hostDrawMs: Number.NaN })
                ]
            ]
        ]);

        expect(readIgnored(PICTURE)).toEqual(['a text', ...broken.keys()]);
        expect(findRead(broken, decodeDhwcChunk)).toEqual([]);
    });

    it('is not read by the receiver: the clock', () => {
        const broken: Broken = new Map([
            ['a message shorter than 32 bytes', [layClock().slice(0, 31)]],
            ['another `magic`', spoilMagic(layClock())],
            ['another `kind`', [layClock({ kind: 0 }), layClock({ kind: 3 })]],
            [
                'a time that is not finite',
                [
                    layClock({ clientT0Ms: Infinity }),
                    layClock({ hostNowMs: Number.NaN })
                ]
            ]
        ]);

        expect(readIgnored(CLOCK)).toEqual([
            'a text',
            ...broken.keys(),
            'a ping from the sender'
        ]);
        expect(findRead(broken, decodeClockPacket)).toEqual([]);
    });

    it('is not read by the receiver: the sound', () => {
        const broken: Broken = new Map([
            ['a message shorter than its header', [laySound().slice(0, 23)]],
            ['another `magic`', spoilMagic(laySound())],
            [
                'another number of `channels`',
                [laySound({ channels: 1 }), laySound({ channels: 8 })]
            ],
            [
                'a `sampleRate` outside its limits',
                [laySound({ sampleRate: 0 }), laySound({ sampleRate: 65_535 })]
            ],
            [
                'a `payloadLen` larger than what follows',
                [laySound({ payloadLen: 4 })]
            ],
            [
                'a `hostCaptureMs` that is not finite',
                [laySound({ hostCaptureMs: -Infinity })]
            ]
        ]);

        expect(readIgnored(SOUND)).toEqual(['a text', ...broken.keys()]);
        expect(findRead(broken, decodeDhwaPacket)).toEqual([]);
    });

    it('changes nothing on any channel: a text, and a ping from the sender', async () => {
        const { channel, env, metrics, requests } = await start({
            audio: true,
            unorderedVideo: true
        });
        const before = await metrics();

        for (const [label = ''] of readTable('## Channels')) {
            channel(label.replaceAll('`', '')).emitMessage('a text');
        }

        channel('clock').emitMessage(layClock({ kind: DHPP_KIND_PING }));
        await flush();
        expect(env.encodedVideoChunks).toEqual([]);
        expect(env.encodedAudioChunks).toEqual([]);
        expect(requests).toEqual([]);
        expect(await metrics()).toEqual(before);
        channel('clock').emitMessage(layClock({ kind: DHPP_KIND_PONG }));
        expect(await metrics()).not.toEqual(before);
    });

    it('is no part of its frame: a chunk that came before, and one with another chunkCount', () => {
        const reassembler = createFrameReassembler();
        const chunk = (
            chunkIdx: number,
            chunkCount: number,
            byte: number
        ): DhwcChunkMessage => {
            const decoded = decodeDhwcChunk(
                layPicture({ chunkCount, chunkIdx, flags: 0 }, [byte])
            );

            if (decoded === null) {
                throw new Error('This chunk breaks no rule');
            }

            return decoded;
        };

        expect(reassembler.push(chunk(0, 2, 1))).toBeNull();
        expect(reassembler.push(chunk(0, 2, 9))).toBeNull();
        expect(reassembler.push(chunk(1, 3, 9))).toBeNull();
        expect(reassembler.push(chunk(1, 2, 2))?.payload).toEqual(
            Uint8Array.of(1, 2)
        );
    });

    it('is not read, though the message is: what comes after its end', () => {
        const longer = (message: Uint8Array): Uint8Array =>
            Uint8Array.from([...message, 1, 2, 3]);

        expect(decodeDhwcChunk(longer(layPicture()))).toEqual(
            decodeDhwcChunk(layPicture())
        );
        expect(decodeClockPacket(longer(layClock()))).toEqual(
            decodeClockPacket(layClock())
        );
        expect(decodeDhwaPacket(longer(laySound()))).toEqual(
            decodeDhwaPacket(laySound())
        );
    });
});

describe('what docs/WEBCODECS_DC.md says of the session', () => {
    it.each([
        { audio: false, unorderedVideo: false },
        { audio: false, unorderedVideo: true },
        { audio: true, unorderedVideo: false },
        { audio: true, unorderedVideo: true }
    ])('is which channels it opens, and how, with %o', async (fields) => {
        const { env } = await start(fields);
        const isOpened = (cell: string): boolean =>
            inlineCodeSpans(cell).every((field) =>
                Boolean(Reflect.get(fields, field))
            );

        expect(
            env.pcs[0]?.channels.map(({ init, label }) => [
                `\`${label}\``,
                asWritten(init ?? {})
            ])
        ).toEqual(
            readTable('## Channels')
                .filter(([, opened = '']) => isOpened(opened))
                .map(([label, , options = '']) => [
                    label,
                    asRecord(
                        inlineCodeSpans(options).map((option) =>
                            option.split(': ')
                        )
                    )
                ])
        );
    });

    it('is each field of STREAM_START, and its default', () => {
        const parsed = parseCommand({
            mode: 'webcodecs-dc',
            type: 'STREAM_START'
        });

        expect(asWritten(parsed.ok ? parsed.command : parsed)).toEqual({
            ...asRecord(
                readTable('## Start').map((cells) =>
                    cells.map((cell) => cell.replaceAll('`', ''))
                )
            ),
            mode: 'webcodecs-dc',
            requestId: 'null',
            type: 'STREAM_START'
        });
    });

    it('is each reason to ask for a keyframe', () => {
        expect(
            readTable('## What the receiver asks for')
                .map(([reason = '']) => reason.replaceAll('`', ''))
                .sort()
        ).toEqual(
            stringUnionMembers(
                'protocol.ts',
                readRepoFile('src/domain/protocol.ts'),
                'KeyframeReason'
            )
        );
    });

    it('is each figure it measures', async () => {
        const { metrics } = await start();

        expect(
            readTable('## What the receiver measures')
                .flatMap(([figures = '']) => inlineCodeSpans(figures))
                .sort()
        ).toEqual(Object.keys(await metrics()).sort());
    });
});

describe('the example of docs/WEBCODECS_DC.md', () => {
    const EXAMPLE = readExample();
    const [description, firstHalf, secondHalf, delta, ping, pong] = EXAMPLE.map(
        ({ bytes }) => bytes
    );

    it.each(EXAMPLE)('names every byte of message %#', ({ bytes, parts }) => {
        const picture = decodeDhwcChunk(bytes);
        const fields = readLayout(picture === null ? CLOCK : PICTURE).filter(
            ({ name }) => name !== 'payload'
        );
        const header = parts.slice(0, fields.length);

        expect(
            header.map(({ length, note }) => [length, note.split(' ')[0]])
        ).toEqual(fields.map(({ name, type }) => [sizeOf(type), name]));
        expect(
            asWritten(picture ?? decodeClockPacket(bytes) ?? {})
        ).toMatchObject(
            asRecord(
                header
                    .map(({ note }) => note.split(' '))
                    .filter(({ length }) => length === 2)
            )
        );
        expect(
            parts
                .slice(fields.length)
                .reduce((sum, { length }) => sum + length, 0)
        ).toBe(picture?.payloadLen ?? 0);
    });

    it('is a stream the receiver plays', async () => {
        const { channel, env, requests } = await start({
            unorderedVideo: true
        });

        channel('video').emitMessage(description);
        channel('video').emitMessage(firstHalf);
        channel('video').emitMessage(secondHalf);
        await flush();
        channel('video-u').emitMessage(delta);
        await flush();
        expect(env.decoders[0]?.configs).toEqual([
            expect.objectContaining({
                codec: 'avc1.42c00a',
                description: description?.slice(24)
            })
        ]);
        expect(
            env.encodedVideoChunks.map(({ data, type }) => [type, data])
        ).toEqual([
            [
                'key',
                Uint8Array.from([
                    ...(firstHalf?.slice(24) ?? []),
                    ...(secondHalf?.slice(24) ?? [])
                ])
            ],
            ['delta', delta?.slice(24)]
        ]);
        expect(requests).toEqual([]);
    });

    it('is a ping the receiver sends, and the pong it waits for', async () => {
        const { channel, env, metrics } = await start();
        const clock = channel('clock');

        env.advanceTime(-750);
        clock.emitOpen();
        env.fireIntervals();
        expect(clock.sent[0]).toEqual(ping);
        expect(pong).toEqual(
            layClock({ clientT0Ms: 250, hostNowMs: 1020, seq: 1 })
        );
        env.advanceTime(4);
        clock.emitMessage(pong);
        expect(await metrics()).toMatchObject({ rttMs: 4 });
    });
});
