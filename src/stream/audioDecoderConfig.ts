import {
    buildAacLcAudioSpecificConfig,
    DHWA_CODEC_ID,
    isAdtsFrame,
    parseOpusTocFrameDurationUs,
    type DhwaCodecSpec,
    type DhwaPacket
} from '../domain/dhwa';
import { buildOpusHead, OPUS_SURROUND_5_1 } from '../domain/opusHead';
import type { StreamAudioDecoderConfigLike } from './types';

const AAC_SAMPLES_PER_FRAME = 1024;

export const OPUS_DEFAULT_FRAME_STEP_US = 10_000;

export interface ExplicitAudioDescription {
    readonly channels: number;
    readonly codec: number;
    readonly description: Uint8Array;
    readonly sampleRate: number;
}

export interface ResolvedAudioDescription {
    readonly description: Uint8Array | null;
    readonly valid: boolean;
}

/**
 * Compute an initial frame duration estimate in microseconds for a codec,
 * sample rate and leading packet payload before AudioData.duration is observed.
 * @param codec - Wire DHWA codec id.
 * @param sampleRate - Audio sample rate in Hz.
 * @param payload - Encoded audio frame bytes (used for Opus TOC duration).
 * @returns Estimated frame duration in microseconds.
 */
export function defaultFrameStepUs(
    codec: number,
    sampleRate: number,
    payload: Uint8Array
): number {
    if (codec === DHWA_CODEC_ID.AAC) {
        return Math.max(
            1,
            Math.round((AAC_SAMPLES_PER_FRAME / sampleRate) * 1_000_000)
        );
    }

    return parseOpusTocFrameDurationUs(payload) ?? OPUS_DEFAULT_FRAME_STEP_US;
}

/**
 * Resolve the decoder description for a packet: a matching explicit DESC
 * payload wins, otherwise synthesize an OpusHead for 5.1 Opus, nothing for
 * stereo Opus or ADTS AAC, and an AAC-LC AudioSpecificConfig for raw AAC.
 * @param explicit - Last explicit DESC payload with its stream parameters, or null.
 * @param packet - Packet that triggers configuration.
 * @returns Description resolution; valid is false for unsupported AAC rates.
 */
export function resolveAudioDescription(
    explicit: ExplicitAudioDescription | null,
    packet: DhwaPacket
): ResolvedAudioDescription {
    if (
        explicit?.codec === packet.codec &&
        explicit.channels === packet.channels &&
        explicit.sampleRate === packet.sampleRate
    ) {
        return {
            description: explicit.description,
            valid: true
        };
    }

    if (packet.codec === DHWA_CODEC_ID.OPUS) {
        return {
            description:
                packet.channels === 6
                    ? buildOpusHead(OPUS_SURROUND_5_1, packet.sampleRate)
                    : null,
            valid: true
        };
    }

    if (isAdtsFrame(packet.payload)) {
        return { description: null, valid: true };
    }

    const asc = buildAacLcAudioSpecificConfig(
        packet.sampleRate,
        packet.channels
    );

    return { description: asc, valid: asc !== null };
}

/**
 * Build the AudioDecoder configuration for a packet, omitting the description
 * key entirely when no description applies.
 * @param spec - Codec spec resolved from the packet codec id.
 * @param packet - Packet that triggers configuration.
 * @param description - Resolved description bytes, or null.
 * @returns AudioDecoder configuration.
 */
export function buildAudioDecoderConfig(
    spec: DhwaCodecSpec,
    packet: DhwaPacket,
    description: Uint8Array | null
): StreamAudioDecoderConfigLike {
    if (description === null) {
        return {
            codec: spec.codec,
            numberOfChannels: packet.channels,
            sampleRate: packet.sampleRate
        };
    }

    return {
        codec: spec.codec,
        description,
        numberOfChannels: packet.channels,
        sampleRate: packet.sampleRate
    };
}
