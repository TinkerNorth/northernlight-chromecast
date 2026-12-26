import { expect, test } from '@playwright/test';
import { declineDataChannel } from './support/sdpAnswer';

const SESSION = ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0'];
const VIDEO = [
    'm=video 9 UDP/TLS/RTP/SAVPF 102',
    'c=IN IP4 0.0.0.0',
    'a=ice-ufrag:abcd',
    'a=mid:0',
    'a=sendonly',
    'a=rtpmap:102 H264/90000'
];
const APPLICATION = [
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    'b=AS:30',
    'a=ice-ufrag:abcd',
    'a=fingerprint:sha-256 AB:CD',
    'a=setup:active',
    'a=mid:2',
    'a=sctp-port:5000',
    'a=max-message-size:262144'
];
const AUDIO = ['m=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=mid:12', 'a=sendonly'];

/**
 * Join SDP lines, each with its line end.
 * @param parts - Groups of lines.
 * @returns The description.
 */
function sdpOf(...parts: readonly (readonly string[])[]): string {
    return parts
        .flat()
        .map((line) => `${line}\r\n`)
        .join('');
}

test('rejects the application section and touches nothing else', () => {
    const rejected = [
        'm=application 0 UDP/DTLS/SCTP webrtc-datachannel',
        'c=IN IP4 0.0.0.0',
        'a=mid:2'
    ];

    expect(
        declineDataChannel(
            sdpOf(
                SESSION,
                ['a=group:BUNDLE 0 2 12', 'a=msid-semantic: WMS 2'],
                VIDEO,
                APPLICATION,
                AUDIO
            )
        )
    ).toBe(
        sdpOf(
            SESSION,
            ['a=group:BUNDLE 0 12', 'a=msid-semantic: WMS 2'],
            VIDEO,
            rejected,
            AUDIO
        )
    );
});

test('rejects a section that is last, or that no group names, and stays the same a second time', () => {
    const once = declineDataChannel(sdpOf(SESSION, VIDEO, APPLICATION));

    expect(once).toContain('\r\nm=application 0 ');
    expect(once.endsWith('\r\na=mid:2\r\n')).toBe(true);
    expect(declineDataChannel(once)).toBe(once);
});

test('leaves an answer without an application section, or one without a mid, alone', () => {
    const media = sdpOf(SESSION, ['a=group:BUNDLE 0 12'], VIDEO, AUDIO);
    const nameless = sdpOf(SESSION, [
        'm=application 9 UDP/DTLS/SCTP webrtc-datachannel'
    ]);

    expect(declineDataChannel(media)).toBe(media);
    expect(declineDataChannel(nameless)).toBe(nameless);
    expect(declineDataChannel('')).toBe('');
});
