# Architecture

This document describes the module boundaries, data flows, runtime invariants and verification layers of `dish-chromecast` (`0.x`).

## High-Level Design

The two pages share one strict one-way dependency graph enforced by ESLint: **no circular imports**, **no reads of browser/Cast/Node globals outside composition roots**, **no singletons**, **no HTML sinks**, **no type assertions** and **no runtime npm dependencies**.

```mermaid
flowchart TD
    Main["src/main.ts (receiver root)"] --> App["src/app/* (receiver.ts coordinator, effects, lazy loaders, streamHud, probePage.ts)"]
    Main --> Cast["src/cast/* (cafRuntime.ts, types.ts)"]
    Main --> Probe["src/probe/* (runProbe, collectors, guards, encodeReport, summary)"]
    Main --> Stream["src/stream/* (streamEngine, webrtcMediaSession, webcodecsDcSession, renderers, audioRenderers, stage, peerControl, guards)"]
    Main --> UI["src/ui/* (screen.ts, overlay.ts)"]
    Main --> Domain["src/domain/* (protocol, receiver life cycle machine, streamLiveness, dhwc, opusHead, overlay, webrtcStats, report, reportTarget, senderPresence)"]
    ProbeEntry["src/probe.ts (probe root)"] --> App
    ProbeEntry --> Probe
    ProbeEntry --> UI
    ProbeEntry --> Domain
    App --> Domain
    App --> Probe
    App --> Stream
    App --> Cast
    App --> UI
    Probe --> Domain
    Stream --> Domain
    Cast --> Domain
```

The composition roots (`src/main.ts`, `src/probe.ts`) are the only modules that touch `window`, `document`, `TextEncoder` and the CAF global through its adapter. Everything below them receives the browser through injected ports, which lets the unit tests cover 100% of statements, branches, functions and lines with fakes while Playwright Chromium tests verify the entry points end to end against `dist/`.

## Receiver Message Flow

```mermaid
sequenceDiagram
    participant Sender as "Cast sender (Dish)"
    participant CAF as "CAF v3 runtime"
    participant Receiver as "src/app/receiver.ts"
    participant Probe as "src/probe/runProbe.ts"

    Receiver->>CAF: start(urn:x-cast:com.tinkernorth.dish, idle timeout off, skipPlayersLoad)
    CAF-->>Receiver: READY (senders connected)
    Receiver->>CAF: STATUS {phase: 'ready', protocol, display} broadcast to every sender, application state ''
    Sender->>CAF: PROBE {requestId}
    CAF->>Receiver: custom message
    Receiver->>CAF: STATUS {phase: 'probing'} broadcast
    Receiver->>Probe: run eleven sections (one cancellable run shared by overlapping requests)
    Probe-->>Receiver: deeply frozen capability report
    Receiver->>CAF: CAPABILITIES {report, requestId} to that sender
    Receiver->>CAF: STATUS {phase: 'ready'} broadcast
    Sender->>CAF: disconnect (requested_by_sender)
    CAF->>Receiver: SENDER_DISCONNECTED, no senders left
    Receiver->>CAF: stop()
```

`src/domain/senderPresence.ts` decides when the receiver closes: at once when the last sender leaves on purpose, after 30 seconds when the last sender vanished or none connected after start, and never while a sender is connected. The life cycle machine (below) caps overlapping pending probe waiters (`MAX_PROBE_WAITERS = 16`), binds active streaming sessions to the requesting sender so another sender cannot hijack a running stream, close the receiver under it (`STOP`), read its metrics (`STREAM_STATS`) or start a probe that would block its main thread (`PROBE`), cancels a probe that already runs, whoever asked for it, when a `STREAM_START` is taken, hides the glyph and the status line while a stream is live and cancels any in-flight probe, active stream engine, timer and CAF event subscription on `SHUTDOWN`, `STOP`, bound-sender disconnect or `pagehide`.

## Capturing the Life Cycle: the Reducer FSM

The receiver's life cycle (starting, ready, probing, a stream starting, live, stalled or failed, stopped) is one pure, total state machine in `src/domain/`. It is the pattern the Dish apps use for their own life cycles.

The shape:

```ts
// state + event  ->  next state + effects (as DATA, not performed here)
interface Reduction {
    readonly state: ReceiverState;
    readonly effects: readonly ReceiverEffect[];
}

function reduceReceiver(state: ReceiverState, event: ReceiverEvent): Reduction;
```

The rules that make it robust:

1. **Pure and total.** `reduceReceiver` performs no IO, reads no clock and touches no port, and it is defined for every state and event pair. A stopped receiver ignores every event, and an event stamped with a retired stream generation changes nothing. Its switches are exhaustive with no `default`, so the compiler rejects an event or effect nobody handles.
2. **Effects are returned as data.** The machine decides what should happen (`Send`, `StartStream`, `ArmTimer`, `StopApplication` and the rest). The coordinator, `src/app/receiver.ts`, turns Cast messages, Cast system events, timers and engine callbacks into events, runs `reduceReceiver` and executes the effects in order. `src/app/receiverEffects.ts` and `src/app/receiverStreamEffects.ts` are the only places the receiver touches its ports. A timer only raises its event when it fires: the machine decides what an elapsed bound means.
3. **One notify, then rebuild.** After each state-changing event the coordinator publishes the new state once (`src/app/receiverProjection.ts`). The idle screen, the `STATUS` senders read and the Cast application state text are all derived from that one snapshot, and each is written only when it changed. There are no per-effect UI callbacks that could miss a transition.
4. **Status and failure are derived state, not events.** The status line, the screen's visibility, the `phase` and the stream stage are pure functions of the state (`src/domain/receiverView.ts`). A failed stream is state too: `streamFailure` carries a typed reason, which every `STATUS` carries until the next `STREAM_START` or until the receiver closes. The TV sums it up in one of the three lines of `src/domain/words.ts`, and the Cast application state is that same line. A probe adds no line, and a session always wins over a probe in `phase`. A receiver that could not boot has no machine to ask, so `deriveBootFailureView` runs the same derivation on a failed state.
5. **One writer.** The state is written only by the coordinator's dispatch loop. Events run to completion one at a time: an event raised while another is being handled waits its turn, so the effects of one transition are never interleaved with the next. Async work reads the published snapshot to check that its stream generation is still the active one.
6. **Exhaustively unit-tested.** `src/domain/__tests__/receiver*.test.ts` pins every transition with its ordered effect list and no mocks, checks totality over every state and event, and pins the schedule. A decision that cannot be tested without a port is in the wrong layer.

