const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_BYTES = 2;
const WIRE_FIXED32 = 5;

const MAX_VARINT_BYTES = 10;

/** The fields of one protobuf message, by number. */
export interface WireFields {
    readonly byteFields: ReadonlyMap<number, Uint8Array>;
    readonly varints: ReadonlyMap<number, number>;
}

interface Varint {
    readonly next: number;
    readonly value: number;
}

/**
 * Encode an unsigned integer as a protobuf varint.
 * @param value - Non-negative integer.
 * @returns Varint bytes.
 */
function encodeVarint(value: number): readonly number[] {
    const bytes: number[] = [];
    let rest = value;

    while (rest > 0x7f) {
        bytes.push((rest % 0x80) + 0x80);
        rest = Math.floor(rest / 0x80);
    }

    return [...bytes, rest];
}

/**
 * Encode one integer field.
 * @param field - Field number.
 * @param value - Field value.
 * @returns Field bytes.
 */
export function varintField(field: number, value: number): Uint8Array {
    return Uint8Array.from([
        ...encodeVarint(field * 8 + WIRE_VARINT),
        ...encodeVarint(value)
    ]);
}

/**
 * Encode one length-delimited field.
 * @param field - Field number.
 * @param value - Text (sent as UTF-8) or bytes.
 * @returns Field bytes.
 */
export function bytesField(
    field: number,
    value: Uint8Array | string
): Uint8Array {
    const bytes = Buffer.from(value);

    return Buffer.concat([
        Uint8Array.from([
            ...encodeVarint(field * 8 + WIRE_BYTES),
            ...encodeVarint(bytes.byteLength)
        ]),
        bytes
    ]);
}

/**
 * Read a varint.
 * @param bytes - Protobuf bytes.
 * @param start - Offset of the varint.
 * @returns The value and the offset after it, or null when it does not end.
 */
function readVarint(bytes: Uint8Array, start: number): Varint | null {
    let scale = 1;
    let value = 0;

    for (const [index, byte] of bytes
        .subarray(start, start + MAX_VARINT_BYTES)
        .entries()) {
        value += (byte % 0x80) * scale;
        scale *= 0x80;

        if (byte < 0x80) {
            return { next: start + index + 1, value };
        }
    }

    return null;
}

/**
 * Find where a field that is not a varint ends.
 * @param bytes - Protobuf bytes.
 * @param start - Offset after the field's tag.
 * @param wireType - Wire type of the field.
 * @returns Offsets of its content, or null when it is malformed.
 */
function readSpan(
    bytes: Uint8Array,
    start: number,
    wireType: number
): { readonly from: number; readonly to: number } | null {
    if (wireType === WIRE_FIXED64 || wireType === WIRE_FIXED32) {
        return { from: start, to: start + (wireType === WIRE_FIXED64 ? 8 : 4) };
    }

    const length = wireType === WIRE_BYTES ? readVarint(bytes, start) : null;

    return length === null
        ? null
        : { from: length.next, to: length.next + length.value };
}

/**
 * Split protobuf bytes into their fields. As protobuf asks, the last value of
 * a repeated field wins and fields nobody asked for are carried along.
 * @param bytes - Protobuf bytes.
 * @returns The fields, or null when the bytes are not a protobuf message.
 */
export function readFields(bytes: Uint8Array): WireFields | null {
    const byteFields = new Map<number, Uint8Array>();
    const varints = new Map<number, number>();
    let offset = 0;

    while (offset < bytes.byteLength) {
        const tag = readVarint(bytes, offset);

        if (tag === null || tag.value < 8) {
            return null;
        }

        const field = Math.floor(tag.value / 8);
        const wireType = tag.value % 8;

        if (wireType === WIRE_VARINT) {
            const varint = readVarint(bytes, tag.next);

            if (varint === null) {
                return null;
            }

            varints.set(field, varint.value);
            offset = varint.next;
        } else {
            const span = readSpan(bytes, tag.next, wireType);

            if (span === null || span.to > bytes.byteLength) {
                return null;
            }

            byteFields.set(field, bytes.subarray(span.from, span.to));
            offset = span.to;
        }
    }

    return { byteFields, varints };
}
