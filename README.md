# Dish Cast Receiver

[![CI](https://github.com/TinkerNorth/dish-chromecast/actions/workflows/ci.yml/badge.svg)](https://github.com/TinkerNorth/dish-chromecast/actions/workflows/ci.yml)
[![Security](https://github.com/TinkerNorth/dish-chromecast/actions/workflows/security.yml/badge.svg)](https://github.com/TinkerNorth/dish-chromecast/actions/workflows/security.yml)
[![CodeQL](https://github.com/TinkerNorth/dish-chromecast/actions/workflows/codeql.yml/badge.svg)](https://github.com/TinkerNorth/dish-chromecast/actions/workflows/codeql.yml)
[![Release](https://img.shields.io/github/v/release/TinkerNorth/dish-chromecast)](https://github.com/TinkerNorth/dish-chromecast/releases)
[![License: GPL-2.0-or-later](https://img.shields.io/github/license/TinkerNorth/dish-chromecast)](LICENSE.md)
[![Sponsor](https://img.shields.io/badge/Sponsor-TinkerNorth-ea4aaa?logo=githubsponsors)](https://github.com/sponsors/TinkerNorth)

A Google Cast Web Receiver (CAF v3) for streaming from [TinkerNorth](https://tinkernorth.com/) Dish to Chromecast devices, with a capability probe that reports what a Cast device can decode and how fast it can show it. It has no runtime npm dependencies and is licensed GPL-2.0-or-later.

The receiver speaks the Dish Cast namespace for capability probing and low-latency streaming, and the standalone probe page measures a device without a registered Cast application.

## Hosted pages

| Page                | URL                                            |
| ------------------- | ---------------------------------------------- |
| Receiver            | `https://dish-cast.tinkernorth.com/`           |
| Capability probe    | `https://dish-cast.tinkernorth.com/probe.html` |
| Custom namespace    | `urn:x-cast:com.tinkernorth.dish`              |
| Cast application ID | `504F4E7F`                                     |

Both pages are served over HTTPS by GitHub Pages. HTTPS matters on a Cast device: WebCodecs, the user-agent hints and other newer APIs exist only on secure pages, and a registered Cast receiver must be served over HTTPS.

## Capability probe

The probe page runs eleven sections on the device, one after another, and shows each result on the screen:

| Section        | What it measures                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `identity`     | User agent, secure-context state, CPU count, memory and the user-agent hints                                                   |
| `screen`       | Screen and page size, pixel ratio, colour depth and HDR / wide colour gamut media queries                                      |
| `frameRate`    | Animation frames over three seconds: rate and the median, 95th percentile and largest gap                                      |
| `webCodecs`    | H.264, HEVC, VP8, VP9 and AV1 decoding (`no-preference` and `prefer-hardware`); AAC and Opus stereo/5.1 (with OpusHead header) |
| `mediaSource`  | Stream formats Media Source Extensions accept, Managed MSE and MSE in workers                                                  |
| `decodingInfo` | Whether 60 fps streams decode smoothly and power-efficiently, through MSE and WebRTC                                           |
| `webRtc`       | WebRTC receive codecs, H.264 profiles, `setCodecPreferences` and the receiver's playout-delay controls                         |
| `webGl`        | WebGL version, GPU names, texture size limit and `s3tc` and `astc` compressed texture formats                                  |
| `audio`        | Audio output latency, sample rate and channel count                                                                            |
| `video`        | What a video element plays, `requestVideoFrameCallback` and `getVideoPlaybackQuality`                                          |
| `apis`         | WebTransport, WebGPU, VideoFrame, low-latency canvas and other building blocks                                                 |

A section that fails or does not answer within ten seconds is recorded with its error, and the probe carries on.

To collect the report on a PC, open the page on the Cast device with two parameters:

```text
https://dish-cast.tinkernorth.com/probe.html?device=cast-device&report=http://10.0.0.20:8765/result
```

- `device`: a label for the report, 1 to 32 letters, digits, `-` or `_`.
- `report`: where the report goes. It must be a canonical plain `http://` URL to a private or loopback IPv4 address (`10/8`, `127/8`, `172.16/12` or `192.168/16`), with an optional non-zero port (`1`–`65535`), exact path `/result`, and no credentials, query, fragment or non-canonical IP encoding; anything else is refused and the results stay on screen.

When the probe finishes, the page navigates to the report address with three query parameters in order: `device`, `f` (`zlib` when the device could compress, else `json`) and `d` (the report as base64url, zlib-compressed when `f` is `zlib`). A page served over HTTPS may not fetch from a plain HTTP address, but it may navigate to one, which is why the report travels this way.

The report is JSON with `schema: 1`, `receiverVersion`, `startedAt`, `finishedAt` and `sections`, where each section is `{ "ok": true, "value": ... }` or `{ "ok": false, "error": "..." }`.

## Custom Cast protocol

Senders talk to the receiver on `urn:x-cast:com.tinkernorth.dish`. Every message is a JSON object with a `type` and an optional `requestId` (1 to 64 letters, digits or `_.:-`, or `null` when absent), which the reply carries back.

| Message             | Direction          | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PING`              | Sender -> Receiver | Replies with `STATUS` (`phase`: `starting`, `ready`, `probing` or `streaming`, `protocol`, `display`, `version`, `stream` and `streamFailure`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `STATUS`            | Receiver -> Sender | Also broadcast to every sender (`requestId: null`) whenever the status changes once Cast is ready. `protocol` is the version of this protocol, an integer (`1`; absent means `0`, a receiver older than the field). `display` is the screen in physical pixels (`width`, `height`), or `null` when the page cannot know it. `stream` is `null` or `mode`, `sessionId`, `stage` (`starting`, `live`, `stalled`), `overlayMode` (`off`, `intro`, `pinned`) and `captureStrategy` (`virtual`, `mirror` or `null`); `streamFailure` is `null` or the `reason`, `sessionId` and `message` of the last failed stream   |
| `PROBE`             | Sender -> Receiver | Replies with `CAPABILITIES` containing `report`, the same capability report produced by `probe.html`. While a stream session is active, only its owner may send it. A `STREAM_START` that is taken cancels a running probe, and everyone who waited for it gets `probe-failed`                                                                                                                                                                                                                                                                                                                                   |
| `STREAM_START`      | Sender -> Receiver | Replies with `STREAM_OFFER` (`sdp`, `sessionId`); supports `webrtc-media` and `webcodecs-dc`, `render` (`auto`, `video`, `2d`, `webgl2`, `webgpu`, `mstg`), `present`, `audio`, `audioRender` (`auto`, `mstg`, `webaudio`), `dcAudio` (hybrid WebRTC video + `'audio'` DataChannel), `frameKeepalive` (default `false`: `true` promises at least one new frame a second, also for a still picture), `unorderedVideo`, `overlay` (`off` default for clean video at rest, `intro`, `pinned`), optional `captureStrategy` (`virtual` or `mirror`), `hintMs` and opt-in `videoSyncDelayMs` (`0`..`500`, default `0`) |
| `STREAM_ANSWER`     | Sender -> Receiver | Replies with `STREAM_ACK` after applying the sender's SDP answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `STREAM_ICE`        | Bidirectional      | Trickles ICE candidates (`STREAM_ACK` returned for inbound candidates when `requestId` is set)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `STREAM_OVERLAY`    | Sender -> Receiver | Toggles the on-screen 2 Hz Telemetry HUD live mid-stream without interrupting video (`overlay` or `overlayMode`: `off`, `intro`, `pinned`), updates `STATUS.stream.overlayMode` and replies with `STREAM_ACK`                                                                                                                                                                                                                                                                                                                                                                                                    |
| `STREAM_SYNC_DELAY` | Sender -> Receiver | Updates `videoSyncDelayMs` (`0`..`500`) mid-stream for WebRTC video hints or the bounded WebCodecs video delay queue while keeping audio pinned at `0 ms`, and replies with `STREAM_ACK`                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `STREAM_KEYFRAME`   | Receiver -> Sender | Unsolicited request for a keyframe (`sessionId`, `reason`, `frameId`, the latest frame that could not be shown, or `null`). Sent in `webcodecs-dc` when a frame is lost, late or refused by the decoder, and again about every 250 ms until a keyframe begins to arrive                                                                                                                                                                                                                                                                                                                                          |
| `STREAM_STATS`      | Sender -> Receiver | Replies with `STREAM_METRICS` carrying live video, resolution, IDR counter, `media-playout` audio latency, WebCodecs DataChannel audio telemetry and `channelsRefused`, the extra remote data channels it closed. While a stream session is active, only its owner may send it                                                                                                                                                                                                                                                                                                                                   |
| `STREAM_STOP`       | Sender -> Receiver | Ends the active stream session, replies with `STATUS` and closes the receiver at once, whoever else is connected. Only the owner of the session may send it. With no session active it only replies with `STATUS`: a line that says why the last stream failed stays                                                                                                                                                                                                                                                                                                                                             |
| `STOP`              | Sender -> Receiver | Closes the receiver with no reply. While a stream session is active, only its owner may send it; another sender gets `ERROR` with `not-owner`. Clean end reasons (`appExited`, `closed`, `stopped`, or omitted) close the receiver immediately with zero error banner. The `reason` `failed` says the sender's own capture or encoder failed: the stream then ends with `sender-failed`, and the receiver closes 30 seconds later, as after every failure, instead of at once. `failed` after the stream has already failed changes nothing                                                                      |
| Other               | Sender -> Receiver | Replies with `ERROR`, a validation `message` and `code: 'invalid-command'`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

Every `ERROR` carries a machine-readable `code`:

| `code`             | Meaning                                                                             |
| ------------------ | ----------------------------------------------------------------------------------- |
| `invalid-command`  | The message did not parse or validate                                               |
| `not-owner`        | A stream is active and owned by another sender                                      |
| `inactive-session` | The command names no active stream session                                          |
| `probe-busy`       | Too many `PROBE` requests are already waiting                                       |
| `probe-failed`     | The capability probe failed, or a stream took its place                             |
| `unsupported`      | This device cannot run the requested stream mode or renderer; another mode may work |
| `start-failed`     | The stream failed to start for another reason                                       |
| `engine-error`     | The stream engine refused an answer, ICE candidate, sync delay or stats request     |

A stream never waits forever. One that renders no frame within 12 seconds of `STREAM_START` is ended with `streamFailure.reason` `start-timeout`. Another `STREAM_START` while the first still waits for its picture does not extend them. A start after an ending has 12 seconds of its own, whoever sends it. A live stream whose link goes quiet (no answered clock ping and no frame for 5 seconds, or a disconnected peer connection) becomes `stalled`, and is ended with `stall-timeout` if it stays stalled for 15 seconds. So does a `webcodecs-dc` stream that shows nothing new for 5 seconds while frames come or while it waits for a keyframe, whether or not its pings are answered. `connection-failed`, `decoder-failed` (the decoder of a `webcodecs-dc` stream fails again and again, or cannot be set up), `sender-failed` (its owner sent `STOP` with `reason` `failed`) and `unsupported` (this device cannot play the codec of a `webcodecs-dc` stream) end it at once. The detailed reason goes to the senders in `STATUS`.

A sender that sets `frameKeepalive` is held to its promise from the first picture on: 5 seconds without a new frame make the stream `stalled`, whether or not it answers clock pings and whether or not there is a data channel to answer them on. Without the field, a still picture that sends no frames is not a stall.

After a failure the TV says so for 30 seconds and then the receiver closes. Two things follow for a sender:

- **It starts again by itself at most once after a failure.** After that a person decides. The receiver takes every start after a failure, so only the sender's own restraint keeps a stream that cannot work from starting for ever.
- **One that finds `streamFailure` in `STATUS` starts at once, or expects the receiver to close on it.** Only a `STREAM_START` ends the 30 seconds. Connecting, a `PING` or a `PROBE` does not, and a probe that is still running when they end gets no answer. A sender closed on in that way launches the app again.

A stream belongs to the first sender that starts one, until it ends. A sender refused with `not-owner` tries again: the `STATUS` broadcast with `stream` `null` says when. An owner that shows no picture loses the stream after 12 seconds. Nothing in this protocol lets another sender end a stream that does show a picture: the platform's own stop, from a Cast app or the device's own controls, is the last way out.

When there is no picture, the TV shows the Dish glyph and at most one line: `Starting…`, `Connection lost` (`stalled`, `connection-failed`, `stall-timeout`) or `Couldn't show the screen` (every other failure). A probe shows the glyph alone, and a receiver that cannot start says `Couldn't show the screen`. It speaks English, Bosnian, German, Spanish, French and Brazilian Portuguese, by the device's language. The Cast application state is the same line, or empty.

In `webcodecs-dc` the sender encodes picture and sound itself and sends them on data channels. [Writing a `webcodecs-dc` sender](docs/WEBCODECS_DC.md) has all it needs for that: the channels, the messages byte by byte, the rules it has to keep, and what the receiver asks for `[wire-coordinated]`.

In `webrtc-media`, a sender may open one data channel of each kind itself, `meta` and `audio`, next to the receiver's. A second one of a kind is closed. A sender may also decline the data channel by rejecting the `m=application` section in its answer: picture and sound play all the same. The receiver then has no clock pings, so the end-to-end figures in `STREAM_METRICS` are `null`, `rttMs` is the round trip ICE measured, and only the peer connection, or `frameKeepalive`, tells it that a sender has gone quiet.

After any failure the line stays for 30 seconds so that it can be read, then the receiver closes, whoever is connected. The receiver counts those seconds itself: the sender need not stay connected, and neither a sender that connects or leaves nor a `STREAM_STOP` changes them. Only a `STREAM_START` takes the line's place.

A picture ends, and the receiver closes at once, when:

- the owner sends `STREAM_STOP` or a plain `STOP`, as a PC does when its app closes, when someone stops the picture or takes it over, and when it shuts down;
- the PC's owner disconnects or removes the device that sent the picture, which the PC turns into the same ending;
- the owner disconnects from the Cast device on purpose, also when another sender is still connected;
- someone at the TV leaves the receiver, or another Cast app or the device's own controls stop it.

An owner that vanishes without saying so ends its stream at once with `connection-failed`, and `Connection lost` on the TV. A receiver without a stream closes when its last sender disconnects on purpose, and 30 seconds after the last one vanished, so it is never left running on a shared TV.

## Supported devices

The pages are built for Chrome 90 (both JavaScript and CSS targets), the browser of the Chromecast Ultra and the Chromecast (3rd generation), so they also run on newer Cast devices such as the Chromecast with Google TV. TypeScript's ES standard library is held at ES2021 and the split `tsconfig.app.json` keeps Node.js types out of browser code, while post-Chrome-90 DOM APIs are feature-detected through `ProbeScope` and guarded by ESLint.

On Chromecast with Google TV (4K, Chrome 140), hardware HEVC/H.264/VP9 decoding runs at 60 fps across both `webrtc-media` (including hybrid `dcAudio` for 5.1 surround Opus over `mstg`) and `webcodecs-dc`. Because Chrome on Android TV routes all web audio sinks (WebRTC RTP, `MediaStreamTrackGenerator` and `AudioContext`) through OpenSLES (`2048`-frame callbacks) with an HDMI output floor of roughly `235` to `320 ms`, `videoSyncDelayMs` defaults to `0` to preserve low-latency video while allowing senders to opt into lip-sync delay or route real-time audio to a separate endpoint. On Cast OS devices (Chromecast Ultra and 3rd generation, Chrome 90), WebCodecs is unavailable and WebRTC video decodes in software on a 30 Hz graphics layer, so senders targeting Cast OS devices should prefer Cast Streaming mirroring.

## Development

Requires **Node.js 24+** (see `.nvmrc`), **Python 3.12+**, and **PyYAML** (used by `scripts/security-allowlist.py`) for the repository's verification scripts. The helper-script lint also needs **shellcheck** and the hash-pinned **ruff** and **mypy** from `scripts/requirements-lint.txt`.

```sh
npm ci
npm run hooks:install
npm run check
npx playwright install chromium
npm run test:e2e
```

Run the full local CI suite mirroring GitHub Actions:

```sh
sh scripts/ci-local.sh --allow-missing
```

Start the local Vite development server on port `9000`:

```sh
npm start
```

## Releases

Releases are cut from semantic version tags (`X.Y.Z`) that match an entry in [`CHANGELOG.md`](CHANGELOG.md). Pushing a tag runs [`.github/workflows/release.yml`](.github/workflows/release.yml), which runs the shared TinkerNorth security gates, resolves the tag to an immutable commit SHA, checks the tag against the changelog, runs every check on the version-stamped build, packages `dish-chromecast-<version>.zip` with a verified CycloneDX SBOM and `SHA256SUMS.txt`, runs isolated Playwright Chromium end-to-end verification against the built `dist/` bundle, deploys `dist/` to GitHub Pages and publishes the GitHub Release.

## Documentation

- [Architecture Overview](docs/ARCHITECTURE.md)
- [Writing a `webcodecs-dc` sender](docs/WEBCODECS_DC.md)
- [Changelog](CHANGELOG.md)
- [Contributing Guide](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [Privacy Policy](PRIVACY.md)
- [Third-Party Attributions](THIRD_PARTY.md)
- [Code of Conduct](CODE_OF_CONDUCT.md)
- [License (GPL-2.0-or-later)](LICENSE.md)

## Support TinkerNorth

This receiver is free and open source, with no ads, no paywalls and no tracking. To support its maintenance and other TinkerNorth open-source projects:

- **[GitHub Sponsors](https://github.com/sponsors/TinkerNorth)** (recommended)
- **[Ko-fi](https://ko-fi.com/tinkernorth)**
- **[Buy Me a Coffee](https://buymeacoffee.com/tinkernorth)**
- **[All TinkerNorth support options](https://tinkernorth.com/donate/)**