Machines that follow this pattern:

| Machine                                                                                                           | Coordinator                                                        |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `reduceReceiver` (`receiverReducer.ts`, `receiverStreamReducer.ts`, `receiverProbeReducer.ts`, `receiverView.ts`) | `createReceiver` (`src/app/receiver.ts`)                           |
| `createLivenessMonitor` (`streamLiveness.ts`)                                                                     | Each stream session's steady check (`src/stream/sessionHealth.ts`) |

### The Schedule

The schedule lives on the machines, not in the coordinator, so it is pinned by unit tests instead of observed by waiting. The architecture test checks this table against the code.

| Constant                     | Value (ms) | Why                                                                                                                                                                                                         |
| ---------------------------- | ---------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SENDER_GRACE_MS`            |      30000 | How long the TV says why a stream failed before the receiver closes, and how long a receiver with no sender waits for one.                                                                                  |
| `STREAM_START_TIMEOUT_MS`    |      12000 | The sender waits 6 s for the offer and 6 s for the connection, so the receiver does not give up first. That holds for every start after an ending: one that repeats a start still waiting has what is left. |
| `STREAM_STALL_AFTER_MS`      |       5000 | How long neither a clock pong nor a frame (when frames are due: no frame) may arrive before the link counts as stalled.                                                                                     |
| `STREAM_STALL_FAIL_AFTER_MS` |      15000 | How long a stalled stream may stay stalled before it is ended.                                                                                                                                              |

### Stream Stages and Failures

A stream session moves `starting` -> `live` on its first rendered frame, `live` <-> `stalled` as its session reports health, and ends either cleanly (`STREAM_STOP`, a plain `STOP`, its owner disconnecting on purpose, a restart) or with a failure reason:

| Reason              | When                                                                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unsupported`       | The engine refused the start with a `NotSupportedError`: this device cannot run that mode. Or a `webcodecs-dc` frame came in a codec this device cannot play.         |
| `start-failed`      | The engine refused the start for another reason.                                                                                                                      |
| `start-timeout`     | No frame rendered within `STREAM_START_TIMEOUT_MS` of the start that put `Starting…` on the TV.                                                                       |
| `connection-failed` | The peer connection reported `failed`, or the owner's Cast connection was lost without it asking.                                                                     |
| `decoder-failed`    | The video decoder failed six times without ten seconds of decoding between two of them, or could not be configured three times in a row with no picture between them. |
| `sender-failed`     | The owner sent `STOP` with `reason` `failed`: its own capture or encoder failed.                                                                                      |
| `stall-timeout`     | The stream stayed stalled for `STREAM_STALL_FAIL_AFTER_MS`.                                                                                                           |

**Every failure closes the receiver after `SENDER_GRACE_MS`, whoever is connected.** The state says so by itself: while `streamFailure` is set, the TV shows its line and the leave timer runs. The receiver owns those 30 seconds. A sender that connects or leaves, a `STREAM_STOP` and a `STOP` with `failed` change neither the line nor the timer, so a sender's own failure that races one the receiver found gives one line and one close. Only a `STREAM_START` takes the line's place, and a plain `STOP` closes at once.

**A clean ending closes the receiver at once, whoever else is connected**: the owner's `STREAM_STOP` (answered first), its plain `STOP`, or its disconnect on purpose. A second sender with nothing to show does not keep a bare glyph on the TV.

**`Starting…` is on the TV for at most `STREAM_START_TIMEOUT_MS` at a time.** The bound begins with the `STREAM_START` that puts the line there. Another one from the owner while the line is there takes the stream over and leaves the bound alone. A picture or any ending clears it, so every start after an ending has its full time, whoever sends it. Nobody is refused and nothing is remembered between streams: a receiver cannot stop a sender that means to loop (`SECURITY.md`).

A session can fail to hear its own link: a stall before the first picture is nothing the machine acts on, so a session whose link is down says so again once it has rendered.

## Streaming Session Flow

Both `'webrtc-media'` and `'webcodecs-dc'` sessions signal over the same `urn:x-cast:com.tinkernorth.dish` custom namespace with zero CSP changes:

