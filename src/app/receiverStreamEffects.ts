import type {
    OutgoingMessage,
    StreamIceOutgoing,
    StreamKeyframeOutgoing
} from '../domain/protocol';
import type { ReceiverStreamEffect } from '../domain/receiverState';
import { describeError, isNotSupportedError } from '../domain/report';
import type { StreamStartRequest } from '../stream/types';
import {
    attempt,
    isCurrentGeneration,
    send,
    type ReceiverRuntime
} from './receiverRuntime';

type EffectOf<T extends ReceiverStreamEffect['type']> = Extract<
    ReceiverStreamEffect,
    { readonly type: T }
>;

/**
 * Relay a session's ICE candidate or keyframe request to the stream owner.
 * A keyframe request can be raised from inside the frame path, so this reads
 * the published snapshot and sends: it never dispatches an event.
 * @param rt - Receiver runtime.
 * @param generation - Stream generation of the session.
 * @param message - ICE or keyframe message.
 */
function relayToOwner(
    rt: ReceiverRuntime,
    generation: number,
    message: StreamIceOutgoing | StreamKeyframeOutgoing
): void {
    const { session } = rt.state;

    if (session?.generation === generation) {
        send(rt, session.ownerId, message);
    }
}

/**
 * Build the engine start request for a StartStream effect.
 * @param rt - Receiver runtime.
 * @param effect - StartStream effect.
 * @returns Engine start request.
 */
function buildStartRequest(
    rt: ReceiverRuntime,
    effect: EffectOf<'StartStream'>
): StreamStartRequest {
    const { command, generation } = effect;

    return {
        audio: command.audio,
        audioRender: command.audioRender,
        dcAudio: command.dcAudio,
        frameKeepalive: command.frameKeepalive,
        hintMs: command.hintMs,
        mode: command.mode,
        onHealth: (health): void => {
            rt.dispatch({ generation, health, type: 'StreamHealthChanged' });
        },
        onIceCandidate: (ice): void => {
            relayToOwner(rt, generation, ice);
        },
        onKeyframeRequest: (keyframe): void => {
            relayToOwner(rt, generation, keyframe);
        },
        onRendering: (): void => {
            rt.dispatch({ generation, type: 'StreamRendering' });
        },
        present: command.present,
        render: command.render,
        sessionId: effect.sessionId,
        unorderedVideo: command.unorderedVideo,
        videoSyncDelayMs: command.videoSyncDelayMs
    };
}

/**
 * Start the engine and answer the STREAM_START with its offer; a failed start
 * becomes a StreamStartFailed event for the machine to decide on.
 * @param rt - Receiver runtime.
 * @param effect - StartStream effect.
 * @returns A promise that settles once the start is answered or reported.
 */
async function startStream(
    rt: ReceiverRuntime,
    effect: EffectOf<'StartStream'>
): Promise<void> {
    const { command, generation, senderId } = effect;

    try {
        const offer = await rt.streamEngine.start(
            buildStartRequest(rt, effect)
        );

        if (isCurrentGeneration(rt, generation)) {
            send(rt, senderId, {
                requestId: command.requestId,
                sdp: offer.sdp,
                sessionId: offer.sessionId,
                type: 'STREAM_OFFER'
            });
        }
    } catch (error) {
        rt.dispatch({
            generation,
            message: describeError(error),
            requestId: command.requestId,
            type: 'StreamStartFailed',
            unsupported: isNotSupportedError(error)
        });
    }
}

/**
 * Build an engine-error ERROR message from a thrown error.
 * @param error - Thrown error value.
 * @param requestId - Correlation id of the command.
 * @returns ERROR message.
 */
function engineError(
    error: unknown,
    requestId: string | null
): OutgoingMessage {
    return {
        code: 'engine-error',
        message: describeError(error),
        requestId,
        type: 'ERROR'
    };
}

/**
 * Run an engine call for the active session and answer it: with the given
 * acknowledgement, or with an ERROR when the engine refused. Nothing is sent
 * once the session's generation has been retired.
 * @param rt - Receiver runtime.
 * @param effect - Session-scoped effect.
 * @param effect.generation - Stream generation of the session.
 * @param effect.requestId - Correlation id of the command.
 * @param effect.senderId - Requesting sender id.
 * @param call - Engine call.
 * @param ack - Acknowledgement to send, or null for none.
 * @returns A promise that settles once the command is answered.
 */
