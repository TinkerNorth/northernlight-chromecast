import {
    bytesField,
    readFields,
    varintField,
    type WireFields
} from './protobuf.ts';

/** What a CastMessage carries: JSON text, or bytes for device authentication. */
export type CastPayload =
    | { readonly bytes: Uint8Array; readonly kind: 'binary' }
    | { readonly kind: 'string'; readonly text: string };

/** One CASTV2 message between two endpoints that share a TLS connection. */
export interface CastMessage {
    readonly destinationId: string;
    readonly namespace: string;
    readonly payload: CastPayload;
    readonly sourceId: string;
}

/** Field numbers of the CastMessage protobuf (cast_channel.proto). */
const FIELD = Object.freeze({
    DESTINATION_ID: 3,
    NAMESPACE: 4,
    PAYLOAD_BINARY: 7,
    PAYLOAD_TYPE: 5,
    PAYLOAD_UTF8: 6,
    PROTOCOL_VERSION: 1,
    SOURCE_ID: 2
});

const MAX_PROTOCOL_VERSION = 3;
const PAYLOAD_TYPE_BINARY = 1;
const PAYLOAD_TYPE_STRING = 0;
const UTF8_DECODER = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: true
});

/**
 * Encode a CastMessage as protobuf, with protocol version CASTV2_1_0.
 * @param message - Message to encode.
 * @returns Protobuf bytes, without the length prefix.
 */
export function encodeCastMessage(message: CastMessage): Uint8Array {
    const { destinationId, namespace, payload, sourceId } = message;

    return Buffer.concat([
        varintField(FIELD.PROTOCOL_VERSION, 0),
        bytesField(FIELD.SOURCE_ID, sourceId),
        bytesField(FIELD.DESTINATION_ID, destinationId),
        bytesField(FIELD.NAMESPACE, namespace),
        ...(payload.kind === 'string'
            ? [
                  varintField(FIELD.PAYLOAD_TYPE, PAYLOAD_TYPE_STRING),
                  bytesField(FIELD.PAYLOAD_UTF8, payload.text)
              ]
            : [
                  varintField(FIELD.PAYLOAD_TYPE, PAYLOAD_TYPE_BINARY),
                  bytesField(FIELD.PAYLOAD_BINARY, payload.bytes)
              ])
    ]);
}

/**
 * Decode UTF-8 text strictly.
 * @param bytes - Bytes, or undefined for an absent field.
 * @returns The text, or null when it is absent or not UTF-8.
 */
function readText(bytes: Uint8Array | undefined): string | null {
    if (bytes === undefined) {
        return null;
    }

    try {
        return UTF8_DECODER.decode(bytes);
    } catch {
        return null;
    }
}

/**
 * Read the payload the payload type announces.
 * @param fields - Message fields.
 * @returns The payload, or null when it is missing or malformed.
 */
function readPayload(fields: WireFields): CastPayload | null {
    const payloadType = fields.varints.get(FIELD.PAYLOAD_TYPE);

    if (payloadType === PAYLOAD_TYPE_STRING) {
        const text = readText(fields.byteFields.get(FIELD.PAYLOAD_UTF8));

        return text === null ? null : { kind: 'string', text };
    }

    const bytes = fields.byteFields.get(FIELD.PAYLOAD_BINARY);

    return payloadType === PAYLOAD_TYPE_BINARY && bytes !== undefined
        ? { bytes: Uint8Array.from(bytes), kind: 'binary' }
        : null;
}

/**
 * Decode a CastMessage from protobuf.
 * @param bytes - Protobuf bytes, without the length prefix.
 * @returns The message, or null when a required field is missing or malformed.
 */
export function decodeCastMessage(bytes: Uint8Array): CastMessage | null {
    const fields = readFields(bytes);

    if (fields === null) {
        return null;
    }

    const version = fields.varints.get(FIELD.PROTOCOL_VERSION);
    const sourceId = readText(fields.byteFields.get(FIELD.SOURCE_ID));
    const destinationId = readText(fields.byteFields.get(FIELD.DESTINATION_ID));
    const namespace = readText(fields.byteFields.get(FIELD.NAMESPACE));
    const payload = readPayload(fields);

    if (
        version === undefined ||
        version > MAX_PROTOCOL_VERSION ||
        sourceId === null ||
        destinationId === null ||
        namespace === null ||
        payload === null
    ) {
        return null;
    }

    return { destinationId, namespace, payload, sourceId };
}