```mermaid
sequenceDiagram
    participant Sender as "Cast sender (Dish)"
    participant Receiver as "src/app/receiver.ts"
    participant Stream as "src/stream/streamEngine.ts"

    Sender->>Receiver: STREAM_START {mode, render, present, audio, audioRender, dcAudio, frameKeepalive, unorderedVideo, overlay, captureStrategy, hintMs, videoSyncDelayMs, requestId}
    Receiver->>Sender: STATUS {phase: 'streaming', stream: {stage: 'starting', overlayMode, captureStrategy}} broadcast
    Receiver->>Stream: start(sessionId, callbacks), start bound armed (12 s)
    Stream-->>Receiver: SDP offer + local ICE candidates
    Receiver->>Sender: STREAM_OFFER {sdp, sessionId, requestId}
    Receiver->>Sender: STREAM_ICE {sessionId, candidate, sdpMid, sdpMLineIndex}
    Sender->>Receiver: STREAM_ANSWER {sessionId, sdp, requestId}
    Receiver->>Sender: STREAM_ACK {sessionId, requestId}
    Sender->>Receiver: STREAM_ICE {sessionId, candidate, ...}
    Stream-->>Receiver: onRendering (stage 'live': hides #screen, lifts the start bound, starts optional #streamOverlay HUD)
    Receiver->>Sender: STATUS {stream: {stage: 'live', overlayMode, captureStrategy}} broadcast
    Sender->>Receiver: STREAM_OVERLAY {overlayMode: 'pinned' | 'off' | 'intro', requestId}
    Receiver->>Sender: STREAM_ACK {sessionId, requestId} + STATUS broadcast with updated overlayMode
    Stream-->>Receiver: onHealth('stalled' | 'live') on a change of link health (stall bound 15 s)
    Receiver->>Sender: STATUS {stream: {stage: 'stalled' | 'live'}} broadcast
    Sender->>Receiver: STREAM_SYNC_DELAY {videoSyncDelayMs, requestId}
    Receiver->>Sender: STREAM_ACK {sessionId, requestId}
    Stream-->>Receiver: onKeyframeRequest (at most every 250 ms while a keyframe is owed and none arrives)
    Receiver->>Sender: STREAM_KEYFRAME {sessionId, reason, frameId}
    Sender->>Receiver: STREAM_STATS {requestId}
    Receiver->>Sender: STREAM_METRICS {sessionId, mode, state, metrics, requestId}
    Sender->>Receiver: STREAM_STOP {requestId}
    Receiver->>Sender: STATUS {phase: 'ready', stream: null, streamFailure: null, protocol, display, version, requestId}
    Receiver->>Stream: stop() (closes PeerConnection, VideoDecoder, AudioDecoder, audio sink, WebGL2/WebGPU, frames, HUD)
    Receiver->>Receiver: closes the Cast application
```

A stream that fails (table above) is torn down the same way, but the receiver stays for 30 seconds, and the `STATUS` broadcast that follows carries `streamFailure` with its reason.

## The Hot Path

The frame path is everything that runs per video frame, per audio packet or per DataChannel message: the DataChannel message handlers, reassembly, decoder submit and output, presentation and the renderers, the audio pipeline and its sinks, the `requestVideoFrameCallback` loop and the `requestAnimationFrame` tick (`src/stream/` and the framing modules of `src/domain/`). Everything else is cold: the Cast control channel, the life cycle machine, the watchdogs, the probe, telemetry and the HUD.

**The frame path is intentionally not routed through the state machine.** The rules:

- **No dispatch per frame.** State machine events are for the life cycle (start, first frame, stalled, live, failed, stop). A session reaches the receiver only through its request callbacks: `onRendering` once, `onHealth` on a change of health, `onIceCandidate` while negotiating and `onKeyframeRequest` at most every 250 ms.
- **Relays read, they never dispatch.** A keyframe request can be raised from inside the frame path. The ICE and keyframe relays and the engine replies read the published state snapshot to check ownership and generation, then send (`relayToOwner`, `isCurrentGeneration`).
- **No timer per frame, and every wait has a bound.** The bounds are cold one-shot timers the machine arms: the start bound and the stall bound. Liveness is checked twice a second. A `webrtc-media` session does it on its steady ping tick. Every `webcodecs-dc` session, and one whose sender set `frameKeepalive`, has one interval of its own for it, armed at setup, because the ping channel may never open.
- **No new work per frame.** The liveness check reads counters the session already keeps: frames drawn (or taken by the video element) and pings answered. The one counter this needed, `ClockSyncTracker.totalSamples`, is written once per answered ping, a few times a second at most. A new per-frame or per-packet counter needs its case made in its pull request.
- **Missing frames prove a stall only when frames are due.** A sender showing a static screen sends no video at all while it keeps answering pings. Its link is stalled only when both went quiet, and only once it has answered at least one ping. Frames are due when the sender promised them, for a still picture too (`frameKeepalive`). In `webcodecs-dc` they are also due while the picture waits for a keyframe, and when frames came since the last check: a decoder or a renderer that makes no picture of them is a stall. Then, from the first picture on, frames are the only evidence and pongs excuse nothing.
- **Telemetry stays cold.** `STREAM_METRICS` is pulled by the sender and the HUD refreshes on its own timer. Neither feeds the state machine, and the HUD's code loads with the stream bundle, so the idle receiver never parses it.

These are enforced, not hoped for:

- `src/stream/__tests__/framePath.laws.test.ts` pushes 600 frames through each session type (`webcodecs-dc` across `2d`, `webgl2`, `webgpu` and `mstg`, both presentation modes, with and without sync delay, `unorderedVideo`, multi-chunk frames, repeated `DESC` and audio packets, plus `webrtc-media` with and without `dcAudio`), and `src/app/__tests__/receiver.hotpath.test.ts` verifies the full `createReceiver` stack across 600 frames and mid-stream packet-loss `STREAM_KEYFRAME` recovery with zero `STATUS` broadcasts, zero DOM writes and zero receiver timers.
- ESLint forbids `src/stream` from importing `src/domain/receiver*.ts`, and the architecture test checks that boundary and that the relays never dispatch.
- `e2e/bundle.spec.ts` keeps the stream engine, the renderers and the HUD out of the cold-boot chunk.

