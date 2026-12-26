import { describe, expect, test } from 'vitest';
import {
    answerQuery,
    buildAdvertisement,
    buildAnnouncement,
    instanceName,
    type DeviceIdentity
} from '../advertisement.ts';
import { DNS_TYPE, encodeName, type DnsName } from '../dns.ts';
import { SERVICE, txtOf } from './dns.helpers.ts';

const DEVICE: DeviceIdentity = {
    id: '0123456789abcdef0123456789abcdef',
    model: 'Chromecast Ultra',
    name: 'Test TV'
};
const HOST: DnsName = ['01234567-89ab-cdef-0123-456789abcdef', 'local'];
const IDLE = buildAdvertisement(DEVICE, null, '192.0.2.7', 8009);

/**
 * Build a parsed one-question query.
 * @param name - Name asked for.
 * @param type - Record type asked for.
 * @returns The query.
 */
function ask(name: DnsName, type: number): Parameters<typeof answerQuery>[1] {
    return { id: 5, questions: [{ name, type, unicast: false }] };
}

describe('mDNS advertisement', () => {
    test('says what a Cast device says: id, name, model, version, capabilities and state', () => {
        expect(txtOf(IDLE.additionals)).toEqual({
            bs: '0123456789AB',
            ca: '5',
            cd: '0123456789ABCDEF0123456789ABCDEF',
            fn: 'Test TV',
            ic: '/setup/icon.png',
            id: DEVICE.id,
            md: 'Chromecast Ultra',
            nf: '1',
            rm: '',
            rs: '',
            st: '0',
            ve: '05'
        });
        expect(
            txtOf(
                buildAdvertisement(DEVICE, 'Ready', '192.0.2.7', 8009)
                    .additionals
            )
        ).toMatchObject({ rs: 'Ready', st: '1' });
        expect(instanceName(DEVICE)).toEqual([
            `Chromecast-Ultra-${DEVICE.id}`,
            ...SERVICE
        ]);
    });

    test('answers a search for Cast devices with everything needed to connect', () => {
        const response = answerQuery(IDLE, ask(SERVICE, DNS_TYPE.PTR), false);

        expect(response).toMatchObject({ id: 0, questions: [] });
        expect(response?.answers).toEqual([
            {
                data: encodeName(instanceName(DEVICE)),
                name: SERVICE,
                ttlSeconds: 4500,
                type: DNS_TYPE.PTR,
                unique: false
            }
        ]);
        expect(response?.additionals.map((record) => record.type)).toEqual([
            DNS_TYPE.TXT,
            DNS_TYPE.SRV,
            DNS_TYPE.A
        ]);
        expect(response?.additionals[2]).toMatchObject({
            data: Uint8Array.of(192, 0, 2, 7),
            name: HOST
        });
    });

    test('answers for one record, for any record and for the list of services', () => {
        expect(answerQuery(IDLE, ask(HOST, DNS_TYPE.A), false)).toMatchObject({
            additionals: [],
            answers: [{ type: DNS_TYPE.A }]
        });
        expect(
            answerQuery(
                IDLE,
                ask(instanceName(DEVICE), DNS_TYPE.ANY),
                false
            )?.answers.map((record) => record.type)
        ).toEqual([DNS_TYPE.TXT, DNS_TYPE.SRV]);
        expect(
            answerQuery(
                IDLE,
                ask(['_services', '_dns-sd', '_udp', 'local'], DNS_TYPE.PTR),
                false
            )?.answers
        ).toMatchObject([{ data: encodeName(SERVICE) }]);
    });

    test('gives a plain DNS resolver its question back and records without the cache-flush bit', () => {
        const query = ask(SERVICE, DNS_TYPE.PTR);
        const response = answerQuery(IDLE, query, true);

        expect(response).toMatchObject({
            id: 5,
            questions: query.questions
        });

        for (const record of [
            ...(response?.answers ?? []),
            ...(response?.additionals ?? [])
        ]) {
            expect(record).toMatchObject({ ttlSeconds: 10, unique: false });
        }
    });

    test('says nothing about anything else', () => {
        expect(
            answerQuery(
                IDLE,
                ask(['_airplay', '_tcp', 'local'], DNS_TYPE.PTR),
                false
            )
        ).toBeNull();
        expect(answerQuery(IDLE, ask(SERVICE, DNS_TYPE.A), false)).toBeNull();
    });

    test('announces every record, and takes every record back when it leaves', () => {
        const hello = buildAnnouncement(IDLE, false);
        const goodbye = buildAnnouncement(IDLE, true);

        expect(hello.answers).toHaveLength(4);
        expect(hello.answers.every((record) => record.ttlSeconds > 0)).toBe(
            true
        );
        expect(goodbye.answers).toHaveLength(4);
        expect(goodbye.answers.every((record) => record.ttlSeconds === 0)).toBe(
            true
        );
    });
});
