import {
    asByteView,
    hasHeaderMagic,
    readFloat64Le,
    readUint16Le,
    readUint32Le,
    readUint8
} from './bytes';
import { expectDefined } from './report';

export const DHWA_MAGIC_0 = 0x44;

export const DHWA_MAGIC_1 = 0x48;

export const DHWA_MAGIC_2 = 0x57;

export const DHWA_MAGIC_3 = 0x41;

export const DHWA_HEADER_BYTES = 24;

export const DHWA_MAX_PAYLOAD_BYTES = 0xffff;

const DHWA_MIN_SAMPLE_RATE = 8000;

const DHWA_MAX_SAMPLE_RATE = 48_000;

export const DHWA_FLAG = Object.freeze({
    DESC: 0x02,
    KEY: 0x01
} as const);

export const DHWA_CODEC_ID = Object.freeze({
    AAC: 2,
    OPUS: 1
} as const);

export type DhwaChannels = 2 | 6;

export interface DhwaCodecSpec {
    readonly codec: string;
    readonly id: number;
    readonly name: 'aac' | 'opus';
}

const DHWA_CODEC_TABLE: ReadonlyMap<number, DhwaCodecSpec> = new Map<
    number,
    DhwaCodecSpec
>([
    [
        DHWA_CODEC_ID.OPUS,
        Object.freeze({
            codec: 'opus',
            id: DHWA_CODEC_ID.OPUS,
            name: 'opus'
        })
    ],
    [
        DHWA_CODEC_ID.AAC,
        Object.freeze({
            codec: 'mp4a.40.2',
            id: DHWA_CODEC_ID.AAC,
            name: 'aac'
        })
    ]
]);

const AAC_SAMPLE_RATE_INDEX: ReadonlyMap<number, number> = new Map<
    number,
    number
>([
    [96_000, 0],
    [88_200, 1],
    [64_000, 2],
    [48_000, 3],
    [44_100, 4],
    [32_000, 5],
    [24_000, 6],
    [22_050, 7],
    [16_000, 8],
    [12_000, 9],
    [11_025, 10],
    [8000, 11],
    [7350, 12]
]);

// RFC 6716 Section 3.1 Table 2: frame duration in microseconds indexed by TOC config (0..31).
const OPUS_TOC_FRAME_DURATION_US: readonly number[] = Object.freeze([
    10_000, 20_000, 40_000, 60_000, 10_000, 20_000, 40_000, 60_000, 10_000,
    20_000, 40_000, 60_000, 10_000, 20_000, 10_000, 20_000, 2500, 5000, 10_000,
    20_000, 2500, 5000, 10_000, 20_000, 2500, 5000, 10_000, 20_000, 2500, 5000,
    10_000, 20_000
]);

export interface DhwaHeader {
    readonly channels: DhwaChannels;
    readonly codec: number;
    readonly flags: number;
    readonly frameId: number;
    readonly hostCaptureMs: number;
    readonly sampleRate: number;
}

export interface DhwaPacket extends DhwaHeader {
    readonly payload: Uint8Array;
    readonly payloadLen: number;
}

/**
 * Look up a frozen DHWA audio codec specification by wire codec id.
 * @param codecId - Numeric codec id byte from an DHWA header.
 * @returns Matching audio codec spec, or null when unknown.
 */
export function lookupDhwaCodec(codecId: number): DhwaCodecSpec | null {
    return DHWA_CODEC_TABLE.get(codecId) ?? null;
}

/**
 * Encode one 24-byte DHWA audio packet header followed by its payload bytes.
 * @param header - Audio packet header metadata.
 * @param payload - Encoded audio frame or codec description bytes.
 * @returns Encoded DHWA binary message.
 */