### The Chain of Deltas

In `webcodecs-dc` a delta is decoded against the frame before it. `src/stream/webcodecsDcChain.ts` is the one place that decides whether that frame is there. What a sender has to do for its part is in [Writing a `webcodecs-dc` sender](WEBCODECS_DC.md).

- **Every cause breaks it the same way** (`breakChain`): a frame the reassembler gave up, a gap in the ids, a frame the decoder refused, a decoder that failed or lags, a configuration that failed or takes too long, a delta of another codec. From then on no delta is decoded.
- **Only a keyframe mends it** (`mendChain`), and not one that the lost frame had overtaken. The lost frame is remembered until a keyframe comes that does mend it. Of several the newest counts, and when the decoder fails that is the last one it was given. One that is more than 1,000 ids ahead of a keyframe did not overtake it: the ids jumped, and it is forgotten.
- **The picture never goes back.** While the chain is whole, a keyframe or a description up to 1,000 ids behind the newest frame is dropped.
- **A keyframe is owed while the chain is broken**, and asked for until one that will mend it begins to arrive. While a chunk of that one came within the last 250 ms nothing is asked for: a second keyframe would queue behind the first and break the chain again. The 250 ms limit between two requests delays one and never drops it: the reassembly sweep sends what is owed.
- **Order is settled before.** The reassembler (`src/domain/dhwcReassembly.ts`) holds a delta back while an older frame is still arriving, and hands deltas on by id. On a channel that can lose messages it gives up a frame of which no chunk came for 80 ms, which is also how long `video-u` tries to deliver one (`FRAME_WANTED_MS`). On a channel that loses nothing it gives one up only when 32 others wait. Every comparison of two ids goes through `serialDistance` (`src/domain/serialNumber.ts`), which reads the difference modulo 2^32 as signed.
- **A decoder lags by time, not by count** (`src/stream/webcodecsDcConfig.ts`): when three or more frames have waited for it, or for its configuration, for a whole second without a break, or 32 wait at once. Fewer are what a slow keyframe held back, and a decoder that keeps up works them off. The keyframe that ends a lag empties the decoder first, so that it does not go behind what waits there. No other keyframe resets a decoder.

A frame of which no chunk arrives is noticed by the gap in the ids (`followsChain`), because senders number their frames one by one. The receiver does not wait for such a frame, so the picture pauses until the next keyframe. A keyframe that a delta overtook in this way, on the other channel, is decoded and shown, but it does not mend the chain, since the delta after it is lost: that takes one more keyframe.

## Probe Report Delivery

The probe page is served over HTTPS so that WebCodecs and the other secure-context APIs exist on the device. A secure page may not fetch from a plain HTTP address, so the report reaches the PC by top-level navigation instead:

```mermaid
sequenceDiagram
    participant TV as "Cast device (probe.html)"
    participant PC as "PC on the LAN (report server)"

    TV->>TV: run eleven sections, show each on screen
    TV->>TV: validate report= (canonical http://private-ipv4[:port]/result)
    TV->>TV: JSON, zlib (CompressionStream deflate), base64url
    TV->>PC: navigate to http://PC:port/result?device=..&f=zlib&d=..
    PC-->>TV: page saying the report arrived
```

`src/domain/reportTarget.ts` holds the address policy: only canonical plain HTTP URLs targeting a private or loopback IPv4 address (`10/8`, `127/8`, `172.16/12`, `192.168/16`), optional non-zero port and exact path `/result` without credentials, query, fragment or non-canonical IP encodings are accepted. A refused address keeps the results on screen, so the page cannot be used to redirect visitors elsewhere.

## Directory Layout

