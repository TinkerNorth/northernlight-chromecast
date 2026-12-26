import { asByteView } from './bytes';

export const DHWC_MAGIC_0 = 0x44;

export const DHWC_MAGIC_1 = 0x48;

export const DHWC_MAGIC_2 = 0x57;

export const DHWC_MAGIC_3 = 0x43;

export const DHWC_HEADER_BYTES = 24;

export const DHWC_MAX_MESSAGE_BYTES = 16_384;

export const DHWC_MAX_CHUNK_PAYLOAD =
    DHWC_MAX_MESSAGE_BYTES - DHWC_HEADER_BYTES;

export const DHWC_FLAG = Object.freeze({
    DESC: 0x02,
    KEY: 0x01
} as const);

export const DHWC_CODEC_ID = Object.freeze({
    H264_ANNEXB: 1,
    H264_AVCC: 2,
    HEVC_ANNEXB: 4,
    HEVC_AVCC: 5,
    VP9: 3
} as const);

export type DhwcCodecFamily = 'avc' | 'hevc' | 'vp9';

export type DhwcCodecFormat = 'annexb' | 'avc' | 'hevc' | null;

export interface DhwcCodecSpec {
    readonly codec: string;
    readonly family: DhwcCodecFamily;
    readonly format: DhwcCodecFormat;
    readonly id: number;
    readonly name: string;
}

const CODEC_TABLE: ReadonlyMap<number, DhwcCodecSpec> = new Map<
    number,
    DhwcCodecSpec
>([
    [
        DHWC_CODEC_ID.H264_ANNEXB,
        Object.freeze({
            codec: 'avc1.64002a',
            family: 'avc',
            format: 'annexb',
            id: DHWC_CODEC_ID.H264_ANNEXB,
            name: 'h264_annexb'
        })
    ],
    [
        DHWC_CODEC_ID.H264_AVCC,
        Object.freeze({
            codec: 'avc1.64002a',
            family: 'avc',
            format: 'avc',
            id: DHWC_CODEC_ID.H264_AVCC,
            name: 'h264_avcc'
        })
    ],
    [
        DHWC_CODEC_ID.VP9,
        Object.freeze({
            codec: 'vp09.00.41.08',
            family: 'vp9',
            format: null,
            id: DHWC_CODEC_ID.VP9,
            name: 'vp9'
        })
    ],
    [
        DHWC_CODEC_ID.HEVC_ANNEXB,
        Object.freeze({
            codec: 'hvc1.1.6.L120.90',
            family: 'hevc',
            format: 'annexb',
            id: DHWC_CODEC_ID.HEVC_ANNEXB,
            name: 'hevc_annexb'
        })
    ],
    [
        DHWC_CODEC_ID.HEVC_AVCC,
        Object.freeze({
            codec: 'hvc1.1.6.L120.90',
            family: 'hevc',
            format: 'hevc',
            id: DHWC_CODEC_ID.HEVC_AVCC,
            name: 'hevc_avcc'
        })
    ]
]);

const CODEC_FALLBACKS: Record<DhwcCodecFamily, readonly string[]> =
    Object.freeze({
        avc: Object.freeze(['avc1.640034', 'avc1.64002a']),
        hevc: Object.freeze(['hvc1.1.6.L153.B0', 'hvc1.1.6.L120.90']),
        vp9: Object.freeze(['vp09.00.51.08', 'vp09.00.41.08'])
    });

export interface DhwcChunkHeader {
    readonly chunkCount: number;
    readonly chunkIdx: number;
    readonly codec: number;
    readonly flags: number;
    readonly frameId: number;
    readonly hostDrawMs: number;
}

export interface DhwcChunkMessage extends DhwcChunkHeader {
    readonly payload: Uint8Array;
    readonly payloadLen: number;
}

export interface DhwcFrame {
    readonly codec: number;
    readonly flags: number;
    readonly frameId: number;
    readonly hostDrawMs: number;
    readonly payload: Uint8Array;
}

/**
 * Look up a frozen DHWC codec specification by wire codec id.
 * @param codecId - Numeric codec id byte from an DHWC header.
 * @returns Matching codec spec, or null when unknown.
 */
export function lookupDhwcCodec(codecId: number): DhwcCodecSpec | null {
    return CODEC_TABLE.get(codecId) ?? null;
}

