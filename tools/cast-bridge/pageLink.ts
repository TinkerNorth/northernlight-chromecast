import { parseJson } from './deviceModel.ts';

/** What the CAF stand-in in the page tells the bridge. */
export type PageMessage =
    | {
          readonly id: number;
          readonly media: Readonly<Record<string, unknown>>;
          readonly type: 'media';
      }
    | {
          readonly namespace: string;
          readonly senderId: string | null;
          readonly text: string;
          readonly type: 'send';
      }
    | { readonly namespaces: readonly string[]; readonly type: 'started' }
    | { readonly text: string; readonly type: 'applicationState' }
    | { readonly type: 'stop' };

/**
 * Tell whether a value is a list of strings.
 * @param value - Value.
 * @returns True for an array that holds only strings.
 */
function isStringList(value: unknown): value is readonly string[] {
    return (
        Array.isArray(value) &&
        value.every((entry) => typeof entry === 'string')
    );
}

/**
 * Tell whether a value is a JSON object.
 * @param value - Value.
 * @returns True for an object that is not an array.
 */
function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse one message from the page.
 * @param message - Message text.
 * @returns The message, or null when it is malformed.
 */
export function parsePageMessage(message: string): PageMessage | null {
    const value = parseJson(message);

    if (!isObject(value)) {
        return null;
    }

    const { id, media, namespace, namespaces, senderId, text, type } = value;

    switch (type) {
        case 'applicationState':
            return typeof text === 'string' ? { text, type } : null;
        case 'media':
            return typeof id === 'number' && isObject(media)
                ? { id, media, type }
                : null;
        case 'send':
            return typeof namespace === 'string' &&
                typeof text === 'string' &&
                (senderId === null || typeof senderId === 'string')
                ? { namespace, senderId, text, type }
                : null;
        case 'started':
            return isStringList(namespaces) ? { namespaces, type } : null;
        case 'stop':
            return { type };
        default:
            return null;
    }
}

/**
 * Connects the CAF stand-in (e2e/support/cafStub.ts) to the bridge, run after
 * the stand-in and before the receiver: everything the receiver does with Cast
 * goes out over a WebSocket, and senders, their messages and the shutdown come
 * in. It also measures what the page plays: the video element's playback
 * quality, and the sound from the statistics of the peer connections the
 * receiver opens. The script is a constant: the WebSocket address of the launch
 * is data that chromeBrowser.ts sets as window.__bridgeSocketUrl beforehand.
 */
export const LINK_SCRIPT = `
(() => {
    const SAMPLE_MS = 500;
    const cast = window.__testCast;
    const outbox = [];
    const peers = new Set();
    const joined = new Set();
    const link = new WebSocket(window.__bridgeSocketUrl);
    const tell = (message) => {
        const text = JSON.stringify(message);
        if (link.readyState === WebSocket.OPEN) {
            link.send(text);
        } else {
            outbox.push(text);
        }
    };
    const NativePeerConnection = window.RTCPeerConnection;
    window.RTCPeerConnection = class RTCPeerConnection extends NativePeerConnection {
        constructor(...args) {
            super(...args);
            peers.add(this);
            this.addEventListener('connectionstatechange', () => {
                if (this.connectionState === 'closed') {
                    peers.delete(this);
                }
            });
        }
        close() {
            peers.delete(this);
            super.close();
        }
    };
    const readInboundAudio = async () => {
        for (const peer of [...peers]) {
            if (peer.connectionState === 'closed') {
                peers.delete(peer);
                continue;
            }
            for (const report of (await peer.getStats()).values()) {
                if (report.type === 'inbound-rtp' && report.kind === 'audio') {
                    return report;
                }
            }
        }
        return null;
    };
    const measureAudio = async () => {
        const before = await readInboundAudio();
        if (before === null) {
            return null;
        }
        await new Promise((resolve) => setTimeout(resolve, SAMPLE_MS));
        const after = await readInboundAudio();
        if (after === null) {
            return null;
        }
        return {
            audible: after.totalAudioEnergy > before.totalAudioEnergy,
            flowing: after.packetsReceived > before.packetsReceived,
            packetsLost: after.packetsLost,
            packetsReceived: after.packetsReceived
        };
    };
    const measureVideo = () => {
        const video = document.querySelector('#streamStage video');
        if (video === null) {
            return null;
        }
        const quality = video.getVideoPlaybackQuality();
        return {
            corruptedVideoFrames: quality.corruptedVideoFrames,
            droppedVideoFrames: quality.droppedVideoFrames,
            height: video.videoHeight,
            muted: video.muted,
            paused: video.paused,
            totalVideoFrames: quality.totalVideoFrames,
            width: video.videoWidth
        };
    };
    const measure = async (id) => {
        const audio = await measureAudio();
        tell({ id, media: { audio, video: measureVideo() }, type: 'media' });
    };
    const handlers = {
        media: ({ id }) => {
            void measure(id);
        },
        message: ({ namespace, senderId, text }) => {
            cast.deliver(namespace, senderId, JSON.parse(text));
        },
        ready: ({ senders }) => {
            cast.setSenders(senders);
            cast.emit('ready', {});
        },
        senderConnected: ({ senderId, senders }) => {
            cast.setSenders(senders);
            joined.add(senderId);
            cast.emit('senderconnected', { senderId });
        },
        sendersLeft: ({ reason, senders }) => {
            cast.setSenders(senders);
            for (const senderId of [...joined]) {
                if (!senders.includes(senderId)) {
                    joined.delete(senderId);
                    cast.emit('senderdisconnected', { reason, senderId });
                }
            }
        },
        shutdown: () => {
            cast.emit('shutdown', {});
        }
    };
    link.onopen = () => {
        for (const text of outbox.splice(0)) {
            link.send(text);
        }
    };
    link.onmessage = (event) => {
        const command = JSON.parse(event.data);
        handlers[command.type](command);
    };
    cast.setSenders([]);
    cast.observe(tell);
})();
`;