```text
tsconfig.base.json           # Shared strict TypeScript compiler options
tsconfig.app.json            # Browser ES2021 check for runtime src/ (no @types/node)
tsconfig.test.json           # Unit test check for src/ (with Node types)
tsconfig.node.json           # Node ES2021 check for e2e/, tools/ and Vite/Vitest/Playwright configs
vitest.tools.config.ts       # Unit tests of tools/, with the same coverage thresholds as src/
docs/
├── ARCHITECTURE.md          # Module boundaries, data flows and runtime invariants
├── WEBCODECS_DC.md          # For whoever writes a webcodecs-dc sender: channels, messages byte by byte, duties, an example
├── dish-icon.svg            # Cast application icon source (vector)
└── dish-icon-512.png        # 512x512 Cast Developer Console icon
scripts/
├── check_no_suppressions.py # Zero-suppression gate (lint/type/coverage ignores, `as any`, `as unknown as`)
├── check_version_consistency.py # CHANGELOG.md, package.json and release tag checks
├── requirements-lint.txt    # Hash-pinned ruff and mypy for the helper-script lint
└── ci-local.sh              # Local mirror of the CI gates
src/
├── main.ts                  # Receiver composition root: CAF adapter, screen, lazy probe/stream imports, timers, pagehide
├── probe.ts                 # Probe page composition root
├── index.html               # Receiver page (CSP, no-referrer, loads CAF v3 SDK)
├── probe.html               # Probe page (CSP, no-referrer, loads nothing from other origins)
├── public/
│   └── CNAME                # Custom GitHub Pages host (dish-cast.tinkernorth.com)
├── __tests__/               # Architecture contract test (CSP, CastOS CSS, assets, type-only modules, CI, docs), and docs/WEBCODECS_DC.md against the code
├── app/
│   ├── receiver.ts          # Coordinator: turns Cast messages, system events, timers and engine callbacks into events; the only writer of the state
│   ├── receiverRuntime.ts   # Receiver dependencies, the coordinator's working record, the run-to-completion event queue and send
│   ├── receiverProjection.ts # One notify per transition: memoized screen writes, STATUS broadcast and Cast application state
│   ├── receiverEffects.ts   # Runs the machine's effects: timers, replies, probe run, listeners; passes stream effects on
│   ├── receiverStreamEffects.ts # Stream engine effects and the snapshot-reading ICE/keyframe relays that never dispatch
│   ├── streamHud.ts         # Stats HUD refresh loop over the engine's metrics, behind StreamHudPort
│   ├── lazyStreamHud.ts     # HUD loaded on its first start, with start supersession
│   ├── streamParts.ts       # The one module the stream bundle is loaded through: engine, HUD and HUD renderer
│   ├── lazyProbeRunner.ts   # Probe runner loaded on first demand, shared, retried and cancellable
│   ├── lazyStreamEngine.ts  # Stream engine loaded on first STREAM_START with start supersession
│   └── probePage.ts         # Parameters, probe run, on-screen rows, report delivery
├── cast/
│   ├── cafRuntime.ts        # Adapter over cast.framework.CastReceiverContext (skipPlayersLoad, empty-sender guard)
│   └── types.ts             # CastRuntimePort and CAF structural interfaces
├── domain/
│   ├── dhwc.ts              # 24-byte DHWC video framing, chunking and 4K60 codec candidates
│   ├── dhwcReassembly.ts    # Timed bounded frame reassembler that hands deltas on in the order of their ids and knows whether a keyframe is arriving, and the keyframe request gate
│   ├── serialNumber.ts      # The distance between two u32 frame ids, across their wrap, and whether one was overtaken
│   ├── dhwa.ts              # 24-byte DHWA audio packets, AAC AudioSpecificConfig and Opus TOC durations
│   ├── dhpp.ts              # 32-byte DHPP clock packets, best-of-N clock sync and the lifetime pong count
│   ├── rollingStats.ts      # Percentiles, rolling sample and FPS rings, bounded in-flight decode ring, roundOrNull
│   ├── monotonicTimestamp.ts # Strictly increasing microsecond timestamps from host milliseconds
│   ├── bytes.ts             # Byte equality, zero-copy views, magic checks and little-endian header readers
│   ├── opusHead.ts          # RFC 7845 OpusHead identification header builder for multichannel Opus WebCodecs
│   ├── overlay.ts           # Pure on-screen stats HUD phase transitions, resolution labels and frozen view models
│   ├── protocol.ts          # Namespace, table-driven own-property command validation, streaming, keyframe and status message types
│   ├── words.ts             # The TV's three lines in six languages and the choice by browser language
│   ├── display.ts           # The screen in physical pixels, read once at start for STATUS
│   ├── receiverState.ts     # Receiver life cycle state, events and effects as data, plus the schedule constants
│   ├── receiverReducer.ts   # reduceReceiver: the pure, total life cycle machine (system, sender and command events)
│   ├── receiverStreamReducer.ts # Stream transitions: ownership, generations, the start and stall bounds, failures
│   ├── receiverProbeReducer.ts # Probe transitions: shared run, waiter cap, healthy-report cache, cancelling for a stream
│   ├── receiverView.ts      # Pure projections: status line, the screen without a picture, STATUS snapshot and message
│   ├── report.ts            # Report schema, section names, deepFreeze, cycle-safe JSON conversion
│   ├── reportTarget.ts      # Device label, canonical private-IPv4 report policy, ordered report URL
│   ├── senderPresence.ts    # When the receiver closes
│   ├── streamLiveness.ts    # Transport liveness monitor: stalled only after 5 s with no clock pong and no frame, or no frame alone when frames are due
│   └── webrtcStats.ts       # WebRTC RTCStatsReport extraction (modern + Chrome 90 fallback, media-playout, zero-delta retention) and meta matching
├── probe/
│   ├── types.ts             # ProbeScope and ProbeCancelSignal: browser surface read by the probe
│   ├── cancel.ts            # ProbeCancelController
│   ├── guards.ts            # Run-time type guards for elements, canvas/WebGL contexts and media elements
│   ├── platform.ts          # identity, screen (with HDR/gamut queries), frameRate, webGl, audio, apis
│   ├── media.ts             # webCodecs, mediaSource, decodingInfo, video
│   ├── webrtc.ts            # webRtc (codecs, H.264 profiles, setCodecPreferences, latency controls)
│   ├── runProbe.ts          # Cancellable section runner, createProbeCancelController, createBrowserProbeRunner
│   ├── encodeReport.ts      # Stream-safe zlib deflate and pure-ES2021 base64url for the report URL
│   └── summary.ts           # Code-point-safe one-line section summaries for the screen
├── stream/
│   ├── types.ts             # StreamEnginePort, StreamScope and structural WebRTC/WebCodecs/Audio/GPU interfaces
│   ├── guards.ts            # Chrome 90 feature-detection type guards, WebGPU adapter probe and latency hints
│   ├── stage.ts             # Fullscreen #streamStage DOM adapter: fresh video/canvas and hidden audio per session, each unmounted only through its own handle
│   ├── renderers.ts         # Auto (MSTG->WebGL2->2D), 2D, WebGL2 (zero-leak resize), WebGPU and MSTG video renderers
│   ├── audioRenderers.ts    # createWebCodecsAudioPipeline and audio metrics over the pipeline modules below
│   ├── audioDecodePipeline.ts # DHWA packet submission, decoder output, pending-config queue and teardown
│   ├── audioDecoderConfig.ts # DESC caching, synthesized OpusHead/AudioSpecificConfig and frame steps
│   ├── audioSinks.ts        # Audio sink selection (auto, mstg, webaudio)
│   ├── audioMstgSink.ts     # MediaStreamTrackGenerator audio sink with backpressure and drift shedding
│   ├── webAudioSink.ts      # Web Audio (f32-planar) audio sink with bounded jitter scheduling
│   ├── peerControl.ts       # One remote DataChannel of each kind, local ICE forwarding, pre-answer ICE queueing, rAF FPS tracker and shared teardown helpers
│   ├── sessionHealth.ts     # Session health from the liveness check, peer state events and decoder failure; reports changes, and a stall again after the first picture
│   ├── webrtcMediaSession.ts # WebRTC Media session (recvonly transceivers, latency hints, track handling, offer/answer)
│   ├── webrtcSessionCore.ts # WebRTC session state record, optional DC audio pipeline and idempotent teardown
│   ├── webrtcDataChannels.ts # 'meta' ping/pong and frame matching plus the hybrid 'audio' DataChannel
│   ├── webrtcVideoFrames.ts # requestVideoFrameCallback loop feeding E2E and FPS windows
│   ├── webrtcMediaMetrics.ts # getStats() polling into STREAM_METRICS
│   ├── webcodecsDcSession.ts # WebCodecs-over-DataChannel session setup, release-on-failure and handle
│   ├── webcodecsDcContext.ts # DC session state record and safe decoder close
│   ├── webcodecsDcChain.ts  # The one place that breaks and mends the chain of deltas, and owes the sender keyframe requests
│   ├── webcodecsDcChannels.ts # 'video'/'video-u'/'clock'/'audio' DataChannels, reassembly sweep, clock pings and the liveness check
│   ├── webcodecsDcConfig.ts # DESC handling, codec candidates, isConfigSupported, decoder (re)configuration and when a decoder lags
│   ├── webcodecsDcDecoder.ts # VideoDecoder lifecycle, recovery from five errors without ten good seconds between them, chunk submission, and emptying a decoder that lagged
│   ├── webcodecsDcPresent.ts # Immediate/raf presentation, the 32-frame sync delay FIFO and render-failure drops
│   ├── webcodecsDcMetrics.ts # STREAM_METRICS snapshot for webcodecs-dc
│   └── streamEngine.ts      # Single-session coordinator with clean restart and cancellation
├── ui/
│   ├── overlay.ts           # Text-only #streamOverlay HUD DOM projector (isolated from src/domain)
│   ├── probeScreen.ts       # Probe page status, rows and version via textContent, createElement, replaceChildren & append
│   └── screen.ts            # Receiver status line and visibility
├── css/
│   ├── dish-tokens.css      # Generated design tokens, a byte copy from dish-design; the build ships the ones screen.css uses
│   └── screen.css           # TV-safe layout shared by both pages, every colour a token but the black behind a picture
└── test/                    # Fakes for the browser scope, Cast runtime, screen and timers, plus the seeded Mulberry32 fuzz PRNG
e2e/
├── support/server.ts        # Serves dist/ and decodes reports
├── support/distFiles.ts     # Reads the built files (shared with tools/cast-bridge)
├── support/cafStub.ts       # CAF stand-in script (shared with tools/cast-bridge)
├── support/loopbackSender.ts # In-page WebRTC sender (H.264, Opus, meta pongs) without any signalling
├── support/sdpAnswer.ts     # Rewrites an answer into one that declines the data channel
├── receiver.helpers.ts      # Shared receiver page helpers and the per-spec dist/ server
├── receiver.lifecycle.spec.ts # CAF start, PING/PROBE, STOP, presence, SHUTDOWN, pagehide, missing CAF
├── receiver.restart.spec.ts # Restarts, owners that drop mid-start and owners that never show a picture
├── receiver.webrtc-media.spec.ts # Live WebRTC Media and hybrid DC audio loopback sessions
├── receiver.pc-sender.spec.ts # The PC sender's flow, played by Chrome's own WebRTC: no data channel, promised frames, and what the TV says when it fails or vanishes
├── receiver.screen.spec.ts  # The glyph and its line at both TV sizes, on the dark ground, in every language
├── sdp-answer.spec.ts       # Unit tests of support/sdpAnswer.ts
├── receiver.webcodecs-dc.spec.ts # Live WebCodecs-over-DataChannel sessions
├── receiver.audio.spec.ts   # Live WebCodecs Opus audio over DataChannel (mstg and webaudio)
├── receiver.hud.spec.ts     # Intro overlay HUD lifecycle
├── receiver.cast-os.spec.ts # Chrome 90 Cast OS profile without WebCodecs or MSTG
├── receiver.robustness.spec.ts # Status broadcasts, the 12 s start bound and a real stall and resume over a WebRTC loopback
├── probe.spec.ts            # Probe page delivering its report by navigation
├── notices.spec.ts          # The license texts and notices in dist/
├── cast-bridge.spec.ts      # A CASTV2 sender launches, streams to and stops the receiver through the bridge
└── bundle.spec.ts           # Gzip budgets (38 KB total, 12 KB cold boot, 2 KB receiver page) and lazy chunk contracts
tools/
├── design-tokens/
│   └── pruneTokens.ts       # Build step: keeps the custom properties of dish-tokens.css that screen.css uses
├── notices/
│   └── notices.ts           # Build step: writes NOTICES.txt from package.json and the header of dish-tokens.css
└── cast-bridge/             # Development only, never bundled: a stand-in Cast device around the built receiver
    ├── main.ts              # Command line entry
    ├── options.ts           # Flags and the choice of network interfaces
    ├── bridge.ts            # Coordinator: runs the effects of device.ts
    ├── device.ts            # The device as a pure reducer: connections, launch, status, stop, relay
    ├── deviceModel.ts       # Its state, events and effects, and what all of its parts use
    ├── limits.ts            # Every bound on what a peer can make the bridge keep, send or print, with its arithmetic
    ├── tally.ts             # Counts what peers cause, with a few log lines per kind each second
    ├── castServer.ts        # CASTV2 over TLS, heartbeats, limits on connections and unread bytes
    ├── castMessage.ts       # CastMessage protobuf codec
    ├── deviceAuth.ts        # Reads a device authentication challenge and signs the answer
    ├── developmentChain.ts  # Root, intermediate and device certificate, made once with openssl; the state folder keeps no key but the device's
    ├── protobuf.ts          # The protobuf wire format both of them need
    ├── frames.ts            # CASTV2 length framing
    ├── certificate.ts       # Self-signed certificate made with openssl at every start, naming the addresses it listens on
    ├── mdnsResponder.ts     # Announces the device and answers queries from the interface's own network
    ├── advertisement.ts     # The device's mDNS records
    ├── dns.ts               # DNS packet codec
    ├── multicastSocket.ts   # UDP multicast on one interface
    ├── network.ts           # This computer's addresses
    ├── appHost.ts           # Receiver pages, one at a time: open, talk, measure, close
    ├── chromeBrowser.ts     # Opens the page in a sandboxed desktop Chrome through Playwright
    ├── pageServer.ts        # Serves dist/ and the page's WebSocket on 127.0.0.1
    ├── pageQueue.ts         # What waits for the page and whose it is; drops the connection with the most of it
    ├── pageLink.ts          # Script that ties the CAF stand-in to the bridge, and its messages
    ├── webSocketFrames.ts   # WebSocket frame codec
    ├── statusServer.ts      # JSON status page on 127.0.0.1
    ├── logText.ts           # Writes control characters out and cuts text before it is logged
    └── listen.ts            # Start and stop a TCP server
```

