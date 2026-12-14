# HD screen playback and congestion

## Where 30 FPS comes from

A 60 Hz desktop can produce 60 fresh pictures per second during motion. A
static desktop can produce very few. Compare the source counter, encoded
frames, decoder output and **distinct visible** frame counters separately.
The RTP capture receipts are rate limited to about one per 40 ms. Counting
receipts as displayed frames gives a misleading rate.

| Path | 2K | Up to 3K |
| --- | --- | --- |
| Maximum picture | 2560 × 1440 | 3072 × 1920 |
| HD UDP with H.264 in the answer | 60 FPS | 60 FPS |
| HD UDP without H.264 in the answer | 30 FPS | 30 FPS |
| UDP encoder ceiling on LAN, Tailscale and P2P | 16 Mbit/s | 20 Mbit/s |
| UDP encoder ceiling on relay | 8 Mbit/s | 9 Mbit/s |
| Adaptive TCP H.264 encoder rates tried | 60, 30, 15 FPS | 60, 30, 15 FPS |

See [quality budgets](../../src/client-protocol/screen-quality.ts),
[HD negotiation](../../src/client-protocol/screen-rtc.ts) and
[sender parameters](../../client/electron/screen-rtc-sender.mjs).
The capture service checks encoder support at the actual size. TCP can
fall to half the initial dimensions on both axes when byte or flight
credit runs out. The 4 Mbit/s Hub route in the lab leaves roughly
425,000 bytes per second for paced TCP video, about 7 KB per picture
at 60 FPS. The higher direct TCP budget requires separate negotiation.

In a 10 s unshaped video sample on the initial PR revision, a 2K
H.264 stream decoded 55.5 FPS but the viewer saw 34.5 FPS. At 3K the
corresponding rates were 60 and 43.2. The viewer measured distinct
source counters at each refresh. WebRTC stats span the interior samples
of each window, so the two rates are diagnostic and have slightly
different endpoints. Hardware encoding and a fast link alone did not
eliminate the gap.

## Source comparisons

These are code observations at pinned revisions. We did not run the
other applications against this test source.

