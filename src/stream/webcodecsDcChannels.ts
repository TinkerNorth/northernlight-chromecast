import {
    decodeClockPacket,
    DHPP_KIND_PING,
    DHPP_KIND_PONG,
    encodeClockPacket
} from '../domain/dhpp';
import { decodeDhwaPacket } from '../domain/dhwa';
import { decodeDhwcChunk, type DhwcFrame } from '../domain/dhwc';
import { serialDistance } from '../domain/serialNumber';
import { toBinaryBytes } from './guards';
import { takeRemoteChannels } from './peerControl';
import { FRAME_CHECK_INTERVAL_MS } from './sessionHealth';
import { breakChain, sendOwedKeyframeRequest } from './webcodecsDcChain';
import { onCompleteFrame } from './webcodecsDcConfig';
import { FRAME_WANTED_MS, type DcContext } from './webcodecsDcContext';
import type { StreamDataChannelLike, StreamPeerConnectionLike } from './types';

const CLOCK_BURST_COUNT = 16;
const CLOCK_BURST_INTERVAL_MS = 25;
const CLOCK_REFRESH_INTERVAL_MS = 1000;

/**
 * Break the chain for what the reassembler gave up, then hand on the frames
 * that only waited for it.
 * @param ctx - Session context.
 * @param complete - The frame the last chunk completed, if any.
 * @param nowMs - Current client time.
 */
function settleReassembly(
    ctx: DcContext,
    complete: DhwcFrame | null,
    nowMs: number
): void {
    const dropped = ctx.reassembler.drainDrops();

    if (dropped.length > 0) {
        // They are in the order in which they began to come, not in their own.
        const latest = dropped.reduce((newest, drop) =>
            serialDistance(newest.frameId, drop.frameId) > 0 ? drop : newest
        );

        breakChain(ctx, latest.reason, latest.frameId, nowMs);
    }

    for (
        let frame = complete ?? ctx.reassembler.takeNext();
        frame !== null;
        frame = ctx.reassembler.takeNext()
    ) {
        onCompleteFrame(ctx, frame, nowMs);
    }
}

/**
 * Give up on frames that are too old, and send a request for a keyframe that
 * the limit held back.
 * @param ctx - Session context.
 */
export function sweepVideo(ctx: DcContext): void {
    const nowMs = ctx.scope.performance.now();

    if (ctx.reassembler.pruneExpired(nowMs) > 0) {
        settleReassembly(ctx, null, nowMs);
    }

    sendOwedKeyframeRequest(ctx, nowMs);
}

/**
 * Send one DHPP ping on an open clock channel. A throwing send (channel
 * closing underneath us) is counted and the next interval tick retries.
 * @param ctx - Session context.
 * @param channel - Clock DataChannel.
 */
function sendClockPing(ctx: DcContext, channel: StreamDataChannelLike): void {
    if (ctx.state.stopped || channel.readyState !== 'open') {
        return;
    }

    ctx.state.pingSeq += 1;

    try {
        channel.send(
            encodeClockPacket({
                clientT0Ms: ctx.scope.performance.now(),
                hostNowMs: 0,
                kind: DHPP_KIND_PING,
                seq: ctx.state.pingSeq
            })
        );
    } catch {
        ctx.state.clockPingFailures += 1;
    }
}

/**
 * Feed the liveness check: the frames drawn so far and the pings the sender
 * has answered, of which only an open clock channel can tell. A pong excuses a
 * missing picture only while none is due. One is due when the sender promised
 * frames, when a keyframe is owed, and when frames came since the last check:
 * a decoder or a renderer that makes no picture of them is a stall. It reads
 * what already exists, away from the frame path.
 * @param ctx - Session context.
 */
function observeLink(ctx: DcContext): void {
    const { state } = ctx;
    const isFrameDue =
        ctx.request.frameKeepalive ||
        state.owedReason !== null ||
        state.lastFrameId !== state.observedFrameId;
    let hearsPongs = false;

    for (const channel of ctx.channels) {
        if (channel.label === 'clock' && channel.readyState === 'open') {
            hearsPongs = true;
            break;
        }
    }

    state.observedFrameId = state.lastFrameId;

    // The first picture has a bound of its own.
    if (state.rendered || !isFrameDue) {
        ctx.health.observeLiveness(
            ctx.renderer.drawnCount(),
            hearsPongs ? ctx.clockSync.totalSamples() : Number.NaN,
            ctx.scope.performance.now(),
            isFrameDue
        );
    }
}

/**
 * Check twice a second that the link is alive, whether or not pings are
 * answered: a chain that nobody mends shows without them.
 * @param ctx - Session context.
 */
export function startLinkCheck(ctx: DcContext): void {
    ctx.intervals.push(
        ctx.scope.setInterval(() => {
            observeLink(ctx);
        }, FRAME_CHECK_INTERVAL_MS)
    );
}

/**
 * Start the initial fast ping burst plus the steady refresh ping interval.
 * @param ctx - Session context.
 * @param channel - Open clock DataChannel.
 */
function startClockPings(ctx: DcContext, channel: StreamDataChannelLike): void {
    if (ctx.state.stopped) {
        return;
    }

    let burstSent = 0;
    const burstId = ctx.scope.setInterval(() => {
        sendClockPing(ctx, channel);
        burstSent += 1;

        if (burstSent >= CLOCK_BURST_COUNT) {
            ctx.scope.clearInterval(burstId);
        }
    }, CLOCK_BURST_INTERVAL_MS);

    ctx.intervals.push(burstId);
    ctx.intervals.push(
        ctx.scope.setInterval(() => {
            sendClockPing(ctx, channel);
        }, CLOCK_REFRESH_INTERVAL_MS)
    );
}

