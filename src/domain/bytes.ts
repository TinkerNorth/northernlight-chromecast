import { expectDefined } from './report';

const SCRATCH_BYTES = new Uint8Array(8);
const SCRATCH_VIEW = new DataView(SCRATCH_BYTES.buffer);

/**
 * Compare two nullable byte arrays for exact byte-for-byte equality.
 * @param left - First byte array or null.
 * @param right - Second byte array or null.
 * @returns True when both are null or have identical lengths and bytes.
 */
export function bytesEqual(
    left: Uint8Array | null,
    right: Uint8Array | null
): boolean {
    if (left === right) {
        return true;
    }

    if (left === null || right === null) {
        return false;
    }

    if (left.byteLength !== right.byteLength) {
        return false;
    }

    for (let idx = 0; idx < left.byteLength; idx += 1) {
        if (left[idx] !== right[idx]) {
            return false;
        }
    }

    return true;
}

/**
 * Convert an ArrayBuffer or Uint8Array into a Uint8Array view without copying.
 * @param input - Binary buffer or view.
 * @returns Uint8Array view over the input bytes.
 */
export function asByteView(input: ArrayBuffer | Uint8Array): Uint8Array {
    return input instanceof Uint8Array ? input : new Uint8Array(input);
}

/**
 * Tell whether bytes meets a minimum length and begins with a 4-byte ASCII magic.
 * @param bytes - Source bytes.
 * @param minBytes - Minimum required byte length.
 * @param m0 - Magic byte 0.
 * @param m1 - Magic byte 1.
 * @param m2 - Magic byte 2.
 * @param m3 - Magic byte 3.
 * @returns True when length and all four magic bytes match.
 */
export function hasHeaderMagic(
    bytes: Uint8Array,
    minBytes: number,
    m0: number,
    m1: number,
    m2: number,
    m3: number
): boolean {
    return (
        bytes.byteLength >= minBytes &&
        bytes[0] === m0 &&
        bytes[1] === m1 &&
        bytes[2] === m2 &&
        bytes[3] === m3
    );
}

/**
 * Read a single byte at a validated offset.
 * @param bytes - Source bytes.
 * @param offset - Byte index within bytes.
 * @returns Unsigned 8-bit integer.
 */
export function readUint8(bytes: Uint8Array, offset: number): number {
    return expectDefined(bytes[offset], 'byte');
}

/**
 * Read an unsigned 16-bit little-endian integer without allocating a DataView.
 * @param bytes - Source bytes with at least offset + 2 length.
 * @param offset - Starting byte offset.
 * @returns Unsigned 16-bit integer.
 */
export function readUint16Le(bytes: Uint8Array, offset: number): number {
    return readUint8(bytes, offset) | (readUint8(bytes, offset + 1) << 8);
}

/**
 * Read an unsigned 32-bit little-endian integer without allocating a DataView.
 * @param bytes - Source bytes with at least offset + 4 length.
 * @param offset - Starting byte offset.
 * @returns Unsigned 32-bit integer.
 */
export function readUint32Le(bytes: Uint8Array, offset: number): number {
    return (
        (readUint16Le(bytes, offset) |
            (readUint16Le(bytes, offset + 2) << 16)) >>>
        0
    );
}

/**
 * Read a 64-bit little-endian IEEE 754 float without allocating a DataView.
 * @param bytes - Source bytes with at least offset + 8 length.
 * @param offset - Starting byte offset.
 * @returns Decoded IEEE 754 number.
 */
export function readFloat64Le(bytes: Uint8Array, offset: number): number {
    for (let idx = 0; idx < 8; idx += 1) {
        SCRATCH_BYTES[idx] = readUint8(bytes, offset + idx);
    }

    return SCRATCH_VIEW.getFloat64(0, true);
}
