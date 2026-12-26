/** DNS record types the bridge speaks. */
export const DNS_TYPE = Object.freeze({
    A: 1,
    ANY: 255,
    PTR: 12,
    SRV: 33,
    TXT: 16
});

/** A domain name as its labels: an instance name may itself contain dots. */
export type DnsName = readonly string[];

export interface DnsQuestion {
    readonly name: DnsName;
    readonly type: number;
    /** The asker would rather be answered directly than by multicast. */
    readonly unicast: boolean;
}

export interface DnsQuery {
    readonly id: number;
    readonly questions: readonly DnsQuestion[];
}

export interface DnsRecord {
    readonly data: Uint8Array;
    readonly name: DnsName;
    readonly ttlSeconds: number;
    readonly type: number;
    /** Only this device holds the record, so others drop what they cached. */
    readonly unique: boolean;
}

export interface DnsResponse {
    readonly additionals: readonly DnsRecord[];
    readonly answers: readonly DnsRecord[];
    readonly id: number;
    readonly questions: readonly DnsQuestion[];
}

const CLASS_IN = 1;
const HEADER_BYTES = 12;
export const MAX_LABEL_BYTES = 63;
/** The longest name DNS allows, lengths and the final zero included. */
const MAX_NAME_BYTES = 255;
const MAX_NAME_JUMPS = 16;
/** The largest mDNS packet (RFC 6762, section 17). */
const MAX_PACKET_BYTES = 9000;
const MAX_QUESTIONS = 64;
const RESPONSE_FLAGS = 0x8400;
const TOP_BIT = 0x8000;

/**
 * Write an unsigned 16-bit integer, big-endian.
 * @param value - Value.
 * @returns Two bytes.
 */
function uint16(value: number): Uint8Array {
    return Uint8Array.of(Math.floor(value / 0x100), value % 0x100);
}

/**
 * Encode a name without compression.
 * @param name - Labels of at most 63 bytes each.
 * @returns Name bytes.
 */
export function encodeName(name: DnsName): Uint8Array {
    return Buffer.concat([
        ...name.flatMap((label) => {
            const bytes = Buffer.from(label);

            if (bytes.byteLength === 0 || bytes.byteLength > MAX_LABEL_BYTES) {
                throw new RangeError(`Not a DNS label: ${label}`);
            }

            return [Uint8Array.of(bytes.byteLength), bytes];
        }),
        Uint8Array.of(0)
    ]);
}

/**
 * Encode the data of an SRV record with priority and weight zero.
 * @param port - TCP port of the service.
 * @param target - Host name of the service.
 * @returns Record data.
 */
export function encodeSrvData(port: number, target: DnsName): Uint8Array {
    return Buffer.concat([
        uint16(0),
        uint16(0),
        uint16(port),
        encodeName(target)
    ]);
}

/**
 * Encode the data of a TXT record. An entry longer than the 255 bytes DNS
 * allows is cut at a character.
 * @param entries - Keys and values, in order.
 * @returns Record data.
 */
export function encodeTxtData(
    entries: readonly (readonly [string, string])[]
): Uint8Array {
    return Buffer.concat(
        entries.flatMap(([key, value]) => {
            const entry = new Uint8Array(255);
            const { written } = new TextEncoder().encodeInto(
                `${key}=${value}`,
                entry
            );

            return [Uint8Array.of(written), entry.subarray(0, written)];
        })
    );
}

/**
 * Encode a response packet.
 * @param response - Response to encode.
 * @returns Packet bytes.
 */
export function encodeDnsResponse(response: DnsResponse): Uint8Array {
    const { additionals, answers, id, questions } = response;

    return Buffer.concat([
        uint16(id),
        uint16(RESPONSE_FLAGS),
        uint16(questions.length),
        uint16(answers.length),
        uint16(0),
        uint16(additionals.length),
        ...questions.flatMap((question) => [
            encodeName(question.name),
            uint16(question.type),
            uint16(CLASS_IN)
        ]),
        ...[...answers, ...additionals].flatMap((record) => [
            encodeName(record.name),
            uint16(record.type),
            uint16(CLASS_IN + (record.unique ? TOP_BIT : 0)),
            uint16(0),
            uint16(record.ttlSeconds),
            uint16(record.data.byteLength),
            record.data
        ])
    ]);
}

