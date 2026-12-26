import {
    DNS_TYPE,
    encodeName,
    encodeSrvData,
    encodeTxtData,
    sameName,
    type DnsName,
    type DnsQuery,
    type DnsQuestion,
    type DnsRecord,
    type DnsResponse
} from './dns.ts';

const SERVICE: DnsName = ['_googlecast', '_tcp', 'local'];
const SERVICE_LIST: DnsName = ['_services', '_dns-sd', '_udp', 'local'];

/** Seconds a record that names a host may be cached (RFC 6762, section 10). */
const HOST_TTL = 120;
/** Seconds any other record may be cached (RFC 6762, section 10). */
const SERVICE_TTL = 4500;
/** Most seconds a resolver that is not mDNS may cache (section 6.7). */
const LEGACY_TTL = 10;

const MAX_MODEL_IN_NAME = 20;

/** Video output (bit 0) and audio output (bit 2). */
const CAPABILITIES = '5';

/** What a Cast device says about itself on the network. */
export interface DeviceIdentity {
    /** 32 hexadecimal digits. */
    readonly id: string;
    readonly model: string;
    readonly name: string;
}

export interface Advertisement {
    readonly additionals: readonly DnsRecord[];
    readonly answers: readonly DnsRecord[];
}

/**
 * List the TXT entries of a Cast device. `st` and `rs` say whether an app is
 * running and what it shows.
 * @param identity - Device identity.
 * @param statusText - Status text of the running app, or null when idle.
 * @returns Keys and values, in order.
 */
export function buildTxtEntries(
    identity: DeviceIdentity,
    statusText: string | null
): readonly (readonly [string, string])[] {
    const { id, model, name } = identity;

    return [
        ['id', id],
        ['cd', id.toUpperCase()],
        ['rm', ''],
        ['ve', '05'],
        ['md', model],
        ['ic', '/setup/icon.png'],
        ['fn', name],
        ['ca', CAPABILITIES],
        ['st', statusText === null ? '0' : '1'],
        ['bs', id.slice(0, 12).toUpperCase()],
        ['nf', '1'],
        ['rs', statusText ?? '']
    ];
}

/**
 * Build the device's own label as Cast devices do: model, dash, id.
 * @param identity - Device identity.
 * @returns Label.
 */
export function instanceLabel(identity: DeviceIdentity): string {
    const model = identity.model
        .slice(0, MAX_MODEL_IN_NAME)
        .replaceAll(' ', '-');

    return `${model}-${identity.id}`;
}

/**
 * Name the service instance.
 * @param identity - Device identity.
 * @returns Instance name.
 */
export function instanceName(identity: DeviceIdentity): DnsName {
    return [instanceLabel(identity), ...SERVICE];
}

/**
 * Build every record of the device on one interface.
 * @param identity - Device identity.
 * @param statusText - Status text of the running app, or null when idle.
 * @param address - IPv4 address of the interface.
 * @param port - CASTV2 port.
 * @returns The service pointer first, then the records it leads to.
 */
export function buildAdvertisement(
    identity: DeviceIdentity,
    statusText: string | null,
    address: string,
    port: number
): Advertisement {
    const host: DnsName = [
        identity.id.replace(
            /^(.{8})(.{4})(.{4})(.{4})(.{12})$/u,
            '$1-$2-$3-$4-$5'
        ),
        'local'
    ];
    const instance = instanceName(identity);

    return {
        additionals: [
            {
                data: encodeTxtData(buildTxtEntries(identity, statusText)),
                name: instance,
                ttlSeconds: SERVICE_TTL,
                type: DNS_TYPE.TXT,
                unique: true
            },
            {
                data: encodeSrvData(port, host),
                name: instance,
                ttlSeconds: HOST_TTL,
                type: DNS_TYPE.SRV,
                unique: true
            },
            {
                data: Uint8Array.from(address.split('.').map(Number)),
                name: host,
                ttlSeconds: HOST_TTL,
                type: DNS_TYPE.A,
                unique: true
            }
        ],
        answers: [
            {
                data: encodeName(instance),
                name: SERVICE,
                ttlSeconds: SERVICE_TTL,
                type: DNS_TYPE.PTR,
                unique: false
            }
        ]
    };
}

/**
 * Tell whether a question is about a record.
 * @param question - Question.
 * @param record - Record.
 * @returns True when the type and the name match.
 */
function asksFor(question: DnsQuestion, record: DnsRecord): boolean {
    return (
        (question.type === record.type || question.type === DNS_TYPE.ANY) &&
        sameName(question.name, record.name)
    );
}

/**
 * Answer an mDNS query from the device's records.
 * @param advertisement - Records of the device.
 * @param query - Parsed query.
 * @param legacy - Whether the asker is a plain DNS resolver (its source port
 * is not 5353), which needs its question back and short-lived plain records.
 * @returns The response, or null when the query is about something else.
 */
export function answerQuery(
    advertisement: Advertisement,
    query: DnsQuery,
    legacy: boolean
): DnsResponse | null {
    const records: readonly DnsRecord[] = [
        ...advertisement.answers,
        ...advertisement.additionals,
        {
            data: encodeName(SERVICE),
            name: SERVICE_LIST,
            ttlSeconds: SERVICE_TTL,
            type: DNS_TYPE.PTR,
            unique: false
        }
    ];
    const answers = records.filter((record) =>
        query.questions.some((question) => asksFor(question, record))
    );

    if (answers.length === 0) {
        return null;
    }

    const leadsOn = answers.some((record) => sameName(record.name, SERVICE));
    const additionals = leadsOn
        ? advertisement.additionals.filter(
              (record) => !answers.includes(record)
          )
        : [];

    return legacy
        ? {
              additionals: additionals.map(asLegacy),
              answers: answers.map(asLegacy),
              id: query.id,
              // Only what it answers, so that no question makes it large.
              questions: query.questions.filter((question) =>
                  answers.some((record) => asksFor(question, record))
              )
          }
        : { additionals, answers, id: 0, questions: [] };
}

/**
 * Make a record fit for a plain DNS resolver.
 * @param record - Record.
 * @returns The record with a short life and without the cache-flush bit.
 */
function asLegacy(record: DnsRecord): DnsRecord {
    return { ...record, ttlSeconds: LEGACY_TTL, unique: false };
}

/**
 * Build the unsolicited response that announces the device, or says goodbye.
 * @param advertisement - Records of the device.
 * @param leaving - True to say goodbye: every record expires at once.
 * @returns The response.
 */
export function buildAnnouncement(
    advertisement: Advertisement,
    leaving: boolean
): DnsResponse {
    const records = [...advertisement.answers, ...advertisement.additionals];

    return {
        additionals: [],
        answers: leaving
            ? records.map((record) => ({ ...record, ttlSeconds: 0 }))
            : records,
        id: 0,
        questions: []
    };
}