## Runtime Invariants

- **Chrome 90 floor**: `vite build` targets Chrome 90 for both JavaScript and CSS (`target: 'chrome90'`, `cssTarget: 'chrome90'`), and `tsconfig.app.json` pins TypeScript's ES library to ES2021 with no `@types/node`. Every post-Chrome-90 DOM API is optional in `ProbeScope` and feature-detected.
- **Bounded sections and probe cancellation**: Each probe section has ten seconds (`DEFAULT_PROBE_TIMING.sectionTimeoutMs`) and receives a per-section `ProbeCancelSignal` linked to the probe-wide `ProbeCancelController`. A section that throws or times out is recorded with its error and cancelled; cancelling the probe on receiver shutdown or a stream start aborts remaining sections immediately.
- **Resource cleanup**: Every timer and animation frame is cleared in `finally` or on cancellation; `collectWebGl` releases its temporary context via `WEBGL_lose_context`; `collectAudio` bounds both `resume()` (1 second) and `close()` and skips the settle delay if resume failed; `encodeReport` acquires both stream locks up front, aborts/cancels both sides on error and releases locks in `finally`; receiver shutdown clears leave timers and unsubscribes all CAF listeners.
- **One remote data channel of each kind**: A session listens to the first `clock`, `video`, `video-u`, `audio` or `meta` channel the sender opens. Another one of a kind is closed and counted (`channelsRefused` in `STREAM_METRICS`) and arms no timer.
- **A session takes down only what it put up**: Two sessions can overlap for a moment (a restart, a stop during a start, an owner that drops while another sender starts). The stage has no way to clear it; every mount returns a handle that removes its own element, so a superseded or failed session cannot blank the one after it.
- **One writer, bounded waits**: The receiver's state has one writer (the coordinator's dispatch loop), and every wait has a bound the life cycle machine owns: 30 seconds for a failure's line or for a sender to come, 12 seconds for a start to show its first picture and 15 seconds in the stalled stage.
- **Deep-frozen outputs**: Reports, section outcomes, parsed commands, outgoing messages and adapter ports are deeply frozen (`deepFreeze` / `Object.freeze`).
- **Text-only DOM writes**: `textContent`, `createElement`, `replaceChildren` and `append` only (enforced by ESLint `no-restricted-properties`).
- **CSP, referrer isolation and minimal CAF boot**: Both HTML pages enforce strict `<meta http-equiv="Content-Security-Policy">` and `<meta name="referrer" content="no-referrer">` policies, and the receiver starts CAF with `skipPlayersLoad: true` and `disableIdleTimeout: true`.

