import type { DnsName, DnsRecord } from '../dns.ts';
import { DNS_TYPE, encodeName } from '../dns.ts';

export const SERVICE: DnsName = ['_googlecast', '_tcp', 'local'];

/**
 * Build a one-question query packet.
 * @param name - Name asked for.
 * @param type - Record type asked for.
 * @param options - Query options.
 * @param options.id - Query id (default 0).
 * @param options.unicast - Whether to set the unicast-response bit.
 * @returns Packet bytes.
 */
export function queryPacket(
    name: DnsName,
    type: number,
    options: { readonly id?: number; readonly unicast?: boolean } = {}
): Buffer {
    const head = Buffer.alloc(12);
    const tail = Buffer.alloc(4);

    head.writeUInt16BE(options.id ?? 0, 0);
    head.writeUInt16BE(1, 4);
    tail.writeUInt16BE(type, 0);
    tail.writeUInt16BE(options.unicast === true ? 0x8001 : 1, 2);

    return Buffer.concat([head, encodeName(name), tail]);
}

/**
 * Read the entries of a TXT record.
 * @param records - Records to search.
 * @returns Keys and values.
 */
export function txtOf(
    records: readonly DnsRecord[]
): Readonly<Record<string, string>> {
    const data =
        records.find((record) => record.type === DNS_TYPE.TXT)?.data ??
        new Uint8Array();
    const entries: [string, string][] = [];

    for (
        let offset = 0;
        offset < data.byteLength;
        offset += 1 + (data[offset] ?? 0)
    ) {
        const text = Buffer.from(
            data.subarray(offset + 1, offset + 1 + (data[offset] ?? 0))
        ).toString('utf8');
        const equals = text.indexOf('=');

        entries.push([text.slice(0, equals), text.slice(equals + 1)]);
    }

    return Object.fromEntries(entries);
}
