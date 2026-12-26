import { createHash } from 'node:crypto';

/** The longest message the receiver page may send in one piece. */
export const MAX_SOCKET_MESSAGE_BYTES = 1_048_576;

const ACCEPT_SUFFIX = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OPCODE = Object.freeze({
    CLOSE: 0x8,
    CONTINUATION: 0x0,
    PING: 0x9,
    PONG: 0xa,
    TEXT: 0x1
});

export type SocketEvent =
    | { readonly data: Uint8Array; readonly type: 'ping' }
    | { readonly text: string; readonly type: 'text' }
    | { readonly type: 'close' | 'error' };

export interface SocketReader {
    readonly push: (chunk: Uint8Array) => readonly SocketEvent[];
}

interface SocketFrame {
    readonly end: number;
    readonly final: boolean;
    readonly opcode: number;
    readonly payload: Buffer;
}

/**
 * Answer a WebSocket handshake key (RFC 6455, section 4.2.2).
 * @param key - Sec-WebSocket-Key of the request.
 * @returns Sec-WebSocket-Accept of the response.
 */
export function acceptKey(key: string): string {
    return createHash('sha1').update(`${key}${ACCEPT_SUFFIX}`).digest('base64');
}

/**
 * Encode one unfragmented, unmasked server frame.
 * @param opcode - Frame opcode.
 * @param payload - Frame payload.
 * @returns Frame bytes.
 */
function encodeServerFrame(opcode: number, payload: Uint8Array): Uint8Array {
    const { byteLength } = payload;
    let head = Buffer.from([0x80 + opcode, byteLength]);

    if (byteLength > 0xffff) {
        head = Buffer.alloc(10);
        head.writeUInt8(0x80 + opcode, 0);
        head.writeUInt8(127, 1);
        head.writeBigUInt64BE(BigInt(byteLength), 2);
    } else if (byteLength > 125) {
        head = Buffer.alloc(4);
        head.writeUInt8(0x80 + opcode, 0);
        head.writeUInt8(126, 1);
        head.writeUInt16BE(byteLength, 2);
    }

    return Buffer.concat([head, payload]);
}

/**
 * Encode a text message to the page.
 * @param text - Message text.
 * @returns Frame bytes.
 */
export function encodeTextFrame(text: string): Uint8Array {
    return encodeServerFrame(OPCODE.TEXT, Buffer.from(text));
}

/**
 * Encode the answer to a ping.
 * @param data - The ping's payload.
 * @returns Frame bytes.
 */
export function encodePongFrame(data: Uint8Array): Uint8Array {
    return encodeServerFrame(OPCODE.PONG, data);
}

/**
 * Read a client frame's payload length, which may follow in 2 or 8 bytes.
 * @param bytes - Buffered bytes, at least two.
 * @returns The length and the offset of the mask, or null when more is needed.
 */
function readLength(
    bytes: Buffer
): { readonly length: number; readonly maskAt: number } | null {
    const short = bytes.readUInt8(1) % 0x80;

    if (short < 126) {
        return { length: short, maskAt: 2 };
    }

    if (short === 126) {
        return bytes.byteLength < 4
            ? null
            : { length: bytes.readUInt16BE(2), maskAt: 4 };
    }

    return bytes.byteLength < 10
        ? null
        : { length: Number(bytes.readBigUInt64BE(2)), maskAt: 10 };
}

/**
 * Read one client frame.
 * @param bytes - Buffered bytes.
 * @returns The frame, 'more' when it is incomplete, or 'error' when no client
 * may send it: unmasked, with reserved bits set or too long.
 */
function readClientFrame(bytes: Buffer): SocketFrame | 'error' | 'more' {
    if (bytes.byteLength < 2) {
        return 'more';
    }

    const first = bytes.readUInt8(0);

    if ((first & 0x70) !== 0 || bytes.readUInt8(1) < 0x80) {
        return 'error';
    }

    const head = readLength(bytes);

    if (head === null) {
        return 'more';
    }

    if (head.length > MAX_SOCKET_MESSAGE_BYTES) {
        return 'error';
    }

    const start = head.maskAt + 4;
    const end = start + head.length;

    if (bytes.byteLength < end) {
        return 'more';
    }

    const mask = bytes.subarray(head.maskAt, start);
    const payload = Buffer.from(bytes.subarray(start, end));

    for (let index = 0; index < payload.byteLength; index += 1) {
        payload.writeUInt8(
            payload.readUInt8(index) ^ mask.readUInt8(index % 4),
            index
        );
    }

    return { end, final: first >= 0x80, opcode: first % 0x10, payload };
}

/**
 * Create a reader that turns a page's byte stream into WebSocket events.
 * After a close or an error it reports nothing more.
 * @returns Socket reader.
 */
export function createSocketReader(): SocketReader {
    let buffered = Buffer.alloc(0);
    let ended = false;
    let messageBytes = 0;
    let messageParts: Buffer[] | null = null;

    const readData = (frame: SocketFrame): SocketEvent | null => {
        const isFirst = frame.opcode === OPCODE.TEXT;

        if (
            isFirst !== (messageParts === null) ||
            (!isFirst && frame.opcode !== OPCODE.CONTINUATION)
        ) {
            return { type: 'error' };
        }

        const totalBytes = messageBytes + frame.payload.byteLength;

        if (totalBytes > MAX_SOCKET_MESSAGE_BYTES) {
            return { type: 'error' };
        }

        if (isFirst && frame.final) {
            return { text: frame.payload.toString('utf8'), type: 'text' };
        }

        const parts = messageParts ?? [];

        parts.push(frame.payload);

        if (!frame.final) {
            messageParts = parts;
            messageBytes = totalBytes;

            return null;
        }

        messageParts = null;
        messageBytes = 0;

        return {
            text: Buffer.concat(parts, totalBytes).toString('utf8'),
            type: 'text'
        };
    };
    const readFrame = (frame: SocketFrame): SocketEvent | null => {
        switch (frame.opcode) {
            case OPCODE.CLOSE:
                return { type: 'close' };
            case OPCODE.PING:
                return { data: frame.payload, type: 'ping' };
            case OPCODE.PONG:
                return null;
            default:
                return readData(frame);
        }
    };

    return {
        push: (chunk): readonly SocketEvent[] => {
            const events: SocketEvent[] = [];

            buffered = Buffer.concat([buffered, chunk]);

            while (!ended) {
                const frame = readClientFrame(buffered);

                if (frame === 'more') {
                    break;
                }

                const event: SocketEvent | null =
                    frame === 'error' ? { type: 'error' } : readFrame(frame);

                if (frame !== 'error') {
                    buffered = buffered.subarray(frame.end);
                }

                if (event !== null) {
                    events.push(event);
                    ended = event.type === 'close' || event.type === 'error';
                }
            }

            return events;
        }
    };
}