- KuKu Remote separates [requested and effective FPS](https://github.com/kukuvm/kuku-remote/blob/b79ce987abc3030cae05e74395fa36babd8a3707/crate/src/server.rs#L13504-L13533).
  Manual requests reach 144. Preset caps and dynamic feedback can lower
  this substantially. Its [bitrate controller](https://github.com/kukuvm/kuku-remote/blob/b79ce987abc3030cae05e74395fa36babd8a3707/crate/src/server.rs#L13660-L13780)
  accounts for the route and short edge. For example, Ultra with a
  manually selected 1400–1999 pixel height starts from a 24–60 Mbit/s
  LAN range. At the [macOS capture boundary](https://github.com/kukuvm/kuku-remote/blob/b79ce987abc3030cae05e74395fa36babd8a3707/src-tauri/src/macos_capture.m#L221-L249)
  it sets ScreenCaptureKit cadence and asks VideoToolbox for a half-second
  burst limit at 1.35 times the target rate. It [avoids most RGBA copies](https://github.com/kukuvm/kuku-remote/blob/b79ce987abc3030cae05e74395fa36babd8a3707/src-tauri/src/macos_capture.m#L995-L1014)
  when hardware encoding succeeds. Its [viewer](https://github.com/kukuvm/kuku-remote/blob/b79ce987abc3030cae05e74395fa36babd8a3707/src/App.tsx#L7996-L8025)
  closes an obsolete pending picture and either draws immediately or
  schedules the latest one for refresh. Its [custom UDP implementation](https://github.com/kukuvm/kuku-remote/blob/b79ce987abc3030cae05e74395fa36babd8a3707/crate/src/udp_fast.rs#L50-L117)
  can suppress parity when the path is clean.
- [Moonlight Qt](https://github.com/moonlight-stream/moonlight-qt/blob/c8b3e89113a08457ca3ec0d17a8dbc822f3d581e/app/streaming/video/ffmpeg-renderers/pacer/pacer.cpp#L237-L289)
  examines recent queue depth and drops surplus pictures before the
  next display deadline. [Sunshine](https://github.com/LizardByte/Sunshine/blob/0ed8e057611873a73e74a2e8653c4405a074b518/src/stream.cpp#L1854-L1937)
  paces groups of packets within a frame and generates recovery data.
  [Moonlight's receiver](https://github.com/moonlight-stream/moonlight-common-c/blob/268247a0165e806bfd842b4adb2442b269213e04/src/RtpVideoQueue.c)
  handles packet recovery separately from display pacing.
- [RustDesk](https://github.com/rustdesk/rustdesk/blob/db75331268219adedc271704aab150f109ed751c/src/server/video_qos.rs#L95-L171)
  waits for repeated congestion signals under ordinary conditions, gives
  bitrate reduction a chance to work, and monitors whether restored FPS
  immediately causes another backlog.

## Changes in TaroBird

The desktop sender already passes GPU frame handles to WebRTC at matching
dimensions. Chromium owns the UDP encoder, packet pacing and retransmission.
A second custom packet recovery protocol would duplicate that work and
require a wire change. The changes here stay at the boundaries the App
controls.

1. **Presentation.** Keep the direct video overlay until the route and
   first frame are confirmed. Two consecutive 450–1000 ms windows must
   each decode at least 40 FPS and paint more than zero but less than
   55 FPS and 85% of decoded frames. On a supported runtime the
   [frame pacer](../../client/src/screen-frame-pacer.ts) then reads the
   decoded track. It paints a free refresh immediately and keeps just
   the latest spare picture between refreshes. A canvas copy can cost
   GPU time and up to another display interval in normal operation.
   Missing RTP metadata, an unavailable processor or a reader stall
   with advancing video callbacks returns rendering to the video element.
   A superseded frame is closed without a receipt. The original route,
   timestamp, generation, geometry and control checks still apply.
2. **Congestion.** A LAN address can hide a slow link. A pinned estimate
   permits quick hardware bursts but can sustain a retransmission storm.
   The sender samples local counters during motion and relinquishes the
   pin after two consecutive intervals dominated by retries at or above
   the encoder budget. A clean keyframe burst alone cannot trigger this.
   Other routes retain standard WebRTC adaptation. TCP preserves credit
   for resize keyframes and applies temporary quantizer pressure to
   oversized deltas at the last size. This trades some motion detail for
   fewer long waits.
3. **Recovery.** Hold only the latest direct picture metadata while
   waiting for ICE statistics. Positive verification and its matching
   stamp are both required. If fresh stamps continue without painting for
   three seconds, fall back to TCP. Preserve the capture track's timestamp
   on generator writes. Chromium retains the OS capture time on a cloned
   picture and uses the supplied timestamp on a canvas picture. Replacing
   the latter with page uptime can make a keepalive appear days older
   than the previous picture. A persistent backwards clock jump in the
   hardware timestamp proof also retires the peer. A single late
   sample, duplicates and normal RTP wrap are tolerated. Restarting TCP
   resets the resize cooldown so a previous session timer cannot send a
   new size inside the Hub's 1.5 s exclusion window.

## Reproducing the lab

Use Node 24 with the project dependencies, an isolated lab directory and
an Electron binary. Repeat with `QUALITY=qhd` and `QUALITY=sharp`.
The following shell variables designate a scratch directory, the executable
and a local non-loopback interface address. Keep the generated logs local.

```sh
node --import tsx client/electron/tests/screen-lan-bench.mjs \
  --lab "$LAB" --electron "$ELECTRON" --quality "$QUALITY" \
  --target-app-trials --bind 127.0.0.1 --local-viewer headless \
  --plan '{"rounds":1,"transports":["udp","tcp"],"scenarios":[{"name":"static","seconds":2,"settleMs":250},{"name":"video","seconds":10,"settleMs":0},{"name":"scroll","seconds":6,"settleMs":0}]}'

node --import tsx client/electron/tests/screen-lan-bench.mjs \
  --lab "$LAB" --electron "$ELECTRON" --quality "$QUALITY" \
  --target-app-trials --bind 127.0.0.1 --local-viewer headless \
  --shape-kbps 8000 --shape-queue-ms 100 --local-shape-ip "$LOCAL_IPV4" \
  --plan '{"rounds":1,"transports":["udp"],"scenarios":[{"name":"static","seconds":3,"settleMs":250},{"name":"video","seconds":15,"settleMs":0},{"name":"scroll","seconds":5,"settleMs":0}]}'
```

The local shaper keeps the page and isolated Hub on loopback. Only the
UDP shaper uses the selected interface and accepts datagrams from that
address. Check that each UDP run actually connected, then examine
`presentedFps`, first-second `series[0].frames`, `stalls100`,
`glassLatencyMs`, final dimensions and the sender's minimum frame size.
Intervals between fresh pictures exclude the wait before the first
motion frame. A lower count of visible pictures in the first second
can reveal a freeze that is missing from the interval count. A static
screen and repeated counters do not count as fresh motion.

## Delayed control messages

For a separate relay test, add 120 ms of delay only to frame metadata
after the initial picture and control checks. The fixture checks for
progress in both decoded and confirmed frames every second, then interrupts
the media path and checks same-session TCP fallback. Repeat at both sizes.

```sh
node --import tsx client/electron/tests/screen-udp.smoke.mjs \
  --lab "$LAB" --electron "$ELECTRON" --quality "$QUALITY" \
  --mode relay --direct-video --interaction --sustain-seconds 8 --delay-stamps
```

Matching only the latest frame failed this check while ICE remained
connected and video kept decoding. The receiver now matches recent
successful paints by exact timestamp. The history is bounded by attempt,
age and count. It contains no pixels and does not extend the Host's
control freshness window.
