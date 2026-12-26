import { sign, type KeyObject } from 'node:crypto';
import { bytesField, readFields, varintField } from './protobuf.ts';

/** Field numbers of DeviceAuthMessage (cast_channel.proto). */
const MESSAGE_FIELD = Object.freeze({ CHALLENGE: 1, ERROR: 3, RESPONSE: 2 });
/** Field numbers of AuthChallenge. */
const CHALLENGE_FIELD = Object.freeze({ HASH: 3, NONCE: 2, SIGNATURE: 1 });
/** Field numbers of AuthResponse. */
const RESPONSE_FIELD = Object.freeze({
    CERTIFICATE: 2,
    HASH: 6,
    INTERMEDIATE: 3,
    NONCE: 5,
    SIGNATURE: 1,
    SIGNATURE_ALGORITHM: 4
});

const ERROR_TYPE_FIELD = 1;
const ERROR_TYPE = Object.freeze({
    INTERNAL_ERROR: 0,
    SIGNATURE_ALGORITHM_UNAVAILABLE: 2
});

/** RSASSA-PKCS1-v1_5: the protocol's default, and all that devices offer. */
const SIGNATURE_PKCS1 = 1;
const SIGNATURE_UNSPECIFIED = 0;

/** The protocol's hash numbers. A sender that asks for none gets SHA-1. */
const HASHES = Object.freeze(['sha1', 'sha256'] as const);

type HashName = (typeof HASHES)[number];

/** A challenge the stand-in can answer. */
export interface AuthChallenge {
    readonly hash: HashName;
    /** Null from a sender older than the field. */
    readonly nonce: Uint8Array | null;
}

/** What the stand-in proves itself with: worth nothing to a genuine sender. */
export interface DeviceCredentials {
    readonly certificate: Uint8Array;
    readonly intermediate: Uint8Array;
    readonly key: KeyObject;
}

/** Answers to a challenge that cannot be answered. */
export const AUTH_ERROR = Object.freeze({
    /** The challenge is not one. */
    malformed: errorMessage(ERROR_TYPE.INTERNAL_ERROR),
    /** It asks for an algorithm no device offers. */
    unsupported: errorMessage(ERROR_TYPE.SIGNATURE_ALGORITHM_UNAVAILABLE)
});

/**
 * Build a DeviceAuthMessage that holds an AuthError.
 * @param type - Error type.
 * @returns Message bytes.
 */
function errorMessage(type: number): Uint8Array {
    return bytesField(MESSAGE_FIELD.ERROR, varintField(ERROR_TYPE_FIELD, type));
}

/**
 * Read a device authentication challenge.
 * @param bytes - DeviceAuthMessage bytes.
 * @returns The challenge, or why it cannot be answered.
 */
export function parseChallenge(
    bytes: Uint8Array
): AuthChallenge | keyof typeof AUTH_ERROR {
    const message = readFields(bytes)?.byteFields;
    const body = message?.get(MESSAGE_FIELD.CHALLENGE);
    const fields = body === undefined ? null : readFields(body);

    if (
        fields === null ||
        message?.has(MESSAGE_FIELD.RESPONSE) === true ||
        message?.has(MESSAGE_FIELD.ERROR) === true
    ) {
        return 'malformed';
    }

    const signature =
        fields.varints.get(CHALLENGE_FIELD.SIGNATURE) ?? SIGNATURE_PKCS1;
    const hash = HASHES[fields.varints.get(CHALLENGE_FIELD.HASH) ?? 0];

    const nonce = fields.byteFields.get(CHALLENGE_FIELD.NONCE);

    return hash === undefined ||
        (signature !== SIGNATURE_PKCS1 && signature !== SIGNATURE_UNSPECIFIED)
        ? 'unsupported'
        : { hash, nonce: nonce === undefined ? null : Uint8Array.from(nonce) };
}

/**
 * Answer a challenge as a device does: sign the sender's nonce followed by
 * the certificate of the TLS connection it came on, so that the answer is
 * worth nothing on any other connection.
 * @param challenge - Challenge.
 * @param credentials - Device key and certificates.
 * @param tlsCertificate - DER of the certificate the connection presented.
 * @returns DeviceAuthMessage bytes with an AuthResponse.
 */
export function answerChallenge(
    challenge: AuthChallenge,
    credentials: DeviceCredentials,
    tlsCertificate: Uint8Array
): Uint8Array {
    const { hash, nonce } = challenge;
    const signature = sign(
        hash,
        Buffer.concat([nonce ?? new Uint8Array(), tlsCertificate]),
        credentials.key
    );

    return bytesField(
        MESSAGE_FIELD.RESPONSE,
        Buffer.concat([
            bytesField(RESPONSE_FIELD.SIGNATURE, signature),
            bytesField(RESPONSE_FIELD.CERTIFICATE, credentials.certificate),
            bytesField(RESPONSE_FIELD.INTERMEDIATE, credentials.intermediate),
            varintField(RESPONSE_FIELD.SIGNATURE_ALGORITHM, SIGNATURE_PKCS1),
            ...(nonce === null
                ? []
                : [bytesField(RESPONSE_FIELD.NONCE, nonce)]),
            varintField(RESPONSE_FIELD.HASH, HASHES.indexOf(hash))
        ])
    );
}
