# riff-engine

Audio engine of Riff: decoding, DSP, WASAPI output (shared / exclusive bit-perfect), gapless,
crossfade, viz, waveform peaks. The Tauri glue talks only to `Player` (see `src/player.rs`).

## Threads

```
 app / Tauri ──Player (Clone+Send+Sync, non-blocking)──▶ riff-engine  (controller: all state, device lifecycle)
                                                          │  DecCmd                     ▲ DecMsg (spliced / errors)
                                                          ▼                             │
                                                       riff-decoder ──f32 ring + markers (rtrb SPSC, ~1 s)──▶ output thread
                                                       (decode, resample,                                   (riff-wasapi: MMCSS "Pro Audio",
                                                        gapless splice,      riff-engine ──OutCmd (rtrb)──▶   event driven; or riff-null-out)
                                                        crossfade)                                           Renderer: DSP + heard position
                                                                                                                 │ AudioEvent (bounded, try_send)
                                                       riff-viz ◀──post-DSP L/R ring (only while enabled)───────┘ + heard-position atomics
```

- **Controller** (`player.rs`): queue/context/shuffle/repeat logic, opens/closes the device, decides
  what comes next and announces it to the decoder (`SetNext`). Track changes, queue pops, context
  index and `TrackStarted` happen when a boundary is *heard* (renderer `Heard` event).
- **Decoder thread** (`decoder_thread.rs`): owns decoders + `StreamProcessor` (channel map + rubato
  resampler). Produces samples already in device format. Above-normal priority (survives library
  scans / loudness analysis on all cores); sleeps on its command channel when there is no stream.
- **Opener threads** (`opener.rs`, `riff-opener`, one short-lived thread per open): every
  `open_decoder` the player needs. Neither the controller nor the decoder thread ever opens a
  source — see «Opening sources».
