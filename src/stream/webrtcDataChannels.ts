import { decodeDhwaPacket } from '../domain/dhwa';
import { parseMetaChannelMessage } from '../domain/webrtcStats';
import { toBinaryBytes } from './guards';
import { takeRemoteChannels } from './peerControl';
import { FRAME_CHECK_INTERVAL_MS } from './sessionHealth';
import type { StreamDataChannelLike } from './types';
import type { WebRtcSessionCore } from './webrtcSessionCore';

const META_PING_BURST_COUNT = 5;
const META_PING_BURST_STEP_MS = 20;
const META_PING_INTERVAL_MS = 500;

/**
 * Send one clock-sync ping over an open meta channel.
 * @param core - WebRTC session core.
 * @param channel - Meta DataChannel.
 */
function sendMetaPing(
    core: WebRtcSessionCore,
    channel: StreamDataChannelLike
): void {
    if (core.state.stopped || channel.readyState !== 'open') {
        return;
    }

    core.state.pingSeq += 1;

    try {
        channel.send(
            JSON.stringify({
                id: core.state.pingSeq,
                t: 'ping',
                t0: core.scope.performance.now()
            })
        );
    } catch {
        // send() throws when the channel starts closing between the
        // readyState check and the send; a lost ping only delays the RTT
        // estimate and the next interval tick retries.
    }
}

/**
 * Feed the liveness check: the frames the video element has taken so far and
 * the pings the sender has answered. It reads counters that already exist, a
 * couple of times a second, away from the frame path.
 * @param core - WebRTC session core.
 * @param uncounted - Frame count of a browser that counts none, or that has
 * a counter which stays at zero.
 */
function observeLink(core: WebRtcSessionCore, uncounted: number): void {
    const frames = core.video.getPlaybackQuality()?.totalVideoFrames ?? 0;

    core.health.observeLiveness(
        frames === 0 ? uncounted : frames,
        core.clockSync.totalSamples(),
        core.scope.performance.now(),
        core.request.frameKeepalive
    );
}

/**
 * Check twice a second, from the first picture on, that the frames the sender
 * promised keep arriving, whether or not a meta channel is open. A browser
 * that counts no frames cannot tell, so it never calls the link lost.
 * @param core - WebRTC session core.
 */
export function startFrameCheck(core: WebRtcSessionCore): void {
    core.intervals.push(
        core.scope.setInterval(() => {
            if (core.state.rendered) {
                observeLink(core, Number.NaN);
            }
        }, FRAME_CHECK_INTERVAL_MS)
    );
}

/**
 * Schedule the initial ping burst plus the steady ping interval for a
 * channel. The steady interval also runs the liveness check, unless the sender
 * promised frames: then the frame check does. Only an open meta channel can
 * tell from pings that the sender went quiet.
 * @param core - WebRTC session core.
 * @param channel - Open meta DataChannel.
 */
function startMetaPings(
    core: WebRtcSessionCore,
    channel: StreamDataChannelLike
): void {
    const { scope } = core;

    if (core.state.stopped) {
        return;
    }

    for (let index = 0; index < META_PING_BURST_COUNT; index += 1) {
        core.pingTimeouts.push(
            scope.setTimeout(() => {
                sendMetaPing(core, channel);
            }, index * META_PING_BURST_STEP_MS)
        );
    }

    core.intervals.push(
        scope.setInterval(() => {
            sendMetaPing(core, channel);

            if (!core.request.frameKeepalive && channel.readyState === 'open') {
                observeLink(core, 0);
            }
        }, META_PING_INTERVAL_MS)
    );
}

/**
 * Record a pong clock sample or a per-frame draw timestamp from the meta channel.
 * @param core - WebRTC session core.
 * @param data - Raw message payload.
 */
function handleMetaMessage(core: WebRtcSessionCore, data: unknown): void {
    if (core.state.stopped) {
        return;
    }

    const rxNow = core.scope.performance.now();
    const parsed = parseMetaChannelMessage(data);

    if (parsed === null) {
        return;
    }

    if (parsed.t === 'pong') {
        core.clockSync.recordSample(parsed.t0, parsed.senderNowMs, rxNow);
    } else {
        core.metaTable.record(parsed.drawMs, parsed.rtpTs);
    }
}

/**
 * Track a meta channel, handle its messages and start pings once it opens.
 * @param core - WebRTC session core.
 * @param channel - Local or remote meta DataChannel.
 */
function attachMetaChannel(
    core: WebRtcSessionCore,
    channel: StreamDataChannelLike
): void {
    core.channels.add(channel);
    channel.onmessage = (event): void => {
        handleMetaMessage(core, event.data);
    };

    if (channel.readyState === 'open') {
        startMetaPings(core, channel);
    } else {
        channel.onopen = (): void => {
            startMetaPings(core, channel);
        };
    }
}

/**
 * Feed one binary DHWA message into the DataChannel audio pipeline.
 * @param core - WebRTC session core.
 * @param data - Raw message payload.
 */
function handleAudioMessage(core: WebRtcSessionCore, data: unknown): void {
    const { audioPipeline } = core.state;

    if (core.state.stopped || audioPipeline === null) {
        return;
    }

    const arrivalMs = core.scope.performance.now();
    const bytes = toBinaryBytes(data);

    if (bytes === null) {
        return;
    }

    const packet = decodeDhwaPacket(bytes);

    if (packet !== null) {
        audioPipeline.pushPacket(packet, arrivalMs);
    }
}

/**
 * Track a binary audio channel and route its messages to the audio pipeline.
 * @param core - WebRTC session core.
 * @param channel - Local or remote audio DataChannel.
 */
function attachAudioChannel(
    core: WebRtcSessionCore,
    channel: StreamDataChannelLike
): void {
    core.channels.add(channel);
    channel.binaryType = 'arraybuffer';
    channel.onmessage = (event): void => {
        handleAudioMessage(core, event.data);
    };
}

/**
 * Create the unreliable local meta (and optional audio) DataChannels and take
 * one remote channel of each kind.
 * @param core - WebRTC session core.
 */
export function attachSessionChannels(core: WebRtcSessionCore): void {
    const { pc } = core;
    const attachMeta = (channel: StreamDataChannelLike): void => {
        attachMetaChannel(core, channel);
    };
    const attachAudio = (channel: StreamDataChannelLike): void => {
        attachAudioChannel(core, channel);
    };
    const remote = new Map([['meta', attachMeta]]);
    const unordered = { maxRetransmits: 0, ordered: false };

    attachMeta(pc.createDataChannel('meta', unordered));

    if (core.useDcAudio) {
        attachAudio(pc.createDataChannel('audio', unordered));
        remote.set('audio', attachAudio);
    }

    takeRemoteChannels(pc, core.state, remote);
}