/**
 * Reverse the 32 bits of an unsigned integer for ISO/IEC 14496-15 Annex E.3
 * HEVC general_profile_compatibility_flags formatting.
 * @param value - 32-bit unsigned integer.
 * @returns Bit-reversed 32-bit unsigned integer.
 */
function reverseBits32(value: number): number {
    let reversed = 0;

    for (let bit = 0; bit < 32; bit += 1) {
        reversed = ((reversed << 1) | ((value >>> bit) & 1)) >>> 0;
    }

    return reversed;
}

/**
 * Parse an ISO/IEC 14496-15 hvcC configuration record into a WebCodecs hvc1
 * codec string carrying profile space, profile idc, bit-reversed compatibility
 * flags, tier (L or H), level idc and trimmed constraint indicator bytes.
 * @param description - hvcC record bytes (at least 13 bytes, version 1).
 * @returns Exact hvc1 codec string, or null when profile or level is invalid.
 */
function parseHvccCodec(description: Uint8Array): string | null {
    const view = new DataView(description.buffer, description.byteOffset, 13);
    const level = view.getUint8(12);
    const profileByte = view.getUint8(1);
    const profileIdc = profileByte & 0x1f;
    const compatFlags = view.getUint32(2, false);

    if (level === 0 || (profileIdc === 0 && compatFlags === 0)) {
        return null;
    }

    const space = (profileByte >> 6) & 0x03;
    const profileSpace = space === 0 ? '' : String.fromCharCode(64 + space);
    const tier = (profileByte & 0x20) !== 0 ? 'H' : 'L';
    const compatHex = reverseBits32(compatFlags).toString(16).toUpperCase();
    let constraintEnd = 6;

    while (constraintEnd > 0 && view.getUint8(5 + constraintEnd) === 0) {
        constraintEnd -= 1;
    }

    let constraints = '';

    for (let index = 0; index < constraintEnd; index += 1) {
        constraints += `.${view
            .getUint8(6 + index)
            .toString(16)
            .toUpperCase()
            .padStart(2, '0')}`;
    }

    return `hvc1.${profileSpace}${profileIdc}.${compatHex}.${tier}${level}${constraints}`;
}

/**
 * Parse an exact WebCodecs codec string from an ISO avcC or hvcC description.
 * @param spec - DHWC video codec specification.
 * @param description - Optional codec configuration record bytes.
 * @returns Exact codec string when recognized, or null.
 */
function parseExactDhwcCodec(
    spec: DhwcCodecSpec,
    description: Uint8Array | null
): string | null {
    if (description === null) {
        return null;
    }

    if (
        spec.family === 'avc' &&
        description.byteLength >= 4 &&
        description[0] === 1
    ) {
        const view = new DataView(
            description.buffer,
            description.byteOffset,
            4
        );
        const profile = view.getUint8(1).toString(16).padStart(2, '0');
        const compat = view.getUint8(2).toString(16).padStart(2, '0');
        const level = view.getUint8(3).toString(16).padStart(2, '0');

        return `avc1.${profile}${compat}${level}`;
    }

    if (
        spec.family === 'hevc' &&
        description.byteLength >= 13 &&
        description[0] === 1
    ) {
        return parseHvccCodec(description);
    }

    return null;
}

/**
 * Derive ordered WebCodecs VideoDecoder codec candidates for an DHWC stream:
 * exact profile/level parsed from avcC/hvcC when available, followed by
 * 4K60-capable levels and then 1080p60 fallback levels.
 * @param spec - DHWC video codec specification.
 * @param description - Optional avcC or hvcC configuration record bytes.
 * @returns Frozen deduplicated array of candidate codec strings.
 */
export function deriveDhwcCodecCandidates(
    spec: DhwcCodecSpec,
    description: Uint8Array | null = null
): readonly string[] {
    const candidates: string[] = [];
    const add = (codec: string): void => {
        if (!candidates.includes(codec)) {
            candidates.push(codec);
        }
    };
    const exact = parseExactDhwcCodec(spec, description);

    if (exact !== null) {
        add(exact);
    }

    for (const fallback of CODEC_FALLBACKS[spec.family]) {
        add(fallback);
    }

    add(spec.codec);

    return Object.freeze(candidates);
}

/**
 * Encode one 24-byte DHWC header followed by its payload bytes.
 * @param header - Chunk header metadata.
 * @param payload - Chunk payload bytes.
 * @returns Encoded DHWC binary message.
 */