## Verification

| Layer          | Tooling                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Static checks  | Prettier, ESLint (`strictTypeChecked`, `stylisticTypeChecked`, `noInlineConfig`, strict boolean expressions, size and complexity caps, layer/global/sink/cast bans, `--max-warnings=0`), split `tsc --noEmit` (`app`, `test`, `node`), Stylelint (`--max-warnings=0 --report-needless-disables`, camelCase selectors)                                                                                                                                                                                                                                                     |
| Unit tests     | Vitest with injected fakes, 100% V8 statement, branch, function and line coverage on all modules below `src/main.ts` and `src/probe.ts`, plus seeded Mulberry32 fuzz suites for every parser of sender JSON and DataChannel bytes, mock-free tests of the life cycle machine with a totality check over every state and event, and frame-path law tests                                                                                                                                                                                                                   |
| Contracts      | `src/__tests__/architecture.test.ts`: CSP lockstep and origin limits across both pages, CastOS-safe CSS, accounted-for public and docs assets, type-only modules excluded from coverage, no `waitForTimeout`, workflow permissions and `npm ci --ignore-scripts`, CI/local gate parity, `THIRD_PARTY.md` versus `package.json`, the hot-path import boundary, relays that never dispatch, the schedule table, and this document. `src/__tests__/webcodecsDcPage.test.ts`: the tables and the example of `docs/WEBCODECS_DC.md` against the decoders and a running session |
| End-to-end     | Playwright Chromium against the built `dist/`, with a CAF stand-in, a local report server, a Chrome 90 Cast OS device profile, status broadcasts with stall and start-timeout handling on real timers, and gzip bundle budgets                                                                                                                                                                                                                                                                                                                                            |
| Helper scripts | shellcheck for `scripts/*.sh` and the pre-commit hook, ruff (lint and format) and `mypy --strict` for `scripts/check_*.py`, unittest suites for the Python checkers                                                                                                                                                                                                                                                                                                                                                                                                       |
| Supply chain   | Expanded zero-suppression check, SHA-pinned actions, `npm ci --ignore-scripts`, hash-pinned Python lint tools, grouped Dependabot updates with a 7-day cooldown, OSV-Scanner, Gitleaks, CodeQL (`javascript-typescript`, `python`, `actions`), Dependency Review                                                                                                                                                                                                                                                                                                          |