/**
 * Register a channel for shutdown and switch it to ArrayBuffer delivery.
 * @param ctx - Session context.
 * @param channel - DataChannel to track.
 */
function trackChannel(ctx: DcContext, channel: StreamDataChannelLike): void {
    ctx.channels.add(channel);
    channel.binaryType = 'arraybuffer';
}

/**
 * Handle one DHWC video message: decode, reassemble and dispatch.
 * @param ctx - Session context.
 * @param data - Raw DataChannel payload.
 * @param isReliable - Whether its channel delivers everything in order.
 */
function handleVideoMessage(
    ctx: DcContext,
    data: unknown,
    isReliable: boolean
): void {
    if (ctx.state.stopped) {
        return;
    }

    const arrivalMs = ctx.scope.performance.now();
    const bytes = toBinaryBytes(data);
    const chunk = bytes === null ? null : decodeDhwcChunk(bytes);

    if (chunk === null) {
        return;
    }

    const complete = ctx.reassembler.push(chunk, arrivalMs, isReliable);

    settleReassembly(ctx, complete, arrivalMs);
}

/**
 * Handle one DHPP clock message, recording pong samples.
 * @param ctx - Session context.
 * @param data - Raw DataChannel payload.
 */
function handleClockMessage(ctx: DcContext, data: unknown): void {
    if (ctx.state.stopped) {
        return;
    }

    const clientT1Ms = ctx.scope.performance.now();
    const bytes = toBinaryBytes(data);
    const packet = bytes === null ? null : decodeClockPacket(bytes);

    if (packet?.kind === DHPP_KIND_PONG) {
        ctx.clockSync.recordSample(
            packet.clientT0Ms,
            packet.hostNowMs,
            clientT1Ms
        );
    }
}

/**
 * Handle one DHWA audio message, forwarding it to the audio pipeline.
 * @param ctx - Session context.
 * @param data - Raw DataChannel payload.
 */
function handleAudioMessage(ctx: DcContext, data: unknown): void {
    const pipeline = ctx.audio.pipeline;

    if (ctx.state.stopped || pipeline === null) {
        return;
    }

    const arrivalMs = ctx.scope.performance.now();
    const bytes = toBinaryBytes(data);
    const packet = bytes === null ? null : decodeDhwaPacket(bytes);

    if (packet !== null) {
        pipeline.pushPacket(packet, arrivalMs);
    }
}

/**
 * Attach a DHWC video DataChannel ('video' or 'video-u').
 * @param ctx - Session context.
 * @param channel - Video DataChannel.
 */
function attachVideoChannel(
    ctx: DcContext,
    channel: StreamDataChannelLike
): void {
    const isReliable =
        channel.ordered !== false &&
        (channel.maxRetransmits ?? null) === null &&
        (channel.maxPacketLifeTime ?? null) === null;

    trackChannel(ctx, channel);
    channel.onmessage = (event): void => {
        handleVideoMessage(ctx, event.data, isReliable);
    };
}

/**
 * Attach the DHPP clock DataChannel and start pinging once it is open.
 * @param ctx - Session context.
 * @param channel - Clock DataChannel.
 */
function attachClockChannel(
    ctx: DcContext,
    channel: StreamDataChannelLike
): void {
    trackChannel(ctx, channel);
    channel.onmessage = (event): void => {
        handleClockMessage(ctx, event.data);
    };

    if (channel.readyState === 'open') {
        startClockPings(ctx, channel);
    } else {
        channel.onopen = (): void => {
            startClockPings(ctx, channel);
        };
    }
}

/**
 * Attach the DHWA audio DataChannel.
 * @param ctx - Session context.
 * @param channel - Audio DataChannel.
 */
function attachAudioChannel(
    ctx: DcContext,
    channel: StreamDataChannelLike
): void {
    trackChannel(ctx, channel);
    channel.onmessage = (event): void => {
        handleAudioMessage(ctx, event.data);
    };
}

/**
 * Create the local 'video', optional 'video-u', 'clock' and optional 'audio'
 * DataChannels and take one remote channel of each kind.
 * @param ctx - Session context.
 * @param pc - Session RTCPeerConnection.
 */
export function openDcChannels(
    ctx: DcContext,
    pc: StreamPeerConnectionLike
): void {
    const attachVideo = (channel: StreamDataChannelLike): void => {
        attachVideoChannel(ctx, channel);
    };
    const attachClock = (channel: StreamDataChannelLike): void => {
        attachClockChannel(ctx, channel);
    };
    const attachAudio = (channel: StreamDataChannelLike): void => {
        attachAudioChannel(ctx, channel);
    };
    const remote = new Map([
        ['video', attachVideo],
        ['video-u', attachVideo],
        ['clock', attachClock]
    ]);
    const unordered = { maxRetransmits: 0, ordered: false };

    attachVideo(pc.createDataChannel('video', { ordered: true }));

    // In order: a delta is decoded after the one before it in any case.
    if (ctx.request.unorderedVideo) {
        attachVideo(
            pc.createDataChannel('video-u', {
                maxPacketLifeTime: FRAME_WANTED_MS,
                ordered: true
            })
        );
    }

    attachClock(pc.createDataChannel('clock', unordered));

    if (ctx.request.audio) {
        attachAudio(pc.createDataChannel('audio', unordered));
        remote.set('audio', attachAudio);
    }

    takeRemoteChannels(pc, ctx.state, remote);
}
