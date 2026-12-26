import type {
    CaptureStrategy,
    IncomingCommand,
    OutgoingMessage,
    StreamFailure,
    StreamHealth,
    StreamMode,
    StreamOverlayMode,
    StreamStage,
    StreamStartCommand
} from './protocol';
import type { CapabilityReport } from './report';
import { SENDER_GRACE_MS, type DisconnectKind } from './senderPresence';

export const MAX_PROBE_WAITERS = 16;

/**
 * The sender waits six seconds for the offer and six more for the connection,
 * so the receiver does not give up first. That holds for every start after an
 * ending: one that repeats a start still waiting has what is left of its time.
 */
export const STREAM_START_TIMEOUT_MS = 12_000;

/** How long a stalled stream may stay stalled before it is ended. */
export const STREAM_STALL_FAIL_AFTER_MS = 15_000;

export type ReceiverLifecycle = 'created' | 'ready' | 'starting' | 'stopped';

export type TimerName = 'leave' | 'stall' | 'start';

export interface ProbeWaiter {
    readonly requestId: string | null;
    readonly senderId: string;
}

export interface StreamSessionState {
    readonly captureStrategy: CaptureStrategy | null;
    readonly generation: number;
    readonly mode: StreamMode;
    readonly overlay: StreamOverlayMode;
    readonly ownerId: string;
    readonly sessionId: string;
    readonly stage: StreamStage;
}

/**
 * Everything the receiver knows about its own life cycle. One immutable value
 * with one writer: reduceReceiver.
 */
export interface ReceiverState {
    readonly cachedReport: CapabilityReport | null;
    readonly generation: number;
    readonly lifecycle: ReceiverLifecycle;
    readonly probe: 'idle' | 'running';
    readonly probeWaiters: readonly ProbeWaiter[];
    readonly session: StreamSessionState | null;
    /** While set, the TV says why and the leave timer runs: only a start ends that. */
    readonly streamFailure: StreamFailure | null;
}

/** Events about the receiver itself, its senders and their commands. */
export type ReceiverSystemEvent =
    | {
          readonly senders: number;
          readonly type: 'CastReady';
      }
    | {
          readonly command: IncomingCommand;
          readonly senderId: string;
          readonly type: 'CommandReceived';
      }
    | {
          readonly error: string;
          readonly requestId: string | null;
          readonly senderId: string;
          readonly type: 'CommandRejected';
      }
    | {
          readonly reason: DisconnectKind;
          readonly remainingSenders: number;
          readonly senderId: string | null;
          readonly type: 'SenderDisconnected';
      }
    | {
          readonly type:
              | 'LeaveGraceElapsed'
              | 'SenderConnected'
              | 'ShutdownRequested'
              | 'Started';
      };

/** Events raised by a probe run or a stream session. */
export type ReceiverWorkEvent =
    | {
          readonly message: string;
          readonly type: 'ProbeFailed';
      }
    | {
          readonly report: CapabilityReport;
          readonly type: 'ProbeSucceeded';
      }
    | {
          readonly generation: number;
          readonly health: StreamHealth;
          readonly type: 'StreamHealthChanged';
      }
    | {
          readonly generation: number;
          readonly type: 'StreamRendering' | 'StreamStallTimedOut';
      }
    | {
          readonly type: 'StreamStartTimedOut';
      }
    | {
          readonly generation: number;
          readonly message: string;
          readonly requestId: string | null;
          readonly type: 'StreamStartFailed';
          readonly unsupported: boolean;
      };

export type ReceiverEvent = ReceiverSystemEvent | ReceiverWorkEvent;

const WORK_EVENT_TYPES: Readonly<Record<ReceiverWorkEvent['type'], true>> =
    Object.freeze({
        ProbeFailed: true,
        ProbeSucceeded: true,
        StreamHealthChanged: true,
        StreamRendering: true,
        StreamStallTimedOut: true,
        StreamStartFailed: true,
        StreamStartTimedOut: true
    });

/**
 * Tell a probe or stream event from one about the receiver and its senders.
 * @param event - Any receiver event.
 * @returns True for a probe or stream event.
 */
export function isWorkEvent(event: ReceiverEvent): event is ReceiverWorkEvent {
    return event.type in WORK_EVENT_TYPES;
}

