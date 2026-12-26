/** The largest message body a Cast device takes. */
export const MAX_FRAME_BODY_BYTES = 65_536;

const LENGTH_BYTES = 4;

export interface FrameBatch {
    /** True once a length was announced that no Cast message may have. */
    readonly broken: boolean;
    readonly frames: readonly Uint8Array[];
}

export interface FrameReader {
    readonly push: (chunk: Uint8Array) => FrameBatch;
}

/**
 * Tell whether a message body may be sent at all.
 * @param length - Body length in bytes.
 * @returns True for 1 to 65536 bytes.
 */
function isBodyLength(length: number): boolean {
    return length > 0 && length <= MAX_FRAME_BODY_BYTES;
}

/**
 * Prefix a message body with its length: four bytes, big-endian.
 * @param body - Message body.
 * @returns The frame, or null when the body is empty or too long.
 */
export function encodeFrame(body: Uint8Array): Uint8Array | null {
    if (!isBodyLength(body.byteLength)) {
        return null;
    }

    const length = Buffer.alloc(LENGTH_BYTES);

    length.writeUInt32BE(body.byteLength);

    return Buffer.concat([length, body]);
}

/**
 * Create a reader that turns a TLS byte stream back into message bodies,
 * however the stream was cut. A broken stream stays broken: there is no way
 * to find the next frame.
 * @returns Frame reader.
 */
export function createFrameReader(): FrameReader {
    let broken = false;
    let buffered = Buffer.alloc(0);

    return {
        push: (chunk): FrameBatch => {
            const frames: Uint8Array[] = [];

            buffered = Buffer.concat([buffered, chunk]);

            while (!broken && buffered.byteLength >= LENGTH_BYTES) {
                const length = buffered.readUInt32BE(0);
                const end = LENGTH_BYTES + length;

                broken = !isBodyLength(length);

                if (broken || buffered.byteLength < end) {
                    break;
                }

                frames.push(Uint8Array.from(buffered.subarray(4, end)));
                buffered = buffered.subarray(end);
            }

            return { broken, frames };
        }
    };
}
