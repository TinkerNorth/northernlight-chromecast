import { describe, expect, test } from 'vitest';
import {
    DISH_NAMESPACE,
    isCaptureStrategy,
    isStreamOverlayMode,
    isWebCodecsAudioRenderMode,
    isWebCodecsRenderMode,
    isWebCodecsRenderRequest,
    parseCommand,
    type KeyframeReason,
    type StopReason,
    type StreamKeyframeOutgoing
} from '../protocol';

describe('DISH_NAMESPACE', () => {
    test('is a Cast custom namespace', () => {
        expect(DISH_NAMESPACE).toBe('urn:x-cast:com.tinkernorth.dish');
    });
});

describe('isWebCodecsRenderMode and isWebCodecsRenderRequest', () => {
    test('recognizes 2d, webgl2, webgpu, mstg and auto appropriately', () => {
        expect(isWebCodecsRenderMode('2d')).toBe(true);
        expect(isWebCodecsRenderMode('webgl2')).toBe(true);
        expect(isWebCodecsRenderMode('webgpu')).toBe(true);
        expect(isWebCodecsRenderMode('mstg')).toBe(true);
        expect(isWebCodecsRenderMode('auto')).toBe(false);
        expect(isWebCodecsRenderMode('video')).toBe(false);
        expect(isWebCodecsRenderMode(123)).toBe(false);

        expect(isWebCodecsRenderRequest('auto')).toBe(true);
        expect(isWebCodecsRenderRequest('webgl2')).toBe(true);
        expect(isWebCodecsRenderRequest('video')).toBe(false);
    });
});

describe('isStreamOverlayMode and isCaptureStrategy', () => {
    test('recognizes off, intro and pinned and rejects others', () => {
        expect(isStreamOverlayMode('off')).toBe(true);
        expect(isStreamOverlayMode('intro')).toBe(true);
        expect(isStreamOverlayMode('pinned')).toBe(true);
        expect(isStreamOverlayMode('hud')).toBe(false);
        expect(isStreamOverlayMode(null)).toBe(false);
    });

    test('recognizes virtual and mirror capture strategies and rejects others', () => {
        expect(isCaptureStrategy('virtual')).toBe(true);
        expect(isCaptureStrategy('mirror')).toBe(true);
        expect(isCaptureStrategy('display')).toBe(false);
        expect(isCaptureStrategy(null)).toBe(false);
    });
});

describe('isWebCodecsAudioRenderMode', () => {
    test('recognizes auto, mstg and webaudio and rejects others', () => {
        expect(isWebCodecsAudioRenderMode('auto')).toBe(true);
        expect(isWebCodecsAudioRenderMode('mstg')).toBe(true);
        expect(isWebCodecsAudioRenderMode('webaudio')).toBe(true);
        expect(isWebCodecsAudioRenderMode('audio')).toBe(false);
        expect(isWebCodecsAudioRenderMode(null)).toBe(false);
    });
});

describe('KeyframeReason', () => {
    test('supports decoder-backlog alongside all other STREAM_KEYFRAME reasons', () => {
        const reasons: readonly KeyframeReason[] = [
            'decoder-backlog',
            'decoder-error',
            'incomplete-frame',
            'missing-keyframe',
            'reassembly-timeout'
        ];
        const messages: readonly StreamKeyframeOutgoing[] = reasons.map(
            (reason, idx) =>
                Object.freeze({
                    frameId: idx,
                    reason,
                    sessionId: 's-1',
                    type: 'STREAM_KEYFRAME'
                })
        );

        expect(messages.map((msg) => msg.reason)).toEqual([
            'decoder-backlog',
            'decoder-error',
            'incomplete-frame',
            'missing-keyframe',
            'reassembly-timeout'
        ]);
    });
});

