import { verify, X509Certificate } from 'node:crypto';

/**
 * Read a protobuf message as a sender would: one map entry per field, varints
 * as numbers. Written apart from the bridge's own reader on purpose.
 * @param bytes - Message bytes.
 * @returns Fields by number.
 */
export function protobufFields(
    bytes: Uint8Array
): ReadonlyMap<number, Buffer | number> {
    const buffer = Buffer.from(bytes);
    const fields = new Map<number, Buffer | number>();
    let at = 0;
    const varint = (): number => {
        let value = 0;
        let shift = 1;

        for (;;) {
            const byte = buffer.readUInt8(at);

            at += 1;
            value += (byte & 0x7f) * shift;
            shift *= 128;

            if (byte < 0x80) {
                return value;
            }
        }
    };

    while (at < buffer.byteLength) {
        const tag = varint();
        const value = varint();

        if (tag % 8 === 0) {
            fields.set(tag >> 3, value);
        } else {
            fields.set(tag >> 3, buffer.subarray(at, at + value));
            at += value;
        }
    }

    return fields;
}

/**
 * Read a field that must hold bytes.
 * @param fields - Fields.
 * @param number - Field number.
 * @returns Its bytes, empty when it is absent.
 */
function bytesOf(
    fields: ReadonlyMap<number, Buffer | number>,
    number: number
): Buffer {
    const value = fields.get(number);

    return Buffer.isBuffer(value) ? value : Buffer.alloc(0);
}

/**
 * Check an answer to a device authentication challenge as a sender does.
 * @param message - DeviceAuthMessage bytes.
 * @param nonce - The nonce this sender sent.
 * @param peerCertificate - DER of the certificate of this TLS connection.
 * @param root - The root to trust, PEM.
 * @returns Why it is refused, or null when it is accepted.
 */
export function refuseAnswer(
    message: Uint8Array,
    nonce: Uint8Array,
    peerCertificate: Uint8Array,
    root: string
): string | null {
    const answer = protobufFields(bytesOf(protobufFields(message), 2));
    const trusted = new X509Certificate(root);
    const intermediate = new X509Certificate(bytesOf(answer, 3));
    const device = new X509Certificate(bytesOf(answer, 2));

    if (
        !trusted.ca ||
        !trusted.verify(trusted.publicKey) ||
        !intermediate.ca ||
        !intermediate.checkIssued(trusted) ||
        !intermediate.verify(trusted.publicKey) ||
        device.ca ||
        !device.checkIssued(intermediate) ||
        !device.verify(intermediate.publicKey)
    ) {
        return 'chain';
    }

    if (!bytesOf(answer, 5).equals(nonce)) {
        return 'nonce';
    }

    return verify(
        answer.get(6) === 1 ? 'sha256' : 'sha1',
        Buffer.concat([nonce, peerCertificate]),
        device.publicKey,
        bytesOf(answer, 1)
    )
        ? null
        : 'signature';
}