export function encodeDhwaPacket(
    header: DhwaHeader,
    payload: Uint8Array
): Uint8Array<ArrayBuffer> {
    const payloadLen = payload.byteLength;

    if (payloadLen > DHWA_MAX_PAYLOAD_BYTES) {
        throw new RangeError(
            `DHWA payload exceeds ${DHWA_MAX_PAYLOAD_BYTES} bytes`
        );
    }

    const out = new Uint8Array(DHWA_HEADER_BYTES + payloadLen);
    const view = new DataView(out.buffer, out.byteOffset, DHWA_HEADER_BYTES);

    out.set([
        DHWA_MAGIC_0,
        DHWA_MAGIC_1,
        DHWA_MAGIC_2,
        DHWA_MAGIC_3,
        header.codec,
        header.flags,
        header.channels
    ]);
    view.setUint16(8, header.sampleRate & 0xffff, true);
    view.setUint16(10, payloadLen & 0xffff, true);
    view.setUint32(12, header.frameId >>> 0, true);
    view.setFloat64(16, header.hostCaptureMs, true);
    out.set(payload, DHWA_HEADER_BYTES);

    return out;
}

/**
 * Decode one 24-byte DHWA audio packet from binary data.
 * @param input - Raw ArrayBuffer or Uint8Array received from transport.
 * @returns Frozen decoded audio packet, or null when malformed or truncated.
 */
export function decodeDhwaPacket(
    input: ArrayBuffer | Uint8Array
): DhwaPacket | null {
    const bytes = asByteView(input);

    if (
        !hasHeaderMagic(
            bytes,
            DHWA_HEADER_BYTES,
            DHWA_MAGIC_0,
            DHWA_MAGIC_1,
            DHWA_MAGIC_2,
            DHWA_MAGIC_3
        )
    ) {
        return null;
    }

    const codec = readUint8(bytes, 4);
    const flags = readUint8(bytes, 5);
    const channelsByte = readUint8(bytes, 6);
    const sampleRate = readUint16Le(bytes, 8);
    const payloadLen = readUint16Le(bytes, 10);
    const frameId = readUint32Le(bytes, 12);
    const hostCaptureMs = readFloat64Le(bytes, 16);

    if (
        (channelsByte !== 2 && channelsByte !== 6) ||
        sampleRate < DHWA_MIN_SAMPLE_RATE ||
        sampleRate > DHWA_MAX_SAMPLE_RATE ||
        DHWA_HEADER_BYTES + payloadLen > bytes.byteLength ||
        !Number.isFinite(hostCaptureMs)
    ) {
        return null;
    }

    const payload = bytes.subarray(
        DHWA_HEADER_BYTES,
        DHWA_HEADER_BYTES + payloadLen
    );

    return Object.freeze({
        channels: channelsByte,
        codec,
        flags,
        frameId,
        hostCaptureMs,
        payload,
        payloadLen,
        sampleRate
    });
}

/**
 * Tell whether an AAC payload begins with an ADTS 12-bit syncword (0xFFF).
 * @param payload - Raw audio payload bytes.
 * @returns True when the first two bytes start with an ADTS syncword.
 */
export function isAdtsFrame(payload: Uint8Array): boolean {
    const first = payload[0];
    const second = payload[1];

    return first === 0xff && second !== undefined && (second & 0xf0) === 0xf0;
}

/**
 * Build a 2-byte ISO 14496-3 AAC-LC AudioSpecificConfig for standard rates
 * and stereo or 5.1 channel layouts.
 * @param sampleRate - Sampling frequency in Hz.
 * @param channels - Channel count (2 or 6).
 * @returns Fresh 2-byte AudioSpecificConfig, or null for unsupported rates.
 */
export function buildAacLcAudioSpecificConfig(
    sampleRate: number,
    channels: DhwaChannels
): Uint8Array<ArrayBuffer> | null {
    const freqIdx = AAC_SAMPLE_RATE_INDEX.get(sampleRate);

    if (freqIdx === undefined) {
        return null;
    }

    const byte0 = (2 << 3) | (freqIdx >> 1);
    const byte1 = ((freqIdx & 1) << 7) | (channels << 3);

    return new Uint8Array([byte0, byte1]);
}

/**
 * Parse the RFC 6716 frame duration in microseconds from an Opus packet's
 * leading TOC byte (config = payload[0] >> 3).
 * @param payload - Raw encoded Opus frame bytes.
 * @returns Frame duration in microseconds (2500 to 60000), or null when empty.
 */
export function parseOpusTocFrameDurationUs(
    payload: Uint8Array
): number | null {
    const toc = payload[0];

    if (toc === undefined) {
        return null;
    }

    return expectDefined(
        OPUS_TOC_FRAME_DURATION_US[toc >> 3],
        'opus toc duration'
    );
}
