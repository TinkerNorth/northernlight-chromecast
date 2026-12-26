import { describe, expect, test } from 'vitest';
import {
    chunkDhwcFrame,
    decodeDhwcChunk,
    deriveDhwcCodecCandidates,
    DHWC_CODEC_ID,
    DHWC_FLAG,
    DHWC_HEADER_BYTES,
    DHWC_MAX_CHUNK_PAYLOAD,
    DHWC_MAX_MESSAGE_BYTES,
    encodeDhwcChunk,
    lookupDhwcCodec
} from '../dhwc';

describe('DHWC codec lookup', () => {
    test('looks up all supported wire codec ids and returns null for unknown ids', () => {
        expect(lookupDhwcCodec(DHWC_CODEC_ID.H264_ANNEXB)).toEqual({
            codec: 'avc1.64002a',
            family: 'avc',
            format: 'annexb',
            id: 1,
            name: 'h264_annexb'
        });
        expect(lookupDhwcCodec(DHWC_CODEC_ID.H264_AVCC)?.name).toBe(
            'h264_avcc'
        );
        expect(lookupDhwcCodec(DHWC_CODEC_ID.VP9)?.name).toBe('vp9');
        expect(lookupDhwcCodec(DHWC_CODEC_ID.HEVC_ANNEXB)?.name).toBe(
            'hevc_annexb'
        );
        expect(lookupDhwcCodec(DHWC_CODEC_ID.HEVC_AVCC)?.name).toBe(
            'hevc_avcc'
        );
        expect(lookupDhwcCodec(99)).toBeNull();
        expect(Object.isFrozen(lookupDhwcCodec(1))).toBe(true);
        expect(DHWC_MAX_CHUNK_PAYLOAD).toBe(
            DHWC_MAX_MESSAGE_BYTES - DHWC_HEADER_BYTES
        );
    });

    test('deriveDhwcCodecCandidates parses avcC/hvcC levels and falls back from 4K60 to 1080p60', () => {
        const avcSpec = lookupDhwcCodec(DHWC_CODEC_ID.H264_AVCC);
        const avcAnnexbSpec = lookupDhwcCodec(DHWC_CODEC_ID.H264_ANNEXB);
        const hevcSpec = lookupDhwcCodec(DHWC_CODEC_ID.HEVC_AVCC);
        const vp9Spec = lookupDhwcCodec(DHWC_CODEC_ID.VP9);

        expect(avcSpec).not.toBeNull();
        expect(avcAnnexbSpec).not.toBeNull();
        expect(hevcSpec).not.toBeNull();
        expect(vp9Spec).not.toBeNull();

        if (
            avcSpec !== null &&
            avcAnnexbSpec !== null &&
            hevcSpec !== null &&
            vp9Spec !== null
        ) {
            const avc51 = deriveDhwcCodecCandidates(
                avcSpec,
                new Uint8Array([0x01, 0x64, 0x00, 0x33])
            );

            expect(avc51).toEqual([
                'avc1.640033',
                'avc1.640034',
                'avc1.64002a'
            ]);
            expect(Object.isFrozen(avc51)).toBe(true);

            expect(
                deriveDhwcCodecCandidates(
                    avcSpec,
                    new Uint8Array([0x01, 0x64, 0x00, 0x34])
                )
            ).toEqual(['avc1.640034', 'avc1.64002a']);

            expect(
                deriveDhwcCodecCandidates(avcSpec, new Uint8Array([0x02, 0x64]))
            ).toEqual(['avc1.640034', 'avc1.64002a']);

            expect(deriveDhwcCodecCandidates(avcAnnexbSpec)).toEqual([
                'avc1.640034',
                'avc1.64002a'
            ]);

            const makeHvcc = (opts: {
                readonly compat?: number;
                readonly constraints?: readonly number[];
                readonly level: number;
                readonly profileIdc: number;
                readonly profileSpace?: number;
                readonly tier?: 0 | 1;
                readonly version?: number;
            }): Uint8Array => {
                const buf = new Uint8Array(13);
                const view = new DataView(buf.buffer);

                buf[0] = opts.version ?? 1;
                buf[1] =
                    (((opts.profileSpace ?? 0) & 0x03) << 6) |
                    (((opts.tier ?? 0) & 0x01) << 5) |
                    (opts.profileIdc & 0x1f);
                view.setUint32(2, opts.compat ?? 0, false);

                for (const [idx, byte] of (opts.constraints ?? []).entries()) {
                    buf[6 + idx] = byte;
                }

                buf[12] = opts.level;

                return buf;
            };

            // Main profile, Main tier, level 5.0 (150), compat 0x60000000 -> reversed 6, constraints [0xB0].
            expect(
                deriveDhwcCodecCandidates(
                    hevcSpec,
                    makeHvcc({
                        compat: 0x6000_0000,
                        constraints: [0xb0],
                        level: 150,
                        profileIdc: 1
                    })
                )
            ).toEqual([
                'hvc1.1.6.L150.B0',
                'hvc1.1.6.L153.B0',
                'hvc1.1.6.L120.90'
            ]);

            // Main 10 profile, Main tier, level 5.1 (153), compat 0x20000000 -> reversed 4.
            expect(
                deriveDhwcCodecCandidates(
                    hevcSpec,
                    makeHvcc({
                        compat: 0x2000_0000,
                        constraints: [0x90],
                        level: 153,
                        profileIdc: 2
                    })
                )
            ).toEqual([
                'hvc1.2.4.L153.90',
                'hvc1.1.6.L153.B0',
                'hvc1.1.6.L120.90'
            ]);

            // Main 10 profile, High tier (H), level 5.1 (153).
            expect(
                deriveDhwcCodecCandidates(
                    hevcSpec,
                    makeHvcc({
                        compat: 0x2000_0000,
                        constraints: [0xb0],
                        level: 153,
                        profileIdc: 2,
                        tier: 1
                    })
                )
            ).toEqual([
                'hvc1.2.4.H153.B0',
                'hvc1.1.6.L153.B0',
                'hvc1.1.6.L120.90'
            ]);

            // Profile space A/B/C, bit-reversal LSB/MSB, multi-byte constraints with trailing zeros trimmed.
            expect(
                deriveDhwcCodecCandidates(
                    hevcSpec,
                    makeHvcc({
                        compat: 0x0000_0001,
                        constraints: [0xb0, 0x00, 0x05, 0x00, 0x00, 0x00],
                        level: 120,
                        profileIdc: 4,
                        profileSpace: 1,
                        tier: 1
                    })
                )[0]
            ).toBe('hvc1.A4.80000000.H120.B0.00.05');

            expect(
                deriveDhwcCodecCandidates(
                    hevcSpec,
                    makeHvcc({
                        compat: 0x8000_0000,
                        constraints: [0x90, 0x01, 0x02, 0x03, 0x04, 0x0f],
                        level: 120,
                        profileIdc: 1,
                        profileSpace: 2
                    })
                )[0]
            ).toBe('hvc1.B1.1.L120.90.01.02.03.04.0F');

            // All-zero constraints omit trailing dots; zero compat with valid profile formats as .0.
            expect(
                deriveDhwcCodecCandidates(
                    hevcSpec,
                    makeHvcc({
                        compat: 0,
                        constraints: [],
                        level: 120,
                        profileIdc: 2,
                        profileSpace: 3
                    })
                )[0]
            ).toBe('hvc1.C2.0.L120');

            // Zero profileIdc with non-zero compat flags is still valid; non-zero byteOffset works.
            const rawWithOffset = new Uint8Array(16);

            rawWithOffset.set(
                makeHvcc({
                    compat: 0x6000_0000,
                    constraints: [0x90],
                    level: 120,
                    profileIdc: 0
                }),
                3
            );
            expect(
                deriveDhwcCodecCandidates(
                    hevcSpec,
                    rawWithOffset.subarray(3, 16)
                )[0]
            ).toBe('hvc1.0.6.L120.90');

            // Zero profileIdc and zero compat flags falls back to default candidates.
            expect(
                deriveDhwcCodecCandidates(
                    hevcSpec,
                    makeHvcc({ compat: 0, level: 150, profileIdc: 0 })
                )
            ).toEqual(['hvc1.1.6.L153.B0', 'hvc1.1.6.L120.90']);

            // Zero level falls back to default candidates.
            expect(
                deriveDhwcCodecCandidates(
                    hevcSpec,
                    makeHvcc({
                        compat: 0x6000_0000,
                        level: 0,
                        profileIdc: 1
                    })
                )
            ).toEqual(['hvc1.1.6.L153.B0', 'hvc1.1.6.L120.90']);

            expect(
                deriveDhwcCodecCandidates(hevcSpec, new Uint8Array([1, 2, 3]))
            ).toEqual(['hvc1.1.6.L153.B0', 'hvc1.1.6.L120.90']);

            expect(
                deriveDhwcCodecCandidates(
                    hevcSpec,
                    makeHvcc({
                        compat: 0x6000_0000,
                        level: 150,
                        profileIdc: 1,
                        version: 2
                    })
                )
            ).toEqual(['hvc1.1.6.L153.B0', 'hvc1.1.6.L120.90']);

            expect(deriveDhwcCodecCandidates(vp9Spec, null)).toEqual([
                'vp09.00.51.08',
                'vp09.00.41.08'
            ]);
        }
    });
});

