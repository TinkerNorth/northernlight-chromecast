# Writing a `webcodecs-dc` sender

In `webcodecs-dc` a sender encodes the picture and the sound itself and sends them as messages on WebRTC data channels. The receiver hands them to the device's decoders as they come. There is no jitter buffer: a frame is on the TV as soon as it is decoded, and nothing covers up one that is missing.

This page has everything such a sender needs besides the [Custom Cast protocol](../README.md#custom-cast-protocol), which starts and ends a stream. No Dish app sends this mode yet. A rule marked `[wire-coordinated]` is one the receiver relies on. `src/__tests__/webcodecsDcPage.test.ts` holds the tables and the example against the receiver's own code.

## Start

Send `STREAM_START` with `mode` `webcodecs-dc`. A field left out has its default.

| Field              | Default     | In this mode                                                                                                                |
| ------------------ | ----------- | --------------------------------------------------------------------------------------------------------------------------- |
| `frameKeepalive`   | `false`     | Always send `true`: [a still picture](#a-still-picture) needs it                                                            |
| `unorderedVideo`   | `false`     | `true` opens `video-u`, a second video channel                                                                              |
| `audio`            | `false`     | `true` opens `audio`                                                                                                        |
| `render`           | `auto`      | How the picture is drawn: `mstg`, `webgl2`, `webgpu`, `2d`, or `auto` for the first of `mstg`, `webgl2` and `2d` that works |
| `audioRender`      | `auto`      | How the sound is played: `mstg`, `webaudio`, or `auto` for the first of the two that works                                  |
| `present`          | `immediate` | When a picture is drawn: `immediate` as soon as it is decoded, `raf` with the next refresh of the screen                    |
| `videoSyncDelayMs` | `0`         | Shows each picture this many milliseconds after its `hostDrawMs`, for sound that takes longer                               |
| `overlay`          | `off`       | Shows figures over the picture: `intro` for a few seconds, `pinned` all the time                                            |
| `captureStrategy`  | `null`      | Optional sender capture mode (`virtual` or `mirror`) surfaced in `STATUS` and the HUD                                       |
| `dcAudio`          | `false`     | Nothing: it belongs to `webrtc-media`                                                                                       |
| `hintMs`           | `null`      | Nothing: it belongs to `webrtc-media`                                                                                       |

The SDP of `STREAM_OFFER` has one `m=application` section and nothing else. Answer it with `STREAM_ANSWER`, exchange `STREAM_ICE`, and wait until the channels are open and the first ping has come on `clock`. The first frame is a keyframe, and it has to be on the screen within 12 seconds of `STREAM_START`.

Do wait for that ping. What a sender sends in the moment a channel opens arrives, but Chromium can go on counting it in the `bufferedAmount` of that channel until the next message goes out on it. A sender that keeps the first of its [duties](#duties) would wait for that and never send again.

## Channels

The receiver opens the channels before it makes its offer, so nothing is negotiated twice. A sender gets each in a `datachannel` event and tells them apart by their label.

| Label     | Opened                | Options                                  | Carries                                        |
| --------- | --------------------- | ---------------------------------------- | ---------------------------------------------- |
| `video`   | Always                | `ordered: true`                          | DHWC: descriptions, keyframes and deltas       |
| `video-u` | With `unorderedVideo` | `ordered: true`, `maxPacketLifeTime: 80` | DHWC: deltas only                              |
| `clock`   | Always                | `ordered: false`, `maxRetransmits: 0`    | DHPP: the receiver's pings, the sender's pongs |
| `audio`   | With `audio`          | `ordered: false`, `maxRetransmits: 0`    | DHWA: sound, and descriptions of it            |

- **`video` loses nothing.** What gets lost on the way is sent again until it arrives, and all that comes after it waits. A sender can do with this channel alone.
- **`video-u` gives up after 80 ms.** A delta that is later than that is of no use, and here it does not hold up the ones after it. The channel keeps their order, because a delta is decoded against the one before it and would have to wait for it in any case. The `u` and the name `unorderedVideo` are history: they date from when this channel kept no order and sent nothing twice, and a name on the wire stays.
- **`clock` and `audio` send nothing twice.** A ping that was held up measures the wrong time, and sound that comes late is not played.

What goes where `[wire-coordinated]`:

- **Descriptions and keyframes go on `video`. `video-u` carries deltas only.** `video-u` throws away whatever has not left after 80 ms, and that includes what still waits in the sender's own queue. A keyframe that the link needs longer for would never arrive whole, however often the receiver asks for it.
- **A delta that the link needs longer than 80 ms for goes on `video`, too.** That is 300 kB at 30 Mbit/s and 1 MB at 100 Mbit/s: a change of scene. On `video-u` its end is thrown away, and the picture stands still until the next keyframe. A frame of which something still waits in the `bufferedAmount` of `video-u` after 80 ms is lost: send a keyframe next, without waiting to be asked.

Nothing keeps the order between the two channels. The receiver holds a delta back while an older frame is still arriving, but it does not wait for a frame of which nothing has come yet: the picture then stands still until the next keyframe. A sender that keeps the first of its [duties](#duties) begins a frame only when the one before it has left, so this takes a lost packet at that very moment.

A sender may also open one channel of each label itself. The receiver then listens to its own and to the sender's, and closes any further one. With two `video` channels, send all descriptions and keyframes on the same one: on two they overtake each other, and a keyframe is decoded with the description of another. A video channel that keeps no order, or has a limit on what it sends again, counts as one that can lose a frame.

## Messages

Every number is little-endian. Every time is in milliseconds, and all but `clientT0Ms` are on one clock of the sender's, the same for all three kinds of message. It never goes back, and where it starts does not matter.

Every message is binary. The receiver ignores one that breaks a rule below and tells nobody: a chunk of a frame that it ignores is a chunk that was lost.

### DHWC, the picture

A frame is cut into chunks, and each message is one chunk: a header, then its part of the frame.

| Byte | Field        | Type   | Value                                                               |
| ---- | ------------ | ------ | ------------------------------------------------------------------- |
| 0    | `magic`      | 4 × u8 | `44 48 57 43`, "DHWC"                                               |
| 4    | `codec`      | u8     | 1 to 5, see [Picture codecs](#picture-codecs)                       |
| 5    | `flags`      | u8     | `0x01` for a keyframe, `0x02` for a description, `0x00` for a delta |
| 6    | `chunkIdx`   | u8     | The chunk's place in its frame, from 0                              |
| 7    | `chunkCount` | u8     | 1 to 255 chunks in this frame                                       |
| 8    | `frameId`    | u32    | The frame's [number](#numbers)                                      |
| 12   | `payloadLen` | u32    | How many bytes of the frame follow                                  |
| 16   | `hostDrawMs` | f64    | When the sender drew the picture                                    |
| 24   | `payload`    | bytes  | The chunk's part of the frame                                       |

- **Ignored:** a text, a message shorter than its header, another `magic`, a `chunkCount` of 0, a `chunkIdx` not below `chunkCount`, a `payloadLen` larger than what follows, a `hostDrawMs` that is not finite. So is a chunk that came before, and one with another `chunkCount` than the first chunk of its frame.
- **Not read:** what comes after the payload.
- **The same in every chunk of a frame:** everything but `chunkIdx` and `payloadLen`.
- **How large:** 16,384 bytes at most, which leaves 16,360 for the payload. The channels share one connection, and while one message is on its way the others wait ([RFC 8831, section 6.6](https://www.rfc-editor.org/rfc/rfc8831#section-6.6)). 255 such chunks make a frame of 4,171,800 bytes. The receiver does take larger messages, up to the `a=max-message-size` of its offer.

### Picture codecs

| `codec` | Name          | A frame is                                                             | Description |
| ------- | ------------- | ---------------------------------------------------------------------- | ----------- |
| 1       | `h264_annexb` | H.264 with start codes (Annex B), the parameter sets in every keyframe | None        |
| 2       | `h264_avcc`   | H.264 with lengths, as in an MP4 file                                  | `avcC`      |
| 3       | `vp9`         | VP9                                                                    | None        |
| 4       | `hevc_annexb` | HEVC with start codes (Annex B), the parameter sets in every keyframe  | None        |
| 5       | `hevc_avcc`   | HEVC with lengths, as in an MP4 file                                   | `hvcC`      |

`PROBE` tells which of them a device decodes, under `webCodecs`. A frame in any other codec, or in one that this device cannot decode, ends the stream with `unsupported`.

A description is the configuration record of an MP4 file, from its first byte to its last. One that is the same as before changes nothing, so a sender may send it ahead of every keyframe.

### DHPP, the clock

| Byte | Field        | Type   | Value                                                    |
| ---- | ------------ | ------ | -------------------------------------------------------- |
| 0    | `magic`      | 4 × u8 | `44 48 50 50`, "DHPP"                                    |
| 4    | `kind`       | u8     | 1 for a ping, 2 for a pong                               |
| 5    | `reserved`   | 3 × u8 | 0, not read                                              |
| 8    | `seq`        | u32    | The number of the ping, from 1                           |
| 12   | `reserved`   | 4 × u8 | 0, not read                                              |
| 16   | `clientT0Ms` | f64    | When the receiver sent the ping, on the receiver's clock |
| 24   | `hostNowMs`  | f64    | 0 in a ping; in a pong the time on the sender's clock    |

The receiver sends 16 pings when the channel opens, 25 ms apart, and one every second from then on. A pong is the ping sent back, with `kind` 2 and the sender's time in `hostNowMs`. The quickest of the last 16 answers tells the receiver what the sender's clock says.

- **Ignored:** a text, a message shorter than 32 bytes, another `magic`, another `kind`, a time that is not finite, and a ping from the sender.
- **Not read:** what comes after the 32 bytes.

### DHWA, the sound

Each message is one packet of the codec, whole: a header, then the packet.

| Byte | Field           | Type   | Value                                                                                     |
| ---- | --------------- | ------ | ----------------------------------------------------------------------------------------- |
| 0    | `magic`         | 4 × u8 | `44 48 57 41`, "DHWA"                                                                     |
| 4    | `codec`         | u8     | 1 to 2, see [Sound codecs](#sound-codecs)                                                 |
| 5    | `flags`         | u8     | `0x01` for a packet that decodes by itself, as they all do here, `0x02` for a description |
| 6    | `channels`      | u8     | 2 or 6 channels                                                                           |
| 7    | `reserved`      | u8     | 0, not read                                                                               |
| 8    | `sampleRate`    | u16    | 8,000 to 48,000 samples a second                                                          |
| 10   | `payloadLen`    | u16    | How many bytes follow                                                                     |
| 12   | `frameId`       | u32    | The packet's [number](#numbers), on a count of its own                                    |
| 16   | `hostCaptureMs` | f64    | When the sender recorded the start of the packet                                          |
| 24   | `payload`       | bytes  | The packet                                                                                |

- **Ignored:** a text, a message shorter than its header, another `magic`, another number of `channels`, a `sampleRate` outside its limits, a `payloadLen` larger than what follows, a `hostCaptureMs` that is not finite.
- **Not read:** what comes after the payload.
- **Not played:** a packet whose number is not newer than that of the last one, and one that arrives more than 120 ms after its `hostCaptureMs`. The receiver knows the second only of a sender that answers its pings.

### Sound codecs

| `codec` | Name   | Without a description it is taken for                                                                                |
| ------- | ------ | -------------------------------------------------------------------------------------------------------------------- |
| 1       | `opus` | Stereo, or with 6 channels mapping family 1 of RFC 7845: 4 streams, 2 of them coupled, in the order 0, 4, 1, 2, 3, 5 |
| 2       | `aac`  | AAC-LC, with or without ADTS headers                                                                                 |

Any other layout needs a description: an `OpusHead`, or for AAC an `AudioSpecificConfig`. It has the `codec`, `channels` and `sampleRate` of the packets it is for and goes ahead of them. This channel can lose it, so send it again once a second: one that is the same as before changes nothing.

A codec that is not in the table, or that this device cannot decode, leaves the TV without sound, and `audioError` says why. The picture goes on.

## Numbers

`[wire-coordinated]`

- **Frames are numbered one by one in the order in which they are decoded, over `video` and `video-u` together.** A frame gets its number when it is encoded. A gap is a lost frame to the receiver, and the picture stands still until the next keyframe. A frame that was encoded and then not sent leaves a gap, too, and it should: the next one was predicted from it.
- **After 4,294,967,295 comes 0.** The first number may be any.
- **Numbers never start again within a session**, not with a new encoder either. While the picture goes on, the receiver ignores a frame whose number is up to 1,000 behind the newest. The picture would stand still until the new numbers have passed the old ones, and be wrong from there to the next keyframe.
- **A description goes ahead of its keyframe and has the same number.** It uses up none of its own.
- **Sound packets are numbered in the same way, on a count of their own.** If it starts again, there is no sound until the new numbers have passed the old ones. The number of a description is not read.

## Duties

`[wire-coordinated]`

An honest sender can keep each of these on any network. After each stands what a person sees when it is not kept.

- **Encode no new frame while an older one still waits in the `bufferedAmount` of `video` or `video-u`.** Predict the next frame from the last one that was sent. A frame that is left out costs nothing: the next one shows a newer picture. _Not kept:_ every frame queues behind the ones before it, and the picture is as old as the queue is long. Behind a keyframe that takes long to send, so many frames pile up that the receiver gives up on them and asks for another keyframe, which takes as long: after one lost packet the picture can stand still for good and jump from one keyframe to the next.
- **Answer `STREAM_KEYFRAME` with a keyframe as the very next frame, unless [it is answered already](#what-the-receiver-asks-for).** _Not kept:_ without an answer the picture stands still, and the stream ends after 20 seconds. With one answer too many it stops again behind a picture that had just come back, for as long as another keyframe takes.
- **After `decoder-backlog`, send fewer frames a second from then on.** The decoder of this TV is slower than the stream. _Not kept:_ the picture falls behind for a second, jumps ahead, and does it all over again for as long as the stream lasts.
- **Finish every frame that you begin on `video`.** Nothing on this channel is given up for being late. _Not kept:_ the picture stands still until 32 more frames have come and a keyframe after them.
- **Send a codec's description ahead of the first keyframe and of every keyframe it changes with.** _Not kept:_ without one there is no picture, and the stream ends 12 seconds after its start. With an old one the picture is wrong or stands still.
- **Answer every ping at once.** _Not kept:_ the receiver does not know the sender's clock, so sound that is late is played late, `videoSyncDelayMs` counts from when a picture is decoded, and every figure from one end to the other is `null`.

## A still picture

The receiver sees that a frame is lost by the gap before the next one. When the screen stops changing there is no next one. If the last frame before that is lost on `video-u`, what changed last is missing on the TV for as long as the picture stands still: the letter that was typed, the menu that was closed `[wire-coordinated]`.

- **Send `frameKeepalive` `true`**, which this mode should always have. It promises at least one new frame a second, also when nothing has changed, so a loss shows within a second. A frame that has to wait for the link does not break the promise. The receiver holds the sender to it with 5 seconds: without a new picture for so long the stream is `stalled`, and 15 seconds later it ends with `stall-timeout`. That is also how it tells a picture that stands still from a sender that has stopped.
- **Without that promise, send the same picture once more 100 ms after the last change**, as a frame with a number of its own. By then `video-u` has given up on the one before it.

## What the receiver asks for

`STREAM_KEYFRAME` (`sessionId`, `reason`, `frameId`) says that no delta can be decoded until a keyframe comes. The TV shows the last good picture meanwhile.

| `reason`             | What happened                                                                                               | What it says about the sender                                                |
| -------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `missing-keyframe`   | There is a gap in the numbers, a delta came before any keyframe, or the decoder could not be set up in time | As a rule nothing: packets get lost                                          |
| `reassembly-timeout` | A part of a frame came on a channel that can lose messages, and no more of it for 80 ms                     | Nothing, unless it comes with every change of scene: those go on `video`     |
| `incomplete-frame`   | 32 frames waited for one that did not come whole                                                            | It does not wait for older frames to leave, or did not finish one on `video` |
| `decoder-error`      | The decoder failed, or refused a frame                                                                      | If it comes again and again, a frame, a description or a number is wrong     |
| `decoder-backlog`    | Three or more frames waited for the decoder for a whole second, or 32 at once                               | It sends more frames a second than this TV decodes                           |

- **How often:** at once, and then about every 250 ms until a keyframe begins to arrive. While its chunks keep coming nothing is asked for. If none comes for 250 ms, the receiver asks again.
- **`frameId`** is the newest frame that could not be shown, or `null` when it is no single one.
- **Which one is answered already:** one whose `frameId` is older than the last keyframe, and any that comes while a keyframe still waits in the `bufferedAmount` of `video`. Ignore it, and its `reason` with it. Every other one needs a keyframe, the ones with `null` too.

## What the receiver measures

`STREAM_METRICS` answers `STREAM_STATS`. In this mode its `metrics` are these. Times are in milliseconds, P50 is the median and P95 the 95th percentile of the last 256 frames or packets. A figure that is not known is `null`, and without an answered ping none that begins at the sender is.

| Figure                                       | What it is                                                                             |
| -------------------------------------------- | -------------------------------------------------------------------------------------- |
| `arrivalE2eP50Ms`                            | From `hostDrawMs` until the frame has arrived whole                                    |
| `decodeP50Ms`, `decodeP95Ms`                 | From when the decoder gets it until it is decoded, its wait there included             |
| `drawP50Ms`, `drawP95Ms`                     | How long drawing it takes                                                              |
| `presentE2eP50Ms`, `presentE2eP95Ms`         | From `hostDrawMs` until it is drawn                                                    |
| `rttMs`                                      | The quickest of the last 16 pings, there and back                                      |
| `fps`, `rafFps`                              | Pictures decoded a second, and refreshes of the screen a second                        |
| `framesDecoded`, `framesDropped`             | Pictures decoded, and frames that came, whole or in part, and were not shown           |
| `keyframeRequests`                           | How many times `STREAM_KEYFRAME` was sent                                              |
| `qMax`                                       | The most frames that ever waited in the decoder                                        |
| `codec`, `frameWidth`, `frameHeight`         | What is decoded, with the name from [Picture codecs](#picture-codecs)                  |
| `render`, `present`, `unorderedVideo`        | How it is drawn, and what `STREAM_START` asked for                                     |
| `webgpuAdapter`                              | The device's WebGPU adapter                                                            |
| `videoPlaybackTotal`, `videoPlaybackDropped` | What the video element counts with `render` `mstg`                                     |
| `channelsRefused`                            | Channels of the sender's that were closed, because there was one of that label already |
| `audioCodec`, `audioChannels`, `audioRender` | What is played, and how                                                                |
| `audioFramesDecoded`, `audioFramesDropped`   | Packets decoded, and packets that came and were not played                             |
| `audioArrivalE2eP50Ms`, `audioDecodeP50Ms`   | From `hostCaptureMs` until the packet has arrived, and how long decoding it takes      |
| `audioOutputLatencyMs`                       | What the device says its sound output adds                                             |
| `audioError`                                 | Why there is no sound, or `null`                                                       |

A `decodeP95Ms` that keeps growing is a decoder that falls behind.

## An example

This is a whole stream, and Chrome plays it: a green picture of 64 by 64 pixels in H.264 with lengths, shown twice. Each line is one field, or a piece of the payload. The keyframe would fit into one chunk and is cut in two to show how.

The description, on `video`:

```text
44 48 57 43              magic
02                       codec 2
02                       flags 2
00                       chunkIdx 0
01                       chunkCount 1
2c 01 00 00              frameId 300
28 00 00 00              payloadLen 40
00 00 00 00 00 40 8f 40  hostDrawMs 1000
01 42 c0 0a ff e1 00 17  payload: an avcC
67 42 c0 0a a6 11 10 9b
01 10 00 00 03 00 10 00
00 07 88 f1 22 61 18 01
00 06 68 c8 42 0f 2c 80
```

Its keyframe, on `video`, in two chunks:

```text
44 48 57 43              magic
02                       codec 2
01                       flags 1
00                       chunkIdx 0
02                       chunkCount 2
2c 01 00 00              frameId 300
14 00 00 00              payloadLen 20
00 00 00 00 00 40 8f 40  hostDrawMs 1000
00 00 00 20 65 88 82 02  payload: the first 20 of 36 bytes
5e 23 14 00 04 db 63 80
00 8a bc 70
```

```text
44 48 57 43              magic
02                       codec 2
01                       flags 1
01                       chunkIdx 1
02                       chunkCount 2
2c 01 00 00              frameId 300
10 00 00 00              payloadLen 16
00 00 00 00 00 40 8f 40  hostDrawMs 1000
00 11 e9 93 93 93 ae ba  payload: the other 16 bytes
eb ae ba eb ae ba eb c0
```

The delta after it, on `video-u` or `video`:

```text
44 48 57 43              magic
02                       codec 2
00                       flags 0
00                       chunkIdx 0
01                       chunkCount 1
2d 01 00 00              frameId 301
0a 00 00 00              payloadLen 10
00 00 00 00 00 c4 8f 40  hostDrawMs 1016.5
00 00 00 06 41 9a 1c 05  payload
3c 23
```

A ping of the receiver's, on `clock`:

```text
44 48 50 50              magic
01                       kind 1
00 00 00                 reserved
01 00 00 00              seq 1
00 00 00 00              reserved
00 00 00 00 00 40 6f 40  clientT0Ms 250
00 00 00 00 00 00 00 00  hostNowMs 0
```

And its pong, on `clock`, from a sender whose clock says 1020:

```text
44 48 50 50              magic
02                       kind 2
00 00 00                 reserved
01 00 00 00              seq 1
00 00 00 00              reserved
00 00 00 00 00 40 6f 40  clientT0Ms 250
00 00 00 00 00 e0 8f 40  hostNowMs 1020
```