- **Output thread** (`output/wasapi.rs`, `output/null.rs`) runs the `Renderer` (`render.rs`): no
  allocation, no IO, no logging, no blocking; FTZ/DAZ set (no denormal slow path in silence). Pulls
  the ring, applies DSP, converts/dithers to the device format. (The one lock on that path is
  crossbeam's waker mutex inside `events.try_send`, a few times per track.)
- **Viz thread** (`viz.rs`): 60 Hz FFT/levels + onset strength (the UI beat pulse's input) of what is
  being heard: the renderer publishes the viz-stream frame audible after each write (`Shared::viz_clock`),
  the thread extrapolates it and analyzes windows ending 20 ms past it (`LOOKAHEAD_S`, inside the device
  queue). Zero cost when disabled.

## Opening sources (never on a time-critical thread)

`open_decoder` blocks: a disk that has spun down, a network share, an `ffprobe` + `ffmpeg` spawn
(WavPack, DSD …), a Spotify stream. Measured with a decoder that takes 2 s to open while another
track plays: on the producer thread → 1 underrun, 1006 ms of silence in the *current* track (1 s
ring); now → 0 underruns, splice still sample-exact (`slow_next_open_does_not_starve_the_current_track`).

- **Next track**: requested from the opener ~15 s (+ crossfade length) before the end; the result
  comes back as `DecCmd::Opened` while the current track keeps flowing. If the track ends first the
  decoder thread waits (it stays responsive); after 20 s the open counts as failed → error, the
  track after it is announced. A crossfade whose incoming decoder is late starts late (shorter).
- **User-initiated start** (`play_context`, `next`, `prev`, `play` …): `PlayerState` switches to the
  new track at once with `status = Playing`, `loading = true` and a standing position; the old audio
  fades out (5 ms). Pause / seek / stop / next are handled immediately — a newer start supersedes
  the pending open (its result is dropped when it arrives), pause keeps the track selected, seek
  moves the start position. 15 s without a result → error (`Network` for a remote source).
  `Player::sync()` waits for the pending open; `is_responsive()` does not.
- **Skipping**: a failed local file is skipped as before. A *remote* (scheme) source failing twice
  in a row, or two timeouts in a row, park the player on that track (paused, position kept) —
  a dead network must not burn through the queue. A network-class error in the middle of a
  stream (`io::ErrorKind::TimedOut`, connection errors — `decode::source_error_kind`) ends the
  stream there; when the buffered audio has played out the player pauses at that position and
  retries (3 / 6 / 9 s), instead of advancing.
- **A saturated opener is nobody's fault.** At most 16 opens run at once (`opener::MAX_IN_FLIGHT`;
  a hung open keeps its thread until the OS gives up). When the disk stops answering for a few
  seconds while `next` is pressed again and again, those 16 are opens of tracks that were skipped
  past long ago, and the open the user is waiting for is turned away (`OpenerBusy`). It is then
  simply asked again every 40 ms — by the controller for the current track (which stays
  `loading`), by the decoder thread for the next track and for a seek that needs a reopen — until
  the normal open time-out. No error, no skip, no pause: before round 4 this parked the player
  *paused* on the 17th track (seen once in the E2E album-shuffle walk) and ended playback at the
  next track boundary (`walk_tests.rs`: `a_burst_of_next_during_a_disk_stall_does_not_pause`,
  `a_saturated_opener_does_not_end_playback_at_the_track_boundary`).
- `ffprobe` / `ffmpeg -i` are killed after 10 s; an `ffmpeg` that stops producing for 20 s is killed
  by a watchdog (its reader then gets a timeout instead of blocking forever).
- `TrackStarted` fires once per *play*: resuming a restored session mid-track, recovering from a
  device fault or reopening the output does not count again (a play from 0 after a stop does).
- `last_error` is cleared by the next user action that starts playback (play/next/prev/context).

## Buffers & markers (`pipeline.rs`)

Ring of interleaved f32 at the device rate/channels: 1 s, 2 s for devices at ≥ 88.2 kHz (the K11's
192 kHz shared format, DSD at 176.4 kHz — every second of audio costs 4× the decode / resample
work there). A parallel marker queue carries `Start{seq, start_sec, rg, corr}` / `Eos{seq}` at
absolute sample indices. Seek / new track = new *epoch*: the renderer fades out (5 ms), discards
everything before the new epoch's `Start` marker, fades in. The decoder holds the first samples of
a new epoch back until the renderer has done that (the ring is full of the old epoch when a seek
arrives; samples squeezed into the free sliver used to be played and then run dry — a 10–20 ms
hole right after every seek). `Player::underruns()` → (events, frames of silence): the ring running
dry in the middle of a stream (end of stream / pause / seek excluded). `Player::render_stats()` →
device-callback timing of the open stream (period count, p50 / p99 / max time on the audio thread,
longest wake-up gap, buffer / period / latency) — a few relaxed atomics on the WASAPI thread.

Heard position: the renderer records how many audio frames each device write contained; with the
device queue length (WASAPI padding) it maps "frame playing now" → track + second. Published as one
consistent snapshot (sequence lock over the atomics); `Player::state()` reads it (UI interpolates
from `position` + `positionAt`). The track change is reported within one device period of the
audible boundary (never early); with a crossfade the next track is current from the *start* of the
fade, i.e. `crossfadeMs` before the end of the outgoing track. (A fresh start — play, seek, skip —
reports `TrackStarted` when its first frame is handed to the device, one device buffer ≈ 20–40 ms
before it is audible; the position itself stands still until then.)

## Gapless

The controller always pre-announces the next item. At the end of the current range the decoder:
1. same file, next CUE range starts where this ends → keeps the **same decoder** (`set_end`) — sample exact;
2. same source format → keeps the resampler/processor → seamless splice, `Start` marker at the exact frame;
3. shared mode, other rate → flushes the resampler tail, new processor — continuous;
4. exclusive mode needing another device rate, or `gapless=false` → `Eos`; controller reopens the
   device at the new rate and starts the next track fresh (small gap).

Crossfade (`crossfadeMs > 0`, tracks of different albums): last N ms mixed equal-power, split at
the exact frame. The next decoder is pre-opened ~15 s before the end.

## Errors, panics, liveness

- `PlayerEvent::Error(PlayerError { kind, track_id, path, message, detail })`: `message` is short,
  Russian and never contains a path («Не удалось открыть: файл не найден»); `detail` is the English
  cause chain for the log. `PlayerState` mirrors it: `lastError` (= message), `lastErrorKind`
  (`fileNotFound | unsupported | decode | deviceBusy | deviceLost | deviceFormat | network | other`),
  `lastErrorTrackId`, `lastErrorPath`; all four clear on the next user action that starts playback.
  Decoders classify through `decode::SourceError` / `source_error_kind` (other crates' scheme
  decoders can attach `SourceError::new(SourceErrorKind::Network, …)`).
- A panic while the controller handles a command / event is caught: output closed, everything in
  flight dropped, queue / context / settings / current track kept, paused at the heard position,
  `Error` («Внутренняя ошибка плеера …») — the transport keeps working. The app's event sink and
  resolver run on the engine thread: a panic inside them is logged and ignored (a resolver panic =
  "track not found"). The decoder thread restarts with a clean state after a panic and the player
  pauses; a panic on the output thread is reported like a device fault (paused, retried).
- `Player::is_alive()`: the engine thread is running (false only after `shutdown()` / drop or ten
  panics within ten seconds). `Player::is_responsive(timeout)`: it answers (detects a blocked
  resolver / sink). A dead engine ignores commands: build a new `Player` and `restore` the state.
- `Player::shutdown()`: fade out (no cut waveform), release the device, end the threads.
- The device is never closed in the middle of audible audio: stop, a manual skip to a track with
  another sample rate (exclusive), a device / mode change first fade out (5 ms) and wait 70 ms for
  the tail to leave the device buffer. Nothing audible (paused, natural track end) → no wait.
- Paused in the last milliseconds of a track whose successor is not spliced (exclusive rate
  change, gapless off): the next track is selected paused — a pause never turns into playback.
- Paused for 3 minutes → the device is released (`output: null`; `play` reopens at the position):
  exclusive mode would keep every other application silent, and an open stream keeps Windows awake.
- A track the resolver does not know (removed from the library meanwhile) is skipped and reported
  once, also as the *next* track (it used to end playback silently).

## Device loss

WASAPI `AUDCLNT_E_DEVICE_INVALIDATED` (unplug, format changed in Windows settings, exclusive grab
by another app) or a stalled device → fault → paused at the heard position with `last_error`. If it
was playing, the engine retries up to 3× with back-off (0.6 / 1.2 / 1.8 s) — also when a retry
finds the device still gone or busy (verified on the K11: another process took the DAC exclusively
for 2.5 s, the third attempt resumed at the position). After that, for 60 s, a default-device
change or an endpoint becoming active again (DAC re-plugged / switched on) triggers one more
attempt 0.4 s later; later the player stays paused until the user plays. Any transport command
cancels all of it. Shared mode with `deviceId = None` also follows default-device changes while
playing (reopen at position). Exclusive reopen retries `AUDCLNT_E_DEVICE_IN_USE` briefly (driver
still releasing the last stream). `Player::debug_inject_device_fault()` makes the running WASAPI
stream fail like an unplugged device (the real fault path, no hardware / settings involved).

Measured on the K11 (2026-11-28, `docs/audit/round3-hardware.md`): shared 192 kHz float, 30 ms
buffer / 10 ms period; exclusive 32-bit integer at the source rate, 20 ms buffer = period. Device
callback with every DSP stage on at 192 kHz: p50 0.39 ms, max 0.52 ms of the 10 ms period.

## DSP order (output thread, per frame)

ReplayGain (track/album/auto, preamp, prevent-clip via peak) → headphone correction (parametric,
≤ 16 RBJ peaking/shelf biquads) → crossfeed (stereo devices only, off by default) → per-track album
auto-EQ (10 peaking bands at the EQ frequencies)
→ 10-band EQ (RBJ peaking, Q 1.41, 31 Hz–16 kHz, f64) + preamp → volume (cubic taper, 0.5 ≈ −18 dB) → peak limiter
→ transport fade → f32 / int conversion (TPDF dither only for
16-bit and only when processed; silence is never dithered). All parameter changes ramp over ~10 ms. When all stages are unity
the chain is skipped → exclusive mode is bit-perfect (`OutputInfo.bitPerfect`; also requires the
source to have ≤ 24 bits that fit the device container — the pipeline is f32).

**Limiter** (`dsp/limiter.rs`, look-ahead-free, channels linked): the gain drops at once when a
frame would pass the ceiling, holds 20 ms, recovers with τ = 150 ms — a loud passage is turned
down, not clipped crest by crest. No sample leaves the chain above ±1.0 (final clamp, NaN → 0).
- *Hard threshold* (always on while the chain processes): frames within ±1.0 pass bit-exactly.
  Catches what no gain estimate knows: filter overshoot on square-ish masters, the crossfeed's
  worst case (+0.6…0.8 dB for full-scale quadrature L/R), float sources above 0 dBFS, ramps.
- *Soft knee from −1 dBFS* when the settings can exceed full scale: **true** peak gain of the
  chain > 0 dB = scalar gain (RG × headroom × preamp × volume) × max of the *summed* response of
  user EQ + headphone EQ + auto-EQ. Each parameter block carries its bank's response on a 961-point
  log grid (`dsp/response.rs`, sampled on the controller thread, ≈ 0.1 ms); the audio thread only
  adds three arrays (≈ 1 µs) — always for the banks it is actually running. (The old decision used
  the largest single EQ band and missed the overlap of neighbours: Vocal +1.39 dB, Bass Boost
  +1.33 dB … hard-clipped.) Stays armed until the ramps of a change have finished.

**Non-finite samples**: decoded audio is sanitized before it enters the ring (`dsp::sanitize`:
NaN / Inf → 0, |x| > 64 clamped); the filter stages check their state once per block and reset
themselves (a NaN in a biquad would otherwise silence the channel until the stage is toggled);
the converter writes non-finite as silence.

ReplayGain: tagged files get gain + `rgPreamp`; files without any gain tag get `rgPreampNoTags`
(foobar's "preamp without RG info"); prevent-clip caps at 1/peak. Changes apply to the playing
track immediately (10 ms ramp) and to the next one. Untagged files can be measured with
`analyze_loudness` / `analyze_album` (`loudness.rs`: EBU R128 via `ebur128`, gated integrated
loudness + true peak, RG 2.0 reference −18 LUFS, chunked in parallel on the 100 ms block grid —
~80 ms for a 4-min 44.1 kHz FLAC; album gain gates the blocks of all tracks together).

## Resampling (shared mode)

The K11's shared mix format is 192 kHz float, so 44.1k sources are resampled. Rational ratios with a
small reduced block (all real pairs) use rubato's synchronous FFT resampler (≈1176-tap
Blackman-Harris² filter, even length so the delay trim is sample exact), others the async sinc
(256 taps). 44.1k → 192k costs ≈ 0.15 % of one core (was ≈ 2.8 % with the sinc path).

EQ presets/frequencies mirror `src/lib/eq.ts` (`src/dsp/eq.rs`).

## Headphone correction + per-track auto-EQ (`src/dsp/headphone.rs`)

- `Player::set_headphone_eq(Option<ParametricEq>)` + `set_headphone_strength(strength, bass_strength)`:
  `strength` scales every filter gain, `bass_strength` additionally scales filters < 200 Hz.
  `ParametricEq { preamp_db, filters: [PeqFilter { kind: Peaking|LowShelf|HighShelf, freq_hz, q, gain_db }] }`
  (riff-core model). Profiles: `parse_apo` reads AutoEQ `ParametricEQ.txt` / Equalizer APO configs
  (PK/PEQ, LS/LSC/LSQ, HS/HSC/HSQ, `Q`, `BW Oct`, shelf `S`, `LS 6dB`/`12dB`; OFF and other filter
  types skipped); `parse_autoeq_csv` thins an AutoEQ results CSV to ≤ ~200 points for the UI graph.
  Bundled: `BUNDLED` (`profiles/`): DT 770 PRO (oratory1990, default) and DT 770 PRO 250 Ω (crinacle).
- Per-track auto-EQ: `TrackSource::auto_eq: Option<AutoEq { bands_db: [f32; 10], preamp_db }>`,
  `Player::set_auto_eq_enabled(bool)` (default on) / `set_auto_eq_strength(0..1)` (default 1).
  The controller turns it into a `TrackCorr` (10 biquads + headroom) that rides in the `Start`
  marker next to the RG gain → it switches on the exact boundary frame (gapless / CUE / crossfade
  safe) and is refreshed when the track is heard (settings changed after splice).
- Headroom: the controller evaluates the summed headphone + auto-EQ response on a dense log grid
  (20 Hz–20 kHz) and pre-attenuates by its max boost (`TrackCorr::headroom_db`, merged into the gain
  ramp); `AutoEq::preamp_db` applies only when lower. The limiter stays as a safety net (its soft
  knee only engages for user-EQ / RG / preamp boosts). Any active correction → `bitPerfect = false`.
- Each filter stage crossfades coefficient changes over ~10 ms and fades in/out with a wet/dry ramp
  (A/B toggles and strength drags are click-free); no allocation on the audio thread.

## Crossfeed (`src/dsp/crossfeed.rs`)

`Player::set_crossfeed(CrossfeedLevel)` — bs2b-style headphone crossfeed right after the headphone
correction: `lp = LP1(R − L)`, `L += g·lp`, `R −= g·lp`. The opposite channel arrives low-passed
(one pole), attenuated and ≈ 0.3 ms late (the low-pass's own group delay, as in bs2b). Presets:
light = Jan Meier (650 Hz, −9.5 dB), medium = Chu Moy (700 Hz, −6 dB), strong = bs2b default
(700 Hz, −4.5 dB). Unlike bs2b the direct path is the exact complement of the feed, so **L + R is
preserved sample-exactly**: centred content keeps its level and tone, no make-up gain or headroom
(worst-case peak growth < 1 dB, for full-scale L/R in quadrature near 700 Hz — caught by the
limiter's hard threshold, which leaves everything within ±1.0 untouched). The amount
(and the pole on a preset change) ramps over 10 ms → click-free; mono / multichannel devices
bypass it; `bitPerfect = false` while it is on. Cost: ≈ 0.1–0.2 % of one core at 192 kHz stereo.

## Shuffle flavours, auto-continue, live re-resolve (`src/shuffle.rs`, `player.rs`)

- `AudioSettings::shuffle_mode`: `Random` (Fisher–Yates), `Smart`, `Albums`. The non-random modes
  ask the app for one `ShuffleHint { artist, album, album_pos, weight }` per context track
  (`TrackResolver::shuffle_hints`; `None` → random). `shuffle::smart_order`: the same artist never
  plays twice in a row when avoidable (a dominant artist is cut into evenly sized runs), an
  artist's tracks are spaced over the whole order, albums are spread inside an artist and across
  compilations, higher `weight` = a little earlier. `shuffle::album_order`: albums in random order,
  tracks in album order, starting inside the current track's album. ReplayGain "auto" keeps the
  album gain in album shuffle. Changing the mode while shuffling re-orders the rest.
- `AudioSettings::auto_continue`: when nothing follows the last track handed to the decoder
  (repeat off, queue empty, no stop-after-current) the engine fires
  `PlayerEvent::ContextEnding { token }` once; `Player::extend_context(token, ids, name)` appends
  tracks to the context (deduplicated, in the given order) and playback continues gaplessly — or
  restarts with the first new track if it already ran off the end. Stale tokens are ignored.
  `next` past the last track asks as well if nobody was asked yet (the last track was skipped
  while it was still being opened — any skip, with a source that takes a second to open).
- `Player::refresh_current_source()`: re-runs the resolver for the playing and spliced tracks and
  applies changed ReplayGain / auto-EQ now (ramped ~10 ms) instead of from the next track on.

## Decoding

`decode::open_decoder(path, start, end)`: Symphonia (FLAC, ALAC/AAC/FLAC in MP4, MP3, WAV, AIFF,
Vorbis, CAF, MKV) with sample-accurate seeking (lossy codecs pre-roll 4096 frames). MP4 extras
(`decode/mp4.rs`, reads only `moov`): AAC encoder delay/padding from `iTunSMPB` or the edit list is
trimmed (sample-identical to ffmpeg, gapless AAC albums), fragmented MP4 (Tidal) gets its length
from `mvex/mehd` (pre-open/crossfade timing, parallel waveform); `ffmpeg` pipe
fallback for WavPack, DSD (→ 176.4 kHz PCM), APE, WMA, TTA, Musepack, Opus… (`ffmpeg` searched in
`$RIFF_FFMPEG_DIR`, `<exe>/ffmpeg/`, `<exe>/`, `C:\ffmpeg\bin`, `PATH`). A non-file source (e.g. a
future librespot backend) only has to implement the `Decoder` trait.

## Waveform peaks

`compute_peaks`: Symphonia formats decode in parallel slices; DSF is read natively (density of ones
in ~5 kHz windows, no DSD→PCM), ~0.1 s for a 280 MB DSD128 file; other ffmpeg formats use parallel
`ffmpeg -ac 1 -ar 8000` slices, WavPack length read from its block header (no ffprobe).

## CLI

```
cargo run -p riff-engine --release --bin riff-play -- <file> [--start s] [--end s] [--exclusive]
          [--device <substring>] [--volume 0..1] [--seconds N] [--null [--rate R]] [--peaks]
          [--crossfeed light|medium|strong]
cargo run -p riff-engine --release --bin riff-play -- --list-devices
cargo run -p riff-engine --bin riff-play -- --hp-profile dt770 [--hp-strength 0.7] [--hp-bass 0.5] [--rate 48000]
```
`--hp-profile <ParametricEQ.txt | dt770>` prints the filters, the effective correction curve and the
automatic headroom; together with a file it also plays through the correction.

Hardware verification (how `docs/audit/round3-hardware.md` was measured): several files = one
context; `--tail s` starts s seconds before the end of the first track; `--script "t:cmd[=arg];…"`
runs timed commands (`pause play toggle stop next prev seek=S vol=V mute=0|1 eq=<preset>|off
hp=on|off xfeed=<level> autoeq=on|off rg=<mode> rgpreamp=dB gapless=0|1 crossfade=ms
mode=shared|exclusive fault release=ms stats ping expect=playing|paused|stopped expectout=open|none
storm=<seek|next|prev|nextprev|pauseplay|vol|mute|eq|hp|xfeed>,<count>,<ms>` …) and reports with
timestamps: state / output changes, how fast each command showed in the state and when audio
followed, position drift against the wall clock, silent gaps, track-boundary gaps, underruns,
callback timing, CPU. `--null-rt [--rate R]` = the same on a paced null sink (dry run of a script).
```
RIFF_PLAY_VOLUME_CAP=0.01 RIFF_PLAY_MAX_SECONDS=8 riff-play a.flac b.flac --exclusive --tail 3 \
    --seconds 7 --volume 0.01 --log info --script "1:storm=seek,20,2000;4.5:next;6:stats"
```
The two variables are the safety net for unattended runs: every volume the tool sets is clamped,
and the process ends after that long whatever the engine is doing.

## Tests

`cargo test -p riff-engine` — DSP math, conversion, resampler, viz, waveform, WAV/CUE decoding, and
controller behaviour (queue, shuffle incl. smart / album order, repeat, prev, stop-after-current,
skip on error, restore, sample-exact gapless + CUE continuation, exclusive rate change, crossfade,
viz, crossfeed, auto-continue, live re-resolve, slow / timing-out / stalling sources, structured
errors, panics on every engine thread, track-change timing ±50 ms) on the null output.
The unit-test binary runs under a counting allocator (`alloc_guard.rs`): the null output wraps
every `render` call in a no-allocation scope, so each player test also checks the real-time rule
for what it exercises (`render_does_not_touch_the_heap`, `render_path_never_allocates`).
`soak_tests.rs`: four seeds × 2 000 random commands (transport, queue, shuffle flavours, repeat,
stop-after-current, gapless / crossfade / mode changes, restore, extend-context, device faults,
missing / garbage / 30 ms tracks, CUE ranges, three device rates) — no deadlock, no caught panic,
sane state throughout, cleanly stopped at the end and still able to play; more with
`RIFF_SOAK_SEEDS=10..40 RIFF_SOAK_STEPS=5000 cargo test -p riff-engine soak_many -- --ignored --nocapture`.
`walk_tests.rs`: `next` pressed again the moment the state shows the new track, on the real-time
null output with sources that take 0–22 ms to open (so the skip lands while the track is still
loading) — album / smart / random shuffle over three albums of different rates, exclusive and
shared, crossfade, gapless off, tracks of 20 s and of 0.3 s (skips on natural boundaries): the
player is `Playing` at every observation, every track is visited once, audio flows afterwards;
the same with a disk that stalls (all opens hang) and with the endless radio (auto-continue
answered from another thread + smart shuffle + queue). More with
`RIFF_WALK_SEEDS=10..40 RIFF_WALK_ITERS=40 cargo test -p riff-engine walk_many -- --ignored --nocapture`.
`every_source_format_plays_through_every_stage`: mono / stereo / 5.1 × 8-bit / 16 / 24 / float (with
NaN, Inf and samples above full scale) × 8 kHz … 384 kHz through all DSP stages, native rate and
resampled to 48 / 192 kHz: finite output within ±1.0, no errors.
Benches: `cargo test -p riff-engine --release limiter_bench -- --ignored --nocapture` (limiter path,
parameter-block cost), `… dsp_chain_bench …` (headphone chain, crossfeed).
Real-file seek check: `RIFF_TEST_FILE=<path> cargo test -p riff-engine --release real_file_ -- --ignored --nocapture`.
Also `RIFF_TEST_AAC=<m4a> … real_aac_ --ignored` (gapless trim vs ffmpeg) and `RIFF_TEST_FILE=<path> … real_loudness --ignored` (LUFS/peak + timing).