### Enforced Gates

The architecture test checks that every rule or option named at the start of an entry below exists in `eslint.config.mjs`, `tsconfig.base.json`, `vitest.config.ts`, `.github/workflows/ci.yml` or `scripts/check_no_suppressions.py`.

- `strict-boolean-expressions` with every `allow*` option off: conditions must be real booleans, so `0`, `''` and nullable values are checked explicitly.
- `prefer-readonly`, `explicit-member-accessibility` and `method-signature-style` keep class and interface members explicit and immutable by default.
- `promise-function-async` and `require-array-sort-compare` make promise-returning functions `async` and forbid default (string) sorts of numbers.
- `no-unnecessary-qualifier`, `no-useless-empty-export`, `no-else-return`, `no-implicit-coercion`, `no-nested-ternary`, `no-unneeded-ternary` and `object-shorthand`, mostly auto-fixed by `eslint --fix`.
- `no-restricted-syntax` forbids class expressions, classes declared inside functions and anonymous `function` expressions, and in `e2e/` any `waitForTimeout` sleep.
- `complexity` 15, `max-depth` 4, `max-lines` 700, `max-lines-per-function` 100, `max-nested-callbacks` 3 and `max-params` 6 for runtime modules (tests: `max-lines` 2500, `max-depth` 4, `max-params` 6). The line caps count code only, not blank lines or comments.
- `switch-exhaustiveness-check` makes every switch over a union list each member, so the life cycle machine rejects an event or effect nobody handles at compile time.
- `The frame path must not import the receiver life cycle machine` is an `import-x/no-restricted-paths` zone: `src/stream` reports through its request callbacks and never dispatches.
- `Development tools must stay out of the shipped bundle` is an `import-x/no-restricted-paths` zone: `src` may not import `tools/`.
- `noInlineConfig` turns every inline ESLint directive into an error.
- `allowUnreachableCode` and `allowUnusedLabels` are off on top of `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess` and `noPropertyAccessFromIndexSignature`.
- `branches: 100` (with statements, functions and lines) is the Vitest coverage threshold.
- `as unknown as` double casts are rejected by the zero-suppression check, next to `as any` and every lint, type and coverage ignore comment.
- `shellcheck`, `ruff check`, `ruff format --check` and `mypy --strict` lint the helper scripts in CI and `scripts/ci-local.sh`.

## Known Limitations and Not Yet Implemented

Each entry names the decided shape, so a future change lands on it instead of reopening it.

- **Sender fallback.** The receiver reports why a stream failed; choosing another mode stays with the sender. `unsupported` means the same mode cannot work on this device.
- **No allocation ratchet for the frame path.** The laws cover callbacks into the receiver and timers. The decided shape for allocations is an allowance list per hot function that can only shrink, as Satellite's lock laws do for locks.
- **The first picture is not checked on Cast hardware.** In `webcodecs-dc` a stream is `live` when its renderer has drawn a frame, and with a generated track (`mstg`) when the video element has its first picture. In `webrtc-media` a stream is `live` when the video element has its first picture (its one-shot `loadeddata` event or the first `requestVideoFrameCallback` frame, whichever comes first), so the glyph never gives way to an empty screen and a stream whose media never flows ends with `start-timeout`. This is tested in desktop Chromium only.
- **Liveness needs a sender that answers pings or sets `frameKeepalive`.** With a sender that does neither, a silent link is only noticed through the peer connection's state. In `webcodecs-dc` a picture that waits for a keyframe, or frames that show nothing, are noticed without either.
