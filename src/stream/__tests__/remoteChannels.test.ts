import { describe, expect, test } from 'vitest';
import {
    createFakeDataChannel,
    createFakeStage,
    createFakeStreamEnv,
    type FakeDataChannel,
    type FakeStreamEnv
} from '../../test/fakeStreamScope';
import type { StreamScope } from '../types';
import { startWebCodecsDcSession } from '../webcodecsDcSession';
import { startWebRtcMediaSession } from '../webrtcMediaSession';
import { dcRequest } from './webcodecsDcSession.helpers';

const FLOOD = 400;

/**
 * Wrap a fake browser scope so that every timer it arms is counted.
 * @param env - Fake browser environment.
 * @returns The scope and the count so far.
 */
function countTimers(env: FakeStreamEnv): {
    readonly armed: () => number;
    readonly scope: StreamScope;
} {
    let armed = 0;

    return {
        armed: (): number => armed,
        scope: {
            ...env.scope,
            setInterval: (handler: () => void, timeout: number): number => {
                armed += 1;

                return env.scope.setInterval(handler, timeout);
            },
            setTimeout: (handler: () => void, timeout: number): number => {
                armed += 1;

                return env.scope.setTimeout(handler, timeout);
            }
        }
    };
}

/**
 * Announce many open channels with one label.
 * @param env - Fake browser environment.
 * @param label - Label they all carry.
 * @returns The channels.
 */
function flood(env: FakeStreamEnv, label: string): readonly FakeDataChannel[] {
    const channels = Array.from({ length: FLOOD }, () => {
        const channel = createFakeDataChannel(label, 'open');

        channel.onmessage = (): void => undefined;
        channel.onopen = (): void => undefined;

        return channel;
    });

    for (const channel of channels) {
        env.pcs[0]?.emitDataChannel(channel);
    }

    return channels;
}

describe('one remote channel of each kind', () => {
    test.each([
        ['clock', 2],
        ['video', 0],
        ['video-u', 0],
        ['audio', 0]
    ])(
        'webcodecs-dc takes the first %s channel and closes and counts the rest',
        async (label, timers) => {
            const env = createFakeStreamEnv();
            const { armed, scope } = countTimers(env);
            const { session } = await startWebCodecsDcSession(
                scope,
                createFakeStage().port,
                dcRequest({ audio: true })
            );
            const before = armed();
            const [first, ...rest] = flood(env, label);

            expect(armed() - before).toBe(timers);
            expect(first?.closed()).toBe(false);
            expect(first?.onmessage).not.toBeNull();
            expect(rest.every((channel) => channel.closed())).toBe(true);
            expect(
                rest.every(
                    (channel) =>
                        channel.onmessage === null && channel.onopen === null
                )
            ).toBe(true);
            expect((await session.getMetrics()).metrics).toMatchObject({
                channelsRefused: FLOOD - 1
            });
        }
    );

    test.each([
        ['meta', 6],
        ['audio', 0]
    ])(
        'webrtc-media takes the first %s channel and closes and counts the rest',
        async (label, timers) => {
            const env = createFakeStreamEnv();
            const { armed, scope } = countTimers(env);
            const { session } = await startWebRtcMediaSession(
                scope,
                createFakeStage().port,
                {
                    ...dcRequest({ audio: true, dcAudio: true }),
                    mode: 'webrtc-media',
                    render: 'video'
                }
            );
            const before = armed();
            const [first, ...rest] = flood(env, label);

            expect(armed() - before).toBe(timers);
            expect(first?.closed()).toBe(false);
            expect(rest.every((channel) => channel.closed())).toBe(true);
            expect((await session.getMetrics()).metrics).toMatchObject({
                channelsRefused: FLOOD - 1
            });
        }
    );

    test('a channel nobody asked for is left alone, and none is taken after the end', async () => {
        const env = createFakeStreamEnv();
        const { session } = await startWebCodecsDcSession(
            env.scope,
            createFakeStage().port,
            dcRequest()
        );

        for (const label of ['audio', 'constructor', 'other']) {
            const [channel] = flood(env, label);

            const before = channel?.onmessage;

            env.pcs[0]?.emitDataChannel(channel ?? expect.fail('no channel'));
            expect(channel?.closed(), label).toBe(false);
            expect(channel?.onmessage, label).toBe(before);
        }

        const announce = env.pcs[0]?.ondatachannel;
        const late = createFakeDataChannel('clock', 'open');

        session.stop();
        announce?.({ channel: late });
        expect(late.onmessage).toBeNull();
    });
});
