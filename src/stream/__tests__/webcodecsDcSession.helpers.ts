import type { StreamStartRequest } from '../types';

/**
 * Flush queued microtasks and one macrotask tick.
 * @returns Promise resolving on next tick.
 */
export async function flush(): Promise<void> {
    await new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
}

/**
 * Build a webcodecs-dc STREAM_START request with inert callbacks.
 * @param overrides - Fields to replace.
 * @returns Normalized stream start request.
 */
export function dcRequest(
    overrides: Partial<StreamStartRequest> = {}
): StreamStartRequest {
    return {
        audio: false,
        audioRender: 'auto',
        dcAudio: false,
        frameKeepalive: false,
        hintMs: null,
        mode: 'webcodecs-dc',
        onHealth: () => undefined,
        onIceCandidate: () => undefined,
        onKeyframeRequest: () => undefined,
        onRendering: () => undefined,
        present: 'immediate',
        render: '2d',
        sessionId: 's-dc',
        unorderedVideo: false,
        videoSyncDelayMs: 0,
        ...overrides
    };
}

/**
 * VideoDecoder stand-in whose constructor always throws.
 * @throws {Error} Always, standing in for a failed VideoDecoder construction.
 */
export function ThrowingVideoDecoder(): never {
    throw new Error('VideoDecoder construction failed');
}

ThrowingVideoDecoder.isConfigSupported = async (): Promise<{
    readonly supported: boolean;
}> => Promise.resolve({ supported: true });

/**
 * RTCPeerConnection stand-in whose constructor always throws.
 * @throws {Error} Always, standing in for a failed RTCPeerConnection construction.
 */
export function ThrowingPeerConnection(): never {
    throw new Error('RTCPeerConnection construction failed');
}