export function encodeDhwcChunk(
    header: DhwcChunkHeader,
    payload: Uint8Array
): Uint8Array<ArrayBuffer> {
    const payloadLen = payload.byteLength;
    const out = new Uint8Array(DHWC_HEADER_BYTES + payloadLen);
    const view = new DataView(out.buffer, out.byteOffset, DHWC_HEADER_BYTES);

    view.setUint8(0, DHWC_MAGIC_0);
    view.setUint8(1, DHWC_MAGIC_1);
    view.setUint8(2, DHWC_MAGIC_2);
    view.setUint8(3, DHWC_MAGIC_3);
    view.setUint8(4, header.codec & 0xff);
    view.setUint8(5, header.flags & 0xff);
    view.setUint8(6, header.chunkIdx & 0xff);
    view.setUint8(7, header.chunkCount & 0xff);
    view.setUint32(8, header.frameId >>> 0, true);
    view.setUint32(12, payloadLen >>> 0, true);
    view.setFloat64(16, header.hostDrawMs, true);
    out.set(payload, DHWC_HEADER_BYTES);

    return out;
}

/**
 * Decode one 24-byte DHWC chunk message from binary data.
 * @param input - Raw ArrayBuffer or Uint8Array received from transport.
 * @returns Frozen decoded chunk, or null when malformed or truncated.
 */
export function decodeDhwcChunk(
    input: ArrayBuffer | Uint8Array
): DhwcChunkMessage | null {
    const bytes = asByteView(input);

    if (bytes.byteLength < DHWC_HEADER_BYTES) {
        return null;
    }

    const view = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        DHWC_HEADER_BYTES
    );

    if (
        view.getUint8(0) !== DHWC_MAGIC_0 ||
        view.getUint8(1) !== DHWC_MAGIC_1 ||
        view.getUint8(2) !== DHWC_MAGIC_2 ||
        view.getUint8(3) !== DHWC_MAGIC_3
    ) {
        return null;
    }

    const codec = view.getUint8(4);
    const flags = view.getUint8(5);
    const chunkIdx = view.getUint8(6);
    const chunkCount = view.getUint8(7);
    const frameId = view.getUint32(8, true);
    const payloadLen = view.getUint32(12, true);
    const hostDrawMs = view.getFloat64(16, true);

    if (
        chunkCount === 0 ||
        chunkIdx >= chunkCount ||
        DHWC_HEADER_BYTES + payloadLen > bytes.byteLength ||
        !Number.isFinite(hostDrawMs)
    ) {
        return null;
    }

    const payload = bytes.subarray(
        DHWC_HEADER_BYTES,
        DHWC_HEADER_BYTES + payloadLen
    );

    return Object.freeze({
        chunkCount,
        chunkIdx,
        codec,
        flags,
        frameId,
        hostDrawMs,
        payload,
        payloadLen
    });
}

/**
 * Split a complete DHWC frame into chunk messages bounded to maxPayload bytes each.
 * @param frame - Complete frame metadata and payload.
 * @param maxPayload - Maximum payload bytes per chunk (default 16360).
 * @returns Frozen array of encoded DHWC chunk messages.
 */
export function chunkDhwcFrame(
    frame: DhwcFrame,
    maxPayload = DHWC_MAX_CHUNK_PAYLOAD
): readonly Uint8Array[] {
    if (!Number.isInteger(maxPayload) || maxPayload <= 0) {
        throw new RangeError('maxPayload must be a positive integer');
    }

    const totalLen = frame.payload.byteLength;
    const chunkCount = Math.max(1, Math.ceil(totalLen / maxPayload));

    if (chunkCount > 255) {
        throw new RangeError(
            `Frame ${frame.frameId} requires ${chunkCount} chunks (max 255)`
        );
    }

    const messages: Uint8Array[] = [];

    for (let idx = 0; idx < chunkCount; idx += 1) {
        const start = idx * maxPayload;
        const end = Math.min(start + maxPayload, totalLen);
        const slice = frame.payload.subarray(start, end);

        messages.push(
            encodeDhwcChunk(
                {
                    chunkCount,
                    chunkIdx: idx,
                    codec: frame.codec,
                    flags: frame.flags,
                    frameId: frame.frameId,
                    hostDrawMs: frame.hostDrawMs
                },
                slice
            )
        );
    }

    return Object.freeze(messages);
}