async function answerEngineCall(
    rt: ReceiverRuntime,
    effect: {
        readonly generation: number;
        readonly requestId: string | null;
        readonly senderId: string;
    },
    call: () => Promise<void>,
    ack: OutgoingMessage | null
): Promise<void> {
    let reply = ack;

    try {
        await call();
    } catch (error) {
        reply = engineError(error, effect.requestId);
    }

    if (reply !== null && isCurrentGeneration(rt, effect.generation)) {
        send(rt, effect.senderId, reply);
    }
}

/**
 * Build the STREAM_ACK for a session command.
 * @param requestId - Correlation id of the command.
 * @param sessionId - Session the command targeted.
 * @returns STREAM_ACK message.
 */
function streamAck(
    requestId: string | null,
    sessionId: string
): OutgoingMessage {
    return { requestId, sessionId, type: 'STREAM_ACK' };
}

/**
 * Answer STREAM_STATS with the engine's metrics snapshot, unless the receiver
 * stopped meanwhile.
 * @param rt - Receiver runtime.
 * @param effect - ReplyMetrics effect.
 * @returns A promise that settles once the request is answered.
 */
async function replyMetrics(
    rt: ReceiverRuntime,
    effect: EffectOf<'ReplyMetrics'>
): Promise<void> {
    const { requestId, senderId } = effect;
    let reply: OutgoingMessage;

    try {
        const snapshot = await rt.streamEngine.getMetrics();

        reply = {
            metrics: snapshot.metrics,
            mode: snapshot.mode,
            requestId,
            sessionId: snapshot.sessionId,
            state: snapshot.state,
            type: 'STREAM_METRICS'
        };
    } catch (error) {
        reply = engineError(error, requestId);
    }

    if (rt.state.lifecycle !== 'stopped') {
        send(rt, senderId, reply);
    }
}

/**
 * Retune the active session's video sync delay and answer the command.
 * @param rt - Receiver runtime.
 * @param effect - SetSyncDelay effect.
 */
function setSyncDelay(
    rt: ReceiverRuntime,
    effect: EffectOf<'SetSyncDelay'>
): void {
    const { requestId, senderId, sessionId } = effect;

    try {
        rt.streamEngine.setSyncDelay(effect.videoSyncDelayMs);
        send(rt, senderId, streamAck(requestId, sessionId));
    } catch (error) {
        send(rt, senderId, engineError(error, requestId));
    }
}

/**
 * Run one stream engine or HUD effect.
 * @param rt - Receiver runtime.
 * @param effect - Stream effect.
 */
export function executeStreamEffect(
    rt: ReceiverRuntime,
    effect: ReceiverStreamEffect
): void {
    switch (effect.type) {
        case 'AddIceCandidate':
            void answerEngineCall(
                rt,
                effect,
                async () =>
                    rt.streamEngine.addIceCandidate(effect.sessionId, {
                        candidate: effect.candidate,
                        sdpMid: effect.sdpMid,
                        sdpMLineIndex: effect.sdpMLineIndex
                    }),
                effect.requestId === null
                    ? null
                    : streamAck(effect.requestId, effect.sessionId)
            );
            break;
        case 'ApplyAnswer':
            void answerEngineCall(
                rt,
                effect,
                async () =>
                    rt.streamEngine.applyAnswer(effect.sessionId, effect.sdp),
                streamAck(effect.requestId, effect.sessionId)
            );
            break;
        case 'ReplyMetrics':
            void replyMetrics(rt, effect);
            break;
        case 'SetSyncDelay':
            setSyncDelay(rt, effect);
            break;
        case 'StartOverlay':
            rt.hud.start(
                effect.mode,
                () => isCurrentGeneration(rt, effect.generation),
                effect.captureStrategy
            );
            break;
        case 'StartStream':
            void startStream(rt, effect);
            break;
        case 'StopOverlay':
            rt.hud.stop();
            break;
        case 'StopStream':
            attempt(() => {
                rt.streamEngine.stop();
            });
            break;
    }
}