describe('parseCommand', () => {
    test('STOP takes known reasons and reads any other as none', () => {
        const stop = (reason: StopReason | null): unknown => ({
            command: { reason, requestId: 'r', type: 'STOP' },
            ok: true
        });

        for (const reason of [
            'appExited',
            'closed',
            'failed',
            'stopped'
        ] as const) {
            expect(
                parseCommand({ reason, requestId: 'r', type: 'STOP' })
            ).toEqual(stop(reason));
        }

        for (const reason of [undefined, null, '', 'FAILED', 'tired', 7, {}]) {
            expect(
                parseCommand({ reason, requestId: 'r', type: 'STOP' })
            ).toEqual(stop(null));
        }
    });

    test.each(['PING', 'PROBE', 'STREAM_STATS', 'STREAM_STOP'] as const)(
        'accepts %s without a requestId and freezes the output',
        (type) => {
            const result = parseCommand({ type });

            expect(result).toEqual({
                command: { requestId: null, type },
                ok: true
            });
            expect(Object.isFrozen(result)).toBe(true);

            if (result.ok) {
                expect(Object.isFrozen(result.command)).toBe(true);
            }
        }
    );

    test('accepts null and explicit undefined requestId as absent', () => {
        expect(parseCommand({ requestId: null, type: 'PING' })).toEqual({
            command: { requestId: null, type: 'PING' },
            ok: true
        });
        expect(parseCommand({ requestId: undefined, type: 'STOP' })).toEqual({
            command: { reason: null, requestId: null, type: 'STOP' },
            ok: true
        });
    });

    test.each(['a', 'probe-1:a.b_c', 'x'.repeat(64)])(
        'accepts valid requestId %s',
        (requestId) => {
            expect(parseCommand({ requestId, type: 'PROBE' })).toEqual({
                command: { requestId, type: 'PROBE' },
                ok: true
            });
        }
    );

    test('strips extra fields without mutating the input object', () => {
        const input = {
            extra: 'ignored',
            requestId: 'r1',
            type: 'PING'
        };
        const result = parseCommand(input);

        expect(result).toEqual({
            command: { requestId: 'r1', type: 'PING' },
            ok: true
        });
        expect(input).toEqual({
            extra: 'ignored',
            requestId: 'r1',
            type: 'PING'
        });
    });

    test.each(['text', 42, true, null, undefined, ['PING']])(
        'refuses non-record payload %s and freezes the refusal',
        (data) => {
            const result = parseCommand(data);

            expect(result).toEqual({
                error: 'message must be a JSON object',
                ok: false,
                requestId: null
            });
            expect(Object.isFrozen(result)).toBe(true);
        }
    );

    test.each([7, true, {}, '', 'has space', 'bad/id', 'x'.repeat(65)])(
        'refuses malformed requestId %s',
        (requestId) => {
            const result = parseCommand({ requestId, type: 'PING' });

            expect(result).toEqual({
                error: 'requestId must be 1-64 letters, digits or _.:-',
                ok: false,
                requestId: null
            });
            expect(Object.isFrozen(result)).toBe(true);
        }
    );

    test('checks requestId before command type on combined errors', () => {
        expect(parseCommand({ requestId: '', type: 'PLAY' })).toEqual({
            error: 'requestId must be 1-64 letters, digits or _.:-',
            ok: false,
            requestId: null
        });
    });

    test.each(['PLAY', 'ping', 'probe', 'stop', '', 123, undefined])(
        'refuses unknown type %s and preserves a valid requestId',
        (type) => {
            const result = parseCommand({ requestId: 'r1', type });

            expect(result).toEqual({
                error: 'unknown message type',
                ok: false,
                requestId: 'r1'
            });
            expect(Object.isFrozen(result)).toBe(true);
        }
    );

    test('ignores prototype-inherited type and requestId properties', () => {
        const inheritedType: unknown = Object.create({ type: 'PING' });

        expect(parseCommand(inheritedType)).toEqual({
            error: 'unknown message type',
            ok: false,
            requestId: null
        });

        const inheritedRequestId: unknown = Object.create(
            { requestId: 'invalid space' },
            { type: { enumerable: true, value: 'PING' } }
        );

        expect(parseCommand(inheritedRequestId)).toEqual({
            command: { requestId: null, type: 'PING' },
            ok: true
        });
    });

    test('parses STREAM_START defaults and explicit options for webrtc-media and webcodecs-dc', () => {
        const mediaDefault = parseCommand({
            mode: 'webrtc-media',
            requestId: 's1',
            type: 'STREAM_START'
        });

        expect(mediaDefault).toEqual({
            command: {
                audio: false,
                audioRender: 'auto',
                captureStrategy: null,
                dcAudio: false,
                frameKeepalive: false,
                hintMs: null,
                mode: 'webrtc-media',
                overlay: 'off',
                present: 'immediate',
                render: 'video',
                requestId: 's1',
                type: 'STREAM_START',
                unorderedVideo: false,
                videoSyncDelayMs: 0
            },
            ok: true
        });
        expect(Object.isFrozen(mediaDefault)).toBe(true);

        if (mediaDefault.ok) {
            expect(Object.isFrozen(mediaDefault.command)).toBe(true);
        }

        expect(
            parseCommand({
                audio: true,
                audioRender: 'webaudio',
                captureStrategy: 'virtual',
                dcAudio: true,
                frameKeepalive: true,
                hintMs: 0,
                mode: 'webrtc-media',
                overlay: 'intro',
                present: 'raf',
                render: 'auto',
                type: 'STREAM_START',
                unorderedVideo: true,
                videoSyncDelayMs: 80
            })
        ).toEqual({
            command: {
                audio: true,
                audioRender: 'webaudio',
                captureStrategy: 'virtual',
                dcAudio: true,
                frameKeepalive: true,
                hintMs: 0,
                mode: 'webrtc-media',
                overlay: 'intro',
                present: 'raf',
                render: 'video',
                requestId: null,
                type: 'STREAM_START',
                unorderedVideo: true,
                videoSyncDelayMs: 80
            },
            ok: true
        });

        expect(
            parseCommand({
                captureStrategy: 'mirror',
                mode: 'webrtc-media',
                render: 'video',
                type: 'STREAM_START'
            })
        ).toEqual({
            command: {
                audio: false,
                audioRender: 'auto',
                captureStrategy: 'mirror',
                dcAudio: false,
                frameKeepalive: false,
                hintMs: null,
                mode: 'webrtc-media',
                overlay: 'off',
                present: 'immediate',
                render: 'video',
                requestId: null,
                type: 'STREAM_START',
                unorderedVideo: false,
                videoSyncDelayMs: 0
            },
            ok: true
        });

        expect(
            parseCommand({
                audio: null,
                audioRender: null,
                captureStrategy: null,
                dcAudio: null,
                frameKeepalive: null,
                hintMs: null,
                mode: 'webcodecs-dc',
                overlay: null,
                present: null,
                render: null,
                type: 'STREAM_START',
                unorderedVideo: null,
                videoSyncDelayMs: null
            })
        ).toEqual({
            command: {
                audio: false,
                audioRender: 'auto',
                captureStrategy: null,
                dcAudio: false,
                frameKeepalive: false,
                hintMs: null,
                mode: 'webcodecs-dc',
                overlay: 'off',
                present: 'immediate',
                render: 'auto',
                requestId: null,
                type: 'STREAM_START',
                unorderedVideo: false,
                videoSyncDelayMs: 0
            },
            ok: true
        });

        for (const render of [
            'auto',
            '2d',
            'webgl2',
            'webgpu',
            'mstg'
        ] as const) {
            expect(
                parseCommand({
                    audioRender: 'mstg',
                    mode: 'webcodecs-dc',
                    overlay: 'pinned',
                    render,
                    type: 'STREAM_START',
                    unorderedVideo: true
                })
            ).toEqual({
                command: {
                    audio: false,
                    audioRender: 'mstg',
                    captureStrategy: null,
                    dcAudio: false,
                    frameKeepalive: false,
                    hintMs: null,
                    mode: 'webcodecs-dc',
                    overlay: 'pinned',
                    present: 'immediate',
                    render,
                    requestId: null,
                    type: 'STREAM_START',
                    unorderedVideo: true,
                    videoSyncDelayMs: 0
                },
                ok: true
            });
        }
    });

    test('refuses malformed STREAM_START fields', () => {
        expect(
            parseCommand({ mode: 'hls', requestId: 'r1', type: 'STREAM_START' })
        ).toEqual({
            error: 'mode must be webrtc-media or webcodecs-dc',
            ok: false,
            requestId: 'r1'
        });
        expect(
            parseCommand({
                mode: 'webrtc-media',
                render: '2d',
                type: 'STREAM_START'
            })
        ).toEqual({
            error: 'render must be auto or video for webrtc-media',
            ok: false,
            requestId: null
        });
        expect(
            parseCommand({
                mode: 'webcodecs-dc',
                render: 'video',
                type: 'STREAM_START'
            })
        ).toEqual({
            error: 'render must be auto, 2d, webgl2, webgpu or mstg for webcodecs-dc',
            ok: false,
            requestId: null
        });
        expect(
            parseCommand({
                mode: 'webcodecs-dc',
                present: 'vsync',
                type: 'STREAM_START'
            })
        ).toEqual({
            error: 'present must be immediate or raf',
            ok: false,
            requestId: null
        });
        expect(
            parseCommand({
                audio: 'yes',
                mode: 'webrtc-media',
                type: 'STREAM_START'
            })
        ).toEqual({
            error: 'audio must be a boolean',
            ok: false,
            requestId: null
        });
        expect(
            parseCommand({
                audioRender: 'worklet',
                mode: 'webcodecs-dc',
                requestId: 'ar1',
                type: 'STREAM_START'
            })
        ).toEqual({
            error: 'audioRender must be auto, mstg or webaudio',
            ok: false,
            requestId: 'ar1'
        });
        expect(
            parseCommand({
                mode: 'webcodecs-dc',
                overlay: 'always',
                requestId: 'ov1',
                type: 'STREAM_START'
            })
        ).toEqual({
            error: 'overlay must be off, intro or pinned',
            ok: false,
            requestId: 'ov1'
        });
        expect(
            parseCommand({
                mode: 'webcodecs-dc',
                requestId: 'uv1',
                type: 'STREAM_START',
                unorderedVideo: 'yes'
            })
        ).toEqual({
            error: 'unorderedVideo must be a boolean',
            ok: false,
            requestId: 'uv1'
        });
        expect(
            parseCommand({
                hintMs: -1,
                mode: 'webrtc-media',
                type: 'STREAM_START'
            })
        ).toEqual({
            error: 'hintMs must be a finite number between 0 and 4000',
            ok: false,
            requestId: null
        });
        expect(
            parseCommand({
                dcAudio: 'yes',
                mode: 'webrtc-media',
                requestId: 'dc1',
                type: 'STREAM_START'
            })
        ).toEqual({
            error: 'dcAudio must be a boolean',
            ok: false,
            requestId: 'dc1'
        });
        expect(
            parseCommand({
                frameKeepalive: 1,
                mode: 'webrtc-media',
                requestId: 'fk1',
                type: 'STREAM_START'
            })
        ).toEqual({
            error: 'frameKeepalive must be a boolean',
            ok: false,
            requestId: 'fk1'
        });
        expect(
            parseCommand({
                hintMs: 4001,
                mode: 'webrtc-media',
                type: 'STREAM_START'
            })
        ).toEqual({
            error: 'hintMs must be a finite number between 0 and 4000',
            ok: false,
            requestId: null
        });
        expect(
            parseCommand({
                mode: 'webrtc-media',
                type: 'STREAM_START',
                videoSyncDelayMs: 501
            })
        ).toEqual({
            error: 'videoSyncDelayMs must be an integer between 0 and 500',
            ok: false,
            requestId: null
        });
        expect(
            parseCommand({
                mode: 'webcodecs-dc',
                type: 'STREAM_START',
                videoSyncDelayMs: 12.5
            })
        ).toEqual({
            error: 'videoSyncDelayMs must be an integer between 0 and 500',
            ok: false,
            requestId: null
        });
        expect(
            parseCommand({
                captureStrategy: 'invalid',
                mode: 'webcodecs-dc',
                requestId: 'cs1',
                type: 'STREAM_START'
            })
        ).toEqual({
            error: 'captureStrategy must be virtual or mirror',
            ok: false,
            requestId: 'cs1'
        });
    });

    test('parses and validates STREAM_OVERLAY via overlay or overlayMode', () => {
        for (const mode of ['off', 'intro', 'pinned'] as const) {
            expect(
                parseCommand({
                    overlay: mode,
                    requestId: 'ov-1',
                    type: 'STREAM_OVERLAY'
                })
            ).toEqual({
                command: {
                    overlay: mode,
                    requestId: 'ov-1',
                    type: 'STREAM_OVERLAY'
                },
                ok: true
            });
            expect(
                parseCommand({
                    overlayMode: mode,
                    type: 'STREAM_OVERLAY'
                })
            ).toEqual({
                command: {
                    overlay: mode,
                    requestId: null,
                    type: 'STREAM_OVERLAY'
                },
                ok: true
            });
        }

        for (const bad of [undefined, null, '', 'hud', 1, true]) {
            expect(
                parseCommand({
                    overlay: bad,
                    requestId: 'bad-ov',
                    type: 'STREAM_OVERLAY'
                })
            ).toEqual({
                error: 'overlay must be off, intro or pinned',
                ok: false,
                requestId: 'bad-ov'
            });
            expect(
                parseCommand({
                    overlayMode: bad,
                    requestId: 'bad-om',
                    type: 'STREAM_OVERLAY'
                })
            ).toEqual({
                error: 'overlay must be off, intro or pinned',
                ok: false,
                requestId: 'bad-om'
            });
        }
    });

    test('parses and validates STREAM_SYNC_DELAY', () => {
        expect(
            parseCommand({
                requestId: 'sync-1',
                type: 'STREAM_SYNC_DELAY',
                videoSyncDelayMs: 0
            })
        ).toEqual({
            command: {
                requestId: 'sync-1',
                type: 'STREAM_SYNC_DELAY',
                videoSyncDelayMs: 0
            },
            ok: true
        });
        expect(
            parseCommand({
                type: 'STREAM_SYNC_DELAY',
                videoSyncDelayMs: 500
            })
        ).toEqual({
            command: {
                requestId: null,
                type: 'STREAM_SYNC_DELAY',
                videoSyncDelayMs: 500
            },
            ok: true
        });

        for (const bad of [undefined, null, -1, 501, 25.5, '50', Number.NaN]) {
            expect(
                parseCommand({
                    requestId: 'bad-sync',
                    type: 'STREAM_SYNC_DELAY',
                    videoSyncDelayMs: bad
                })
            ).toEqual({
                error: 'videoSyncDelayMs must be an integer between 0 and 500',
                ok: false,
                requestId: 'bad-sync'
            });
        }
    });

    test('parses and validates STREAM_ANSWER', () => {
        const valid = parseCommand({
            requestId: 'a1',
            sdp: 'v=0\r\n',
            sessionId: 's-1',
            type: 'STREAM_ANSWER'
        });

        expect(valid).toEqual({
            command: {
                requestId: 'a1',
                sdp: 'v=0\r\n',
                sessionId: 's-1',
                type: 'STREAM_ANSWER'
            },
            ok: true
        });
        expect(
            parseCommand({
                sdp: 'v=0',
                sessionId: 'bad id',
                type: 'STREAM_ANSWER'
            })
        ).toEqual({
            error: 'sessionId must be 1-64 letters, digits or _.:-',
            ok: false,
            requestId: null
        });
        expect(
            parseCommand({
                sdp: '',
                sessionId: 's-1',
                type: 'STREAM_ANSWER'
            })
        ).toEqual({
            error: 'sdp must be a non-empty string',
            ok: false,
            requestId: null
        });
    });

    test('parses and validates STREAM_ICE including end-of-candidates', () => {
        expect(
            parseCommand({
                candidate:
                    'candidate:1 1 UDP 2122252543 192.0.2.1 50000 typ host',
                requestId: 'i1',
                sdpMid: '0',
                sdpMLineIndex: 0,
                sessionId: 's-1',
                type: 'STREAM_ICE'
            })
        ).toEqual({
            command: {
                candidate:
                    'candidate:1 1 UDP 2122252543 192.0.2.1 50000 typ host',
                requestId: 'i1',
                sdpMid: '0',
                sdpMLineIndex: 0,
                sessionId: 's-1',
                type: 'STREAM_ICE'
            },
            ok: true
        });
        expect(
            parseCommand({
                candidate: null,
                sessionId: 's-1',
                type: 'STREAM_ICE'
            })
        ).toEqual({
            command: {
                candidate: null,
                requestId: null,
                sdpMid: null,
                sdpMLineIndex: null,
                sessionId: 's-1',
                type: 'STREAM_ICE'
            },
            ok: true
        });
        expect(
            parseCommand({
                candidate: '',
                sdpMid: null,
                sdpMLineIndex: null,
                sessionId: 's-1',
                type: 'STREAM_ICE'
            })
        ).toEqual({
            command: {
                candidate: null,
                requestId: null,
                sdpMid: null,
                sdpMLineIndex: null,
                sessionId: 's-1',
                type: 'STREAM_ICE'
            },
            ok: true
        });
        expect(
            parseCommand({
                candidate: null,
                sessionId: '',
                type: 'STREAM_ICE'
            })
        ).toEqual({
            error: 'sessionId must be 1-64 letters, digits or _.:-',
            ok: false,
            requestId: null
        });
        expect(
            parseCommand({
                candidate: 42,
                sessionId: 's-1',
                type: 'STREAM_ICE'
            })
        ).toEqual({
            error: 'candidate must be a string or null',
            ok: false,
            requestId: null
        });
        expect(
            parseCommand({
                candidate: null,
                sdpMid: 7,
                sessionId: 's-1',
                type: 'STREAM_ICE'
            })
        ).toEqual({
            error: 'sdpMid must be a string or null',
            ok: false,
            requestId: null
        });
        expect(
            parseCommand({
                candidate: null,
                sdpMLineIndex: -1,
                sessionId: 's-1',
                type: 'STREAM_ICE'
            })
        ).toEqual({
            error: 'sdpMLineIndex must be an integer between 0 and 65535',
            ok: false,
            requestId: null
        });
    });
});