interface ReadName {
    /** Null when a label is not UTF-8: it could not be written back as it was. */
    readonly name: DnsName | null;
    readonly next: number;
}

/**
 * Decode a label strictly, so that encoding it again gives the same bytes.
 * @param bytes - Label bytes.
 * @returns The label, or null when it is not UTF-8.
 */
function readLabel(bytes: Uint8Array): string | null {
    try {
        return new TextDecoder('utf-8', {
            fatal: true,
            ignoreBOM: true
        }).decode(bytes);
    } catch {
        return null;
    }
}

/**
 * Read a name, following compression pointers a bounded number of times. A
 * name has at most 255 bytes, so this never does more work than that.
 * @param packet - Whole packet.
 * @param start - Offset of the name.
 * @returns The name and the offset after it, or null when it is malformed.
 */
function readName(packet: Buffer, start: number): ReadName | null {
    const labels: (string | null)[] = [];
    let jumps = 0;
    let next: number | null = null;
    let offset = start;
    let size = 1;

    while (offset < packet.byteLength) {
        const length = packet.readUInt8(offset);

        if (length === 0) {
            const name = labels.filter((label) => label !== null);

            return {
                name: name.length === labels.length ? name : null,
                next: next ?? offset + 1
            };
        }

        if (length > MAX_LABEL_BYTES) {
            jumps += 1;

            if (
                length < 0xc0 ||
                offset + 2 > packet.byteLength ||
                jumps > MAX_NAME_JUMPS
            ) {
                return null;
            }

            next ??= offset + 2;
            offset = packet.readUInt16BE(offset) % 0x4000;
        } else {
            size += 1 + length;

            if (size > MAX_NAME_BYTES) {
                return null;
            }

            labels.push(
                readLabel(packet.subarray(offset + 1, offset + 1 + length))
            );
            offset += 1 + length;
        }
    }

    return null;
}

/**
 * Parse the questions of an mDNS query. A question that could not be written
 * back byte for byte is left out: the answer repeats what it answers.
 * @param bytes - Packet bytes.
 * @returns The query, or null for a response, a malformed packet, or one that
 * is larger or asks more than any real sender does.
 */
export function parseDnsQuery(bytes: Uint8Array): DnsQuery | null {
    if (
        bytes.byteLength < HEADER_BYTES ||
        bytes.byteLength > MAX_PACKET_BYTES
    ) {
        return null;
    }

    const packet = Buffer.from(bytes);
    const count = packet.readUInt16BE(4);

    if (packet.readUInt16BE(2) >= TOP_BIT || count > MAX_QUESTIONS) {
        return null;
    }

    const questions: DnsQuestion[] = [];
    let offset = HEADER_BYTES;

    for (let index = 0; index < count; index += 1) {
        const read = readName(packet, offset);

        if (read === null || read.next + 4 > packet.byteLength) {
            return null;
        }

        if (read.name !== null) {
            questions.push({
                name: read.name,
                type: packet.readUInt16BE(read.next),
                unicast: packet.readUInt16BE(read.next + 2) >= TOP_BIT
            });
        }

        offset = read.next + 4;
    }

    return { id: packet.readUInt16BE(0), questions };
}

/**
 * Tell whether a packet says it is a response: every neighbour's answers
 * arrive too, and are nothing to complain about.
 * @param bytes - Packet bytes.
 * @returns True when the response bit is set.
 */
export function isDnsResponse(bytes: Uint8Array): boolean {
    return (bytes[2] ?? 0) >= 0x80;
}

/**
 * Compare two names the way DNS does, ignoring ASCII case.
 * @param a - One name.
 * @param b - Another name.
 * @returns True when they name the same thing.
 */
export function sameName(a: DnsName, b: DnsName): boolean {
    return (
        a.length === b.length &&
        a.every(
            (label, index) => label.toLowerCase() === b[index]?.toLowerCase()
        )
    );
}