describe('encodeDhwcChunk, decodeDhwcChunk and chunkDhwcFrame', () => {
    test('round-trips 24-byte DHWC header and payload from Uint8Array and ArrayBuffer', () => {
        const payload = new Uint8Array([1, 2, 3, 4, 5]);
        const encoded = encodeDhwcChunk(
            {
                chunkCount: 2,
                chunkIdx: 1,
                codec: DHWC_CODEC_ID.H264_ANNEXB,
                flags: DHWC_FLAG.KEY,
                frameId: 42,
                hostDrawMs: 1234.5
            },
            payload
        );

        expect(encoded.byteLength).toBe(DHWC_HEADER_BYTES + 5);
        expect([...encoded.subarray(0, 4)]).toEqual([0x44, 0x48, 0x57, 0x43]);

        const decodedFromView = decodeDhwcChunk(encoded);
        const decodedFromBuffer = decodeDhwcChunk(encoded.buffer);

        expect(decodedFromView).not.toBeNull();
        expect(Object.isFrozen(decodedFromView)).toBe(true);
        expect(decodedFromView?.codec).toBe(DHWC_CODEC_ID.H264_ANNEXB);
        expect(decodedFromView?.flags).toBe(DHWC_FLAG.KEY);
        expect(decodedFromView?.chunkIdx).toBe(1);
        expect(decodedFromView?.chunkCount).toBe(2);
        expect(decodedFromView?.frameId).toBe(42);
        expect(decodedFromView?.payloadLen).toBe(5);
        expect(decodedFromView?.hostDrawMs).toBe(1234.5);
        expect([...(decodedFromView?.payload ?? [])]).toEqual([1, 2, 3, 4, 5]);
        expect(decodedFromBuffer?.frameId).toBe(42);
    });

    test('rejects truncated, bad-magic, invalid-chunk-index, length-overflow and non-finite packets', () => {
        expect(
            decodeDhwcChunk(new Uint8Array(DHWC_HEADER_BYTES - 1))
        ).toBeNull();

        const valid = encodeDhwcChunk(
            {
                chunkCount: 1,
                chunkIdx: 0,
                codec: 1,
                flags: 0,
                frameId: 1,
                hostDrawMs: 10
            },
            new Uint8Array([9, 8])
        );

        for (let magicIdx = 0; magicIdx < 4; magicIdx += 1) {
            const badMagic = new Uint8Array(valid);

            badMagic[magicIdx] = 0x00;
            expect(decodeDhwcChunk(badMagic)).toBeNull();
        }

        const zeroCount = new Uint8Array(valid);

        zeroCount[7] = 0;
        expect(decodeDhwcChunk(zeroCount)).toBeNull();

        const idxOverflow = new Uint8Array(valid);

        idxOverflow[6] = 1;
        idxOverflow[7] = 1;
        expect(decodeDhwcChunk(idxOverflow)).toBeNull();

        const lenOverflow = new Uint8Array(valid);

        new DataView(lenOverflow.buffer).setUint32(12, 999, true);
        expect(decodeDhwcChunk(lenOverflow)).toBeNull();

        const nanDraw = encodeDhwcChunk(
            {
                chunkCount: 1,
                chunkIdx: 0,
                codec: 1,
                flags: 0,
                frameId: 1,
                hostDrawMs: Number.NaN
            },
            new Uint8Array([1])
        );

        expect(decodeDhwcChunk(nanDraw)).toBeNull();
    });

    test('chunks frames into bounded messages and rejects invalid maxPayload or >255 chunks', () => {
        const emptyChunks = chunkDhwcFrame({
            codec: DHWC_CODEC_ID.VP9,
            flags: DHWC_FLAG.DESC,
            frameId: 0,
            hostDrawMs: 1,
            payload: new Uint8Array(0)
        });

        expect(emptyChunks).toHaveLength(1);
        expect(Object.isFrozen(emptyChunks)).toBe(true);

        const bigPayload = new Uint8Array(100);

        for (let index = 0; index < bigPayload.length; index += 1) {
            bigPayload[index] = index;
        }

        const chunks = chunkDhwcFrame(
            {
                codec: DHWC_CODEC_ID.H264_AVCC,
                flags: DHWC_FLAG.KEY,
                frameId: 7,
                hostDrawMs: 55.25,
                payload: bigPayload
            },
            30
        );

        expect(chunks).toHaveLength(4);

        expect(() =>
            chunkDhwcFrame(
                {
                    codec: 1,
                    flags: 0,
                    frameId: 1,
                    hostDrawMs: 0,
                    payload: new Uint8Array(10)
                },
                0
            )
        ).toThrow('maxPayload must be a positive integer');

        expect(() =>
            chunkDhwcFrame(
                {
                    codec: 1,
                    flags: 0,
                    frameId: 9,
                    hostDrawMs: 0,
                    payload: new Uint8Array(256)
                },
                1
            )
        ).toThrow('Frame 9 requires 256 chunks (max 255)');
    });
});
