import { resolve as resolvePath } from 'node:path';
import { expect, test } from '@playwright/test';
import { DISH_NAMESPACE, PROTOCOL_VERSION } from '../src/domain/protocol';
import {
    connectCastClient,
    type CastClient,
    type ReceivedJson
} from '../tools/cast-bridge/__tests__/castClient.helpers';
import { DEFAULT_TIMING, startBridge } from '../tools/cast-bridge/bridge';
import { createCertificate } from '../tools/cast-bridge/certificate';
import { createPageOpener } from '../tools/cast-bridge/chromeBrowser';
import { NAMESPACE } from '../tools/cast-bridge/deviceModel';
import { loadDevelopmentChain } from '../tools/cast-bridge/developmentChain';
import { openMulticastSocket } from '../tools/cast-bridge/multicastSocket';
import { parseOptions } from '../tools/cast-bridge/options';
import {
    addSenderCandidate,
    answerOffer,
    readCandidate,
    stopSender
} from './support/loopbackSender';

const APP_ID = '504F4E7F';

test.use({
    launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'] }
});

/**
 * Send one Dish message to the running app and wait for its reply.
 * @param client - Connected CASTV2 client.
 * @param transportId - Transport id of the app.
 * @param message - Dish message with a requestId.
 * @returns The reply.
 */
async function ask(
    client: CastClient,
    transportId: string,
    message: Readonly<Record<string, unknown>>
): Promise<ReceivedJson['body']> {
    client.send(transportId, DISH_NAMESPACE, message);

    const { body } = await client.receive(
        (received) =>
            received.namespace === DISH_NAMESPACE &&
            received.body['requestId'] === message['requestId']
    );

    return body;
}

/**
 * Open the virtual connections a sender needs and launch the app.
 * @param client - Connected CASTV2 client.
 * @returns Transport id of the app.
 */
async function launchApp(client: CastClient): Promise<string> {
    client.send('receiver-0', NAMESPACE.CONNECTION, { type: 'CONNECT' });
    client.send('receiver-0', NAMESPACE.RECEIVER, {
        appId: APP_ID,
        requestId: 1,
        type: 'LAUNCH'
    });

    const { body } = await client.receive(
        (message) =>
            message.body['type'] === 'RECEIVER_STATUS' &&
            message.body['requestId'] === 1
    );

    expect(body).toMatchObject({
        status: {
            applications: [
                { appId: APP_ID, namespaces: [{ name: DISH_NAMESPACE }] }
            ]
        }
    });

    const transportId =
        /"transportId":"([^"]+)"/u.exec(JSON.stringify(body))?.[1] ?? '';

    expect(transportId).not.toBe('');
    client.send(transportId, NAMESPACE.CONNECTION, { type: 'CONNECT' });

    return transportId;
}

test('a CASTV2 sender launches the real receiver through the bridge, streams to it and stops it', async ({
    page
}, testInfo) => {
    const certificate = await createCertificate('e2e');
    const { credentials } = await loadDevelopmentChain(
        testInfo.outputPath('state')
    );
    const log: string[] = [];
    const bridge = await startBridge(
        parseOptions(['--port=0', '--status-port=0', '--no-mdns'], 'e2e'),
        {
            appId: APP_ID,
            certificate,
            credentials,
            distDir: resolvePath(process.cwd(), 'dist'),
            interfaces: [
                { address: '127.0.0.1', internal: true, name: 'lo', prefix: 8 }
            ],
            log: (text) => {
                log.push(text);
            },
            openAppPage: createPageOpener('chromium', true),
            openSocket: openMulticastSocket,
            timing: DEFAULT_TIMING
        }
    );
    const readStatus = async (): Promise<unknown> =>
        (await fetch(bridge.statusUrl)).json();

    try {
        const owner = await connectCastClient(
            bridge.castPort,
            certificate.cert
        );
        const transportId = await launchApp(owner);

        expect(
            await ask(owner, transportId, { requestId: 'ping', type: 'PING' })
        ).toMatchObject({
            display: { height: 1080, width: 1920 },
            phase: 'ready',
            protocol: PROTOCOL_VERSION,
            stream: null,
            type: 'STATUS'
        });
        expect(await readStatus()).toMatchObject({
            app: { senders: ['connection-1:sender-0'], state: 'running' },
            media: { audio: null },
            receiver: { phase: 'ready', type: 'STATUS' }
        });

        // Valid JSON, and deeper than Node can write.
        owner.sendText(
            transportId,
            DISH_NAMESPACE,
            `${'['.repeat(30_000)}${']'.repeat(30_000)}`
        );
        expect(
            await ask(owner, transportId, { requestId: 'after', type: 'PING' })
        ).toMatchObject({ phase: 'ready', type: 'STATUS' });

        const offer = await ask(owner, transportId, {
            audio: true,
            hintMs: 0,
            mode: 'webrtc-media',
            overlay: 'off',
            requestId: 'start',
            type: 'STREAM_START',
            videoSyncDelayMs: 0
        });

        expect(offer['type']).toBe('STREAM_OFFER');

        const answer = await answerOffer(page, String(offer['sdp']));

        expect(
            await ask(owner, transportId, {
                requestId: 'answer',
                sdp: answer.sdp,
                sessionId: offer['sessionId'],
                type: 'STREAM_ANSWER'
            })
        ).toMatchObject({ type: 'STREAM_ACK' });

        for (const { body } of owner.received) {
            const candidate = readCandidate(body);

            if (candidate !== null) {
                await addSenderCandidate(page, candidate);
            }
        }

        await expect.poll(readStatus, { timeout: 20_000 }).toMatchObject({
            media: {
                audio: { audible: true, flowing: true },
                video: { height: 360, paused: false, width: 640 }
            }
        });

        const other = await connectCastClient(
            bridge.castPort,
            certificate.cert
        );

        other.send(transportId, NAMESPACE.CONNECTION, { type: 'CONNECT' });
        expect(
            await ask(other, transportId, { requestId: 'mine', type: 'STOP' })
        ).toMatchObject({ code: 'not-owner', type: 'ERROR' });

        owner.send(transportId, DISH_NAMESPACE, { type: 'STOP' });
        await owner.receive(
            ({ body, from }) => from === transportId && body['type'] === 'CLOSE'
        );
        await expect
            .poll(readStatus)
            .toMatchObject({ app: null, media: null, receiver: null });
        await stopSender(page);
        expect(
            log.filter((line) => line.startsWith('Receiver ')),
            log.join('\n')
        ).toEqual([]);
    } finally {
        await bridge.close();
    }
});