/** Effects on the Cast runtime, the timers, the probe and the listeners. */
export type ReceiverCoreEffect =
    | {
          readonly delayMs: number;
          readonly event: ReceiverEvent;
          readonly timer: TimerName;
          readonly type: 'ArmTimer';
      }
    | {
          readonly timer: TimerName;
          readonly type: 'ClearTimer';
      }
    | {
          readonly requestId: string | null;
          readonly senderId: string;
          readonly type: 'ReplyStatus';
      }
    | {
          readonly message: OutgoingMessage;
          readonly senderId: string;
          readonly type: 'Send';
      }
    | {
          readonly type:
              | 'CancelProbe'
              | 'ReleaseListeners'
              | 'StartProbe'
              | 'StopApplication';
      };

/** Effects on the stream engine and the HUD. */
export type ReceiverStreamEffect =
    | {
          readonly candidate: string | null;
          readonly generation: number;
          readonly requestId: string | null;
          readonly sdpMid: string | null;
          readonly sdpMLineIndex: number | null;
          readonly senderId: string;
          readonly sessionId: string;
          readonly type: 'AddIceCandidate';
      }
    | {
          readonly generation: number;
          readonly requestId: string | null;
          readonly sdp: string;
          readonly senderId: string;
          readonly sessionId: string;
          readonly type: 'ApplyAnswer';
      }
    | {
          readonly requestId: string | null;
          readonly senderId: string;
          readonly type: 'ReplyMetrics';
      }
    | {
          readonly requestId: string | null;
          readonly senderId: string;
          readonly sessionId: string;
          readonly type: 'SetSyncDelay';
          readonly videoSyncDelayMs: number;
      }
    | {
          readonly captureStrategy: CaptureStrategy | null;
          readonly generation: number;
          readonly mode: Exclude<StreamOverlayMode, 'off'>;
          readonly type: 'StartOverlay';
      }
    | {
          readonly command: StreamStartCommand;
          readonly generation: number;
          readonly senderId: string;
          readonly sessionId: string;
          readonly type: 'StartStream';
      }
    | {
          readonly type: 'StopOverlay' | 'StopStream';
      };

export type ReceiverEffect = ReceiverCoreEffect | ReceiverStreamEffect;

const STREAM_EFFECT_TYPES: Readonly<
    Record<ReceiverStreamEffect['type'], true>
> = Object.freeze({
    AddIceCandidate: true,
    ApplyAnswer: true,
    ReplyMetrics: true,
    SetSyncDelay: true,
    StartOverlay: true,
    StartStream: true,
    StopOverlay: true,
    StopStream: true
});

/**
 * Tell a stream engine or HUD effect from the rest.
 * @param effect - Any receiver effect.
 * @returns True for a stream effect.
 */
export function isStreamEffect(
    effect: ReceiverEffect
): effect is ReceiverStreamEffect {
    return effect.type in STREAM_EFFECT_TYPES;
}

export interface Reduction {
    readonly effects: readonly ReceiverEffect[];
    readonly state: ReceiverState;
}

const NO_WAITERS: readonly ProbeWaiter[] = Object.freeze([]);

export const INITIAL_RECEIVER_STATE: ReceiverState = Object.freeze({
    cachedReport: null,
    generation: 0,
    lifecycle: 'created',
    probe: 'idle',
    probeWaiters: NO_WAITERS,
    session: null,
    streamFailure: null
});

/**
 * Build a frozen reduction.
 * @param state - Next state.
 * @param effects - Effects for the coordinator to run, in order.
 * @returns Frozen Reduction.
 */
export function reduction(
    state: ReceiverState,
    effects: readonly ReceiverEffect[] = []
): Reduction {
    return Object.freeze({ effects: Object.freeze([...effects]), state });
}

/**
 * Copy a state with some fields replaced.
 * @param state - Current state.
 * @param patch - Fields to replace.
 * @returns Frozen next state.
 */
export function withState(
    state: ReceiverState,
    patch: Partial<ReceiverState>
): ReceiverState {
    return Object.freeze({ ...state, ...patch });
}

/**
 * Build the effect that arms the sender grace close.
 * @returns ArmTimer effect for the leave timer.
 */
export function armLeaveTimer(): ReceiverEffect {
    return {
        delayMs: SENDER_GRACE_MS,
        event: { type: 'LeaveGraceElapsed' },
        timer: 'leave',
        type: 'ArmTimer'
    };
}

/**
 * Build the effect that clears one named timer.
 * @param timer - Timer to clear.
 * @returns ClearTimer effect.
 */
export function clearTimer(timer: TimerName): ReceiverEffect {
    return { timer, type: 'ClearTimer' };
}
