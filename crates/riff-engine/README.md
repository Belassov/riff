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
- **Output thread** (`output/wasapi.rs`, `output/null.rs`) runs the `Renderer` (`render.rs`): no locks,
  no allocation, no IO. Pulls the ring, applies DSP, converts/dithers to the device format.
- **Viz thread** (`viz.rs`): 60 Hz FFT/levels of what is being heard. Zero cost when disabled.
- `TrackStarted` fires once per *play*: resuming a restored session mid-track, recovering from a
  device fault or reopening the output does not count again (a play from 0 after a stop does).
- `last_error` is cleared by the next user action that starts playback (play/next/prev/context).

## Buffers & markers (`pipeline.rs`)

Ring of interleaved f32 at the device rate/channels (1 s). A parallel marker queue carries
`Start{seq, start_sec, rg}` / `Eos{seq}` at absolute sample indices. Seek / new track = new *epoch*:
the renderer fades out (5 ms), discards everything before the new epoch's `Start` marker, fades in.

Heard position: the renderer records how many audio frames each device write contained; with the
device queue length (WASAPI padding) it maps "frame playing now" → track + second. Published via
atomics; `Player::state()` reads them (UI interpolates from `position` + `positionAt`).

## Gapless

The controller always pre-announces the next item. At the end of the current range the decoder:
1. same file, next CUE range starts where this ends → keeps the **same decoder** (`set_end`) — sample exact;
2. same source format → keeps the resampler/processor → seamless splice, `Start` marker at the exact frame;
3. shared mode, other rate → flushes the resampler tail, new processor — continuous;
4. exclusive mode needing another device rate, or `gapless=false` → `Eos`; controller reopens the
   device at the new rate and starts the next track fresh (small gap).

Crossfade (`crossfadeMs > 0`, tracks of different albums): last N ms mixed equal-power, split at
the exact frame. The next decoder is pre-opened ~15 s before the end.

## Device loss

WASAPI `AUDCLNT_E_DEVICE_INVALIDATED` (unplug, format changed in Windows settings, exclusive grab
by another app) or a stalled device → fault → paused at the heard position with `last_error`. If it
was playing, the engine retries up to 3× with back-off (0.6 / 1.2 / 1.8 s); a default-device change
(Windows picked a new default) retries after 0.4 s. Any transport command cancels the retry. Shared
mode with `deviceId = None` also follows default-device changes while playing (reopen at position).
Exclusive reopen retries `AUDCLNT_E_DEVICE_IN_USE` briefly (driver still releasing the last stream).

## DSP order (output thread, per frame)

ReplayGain (track/album/auto, preamp, prevent-clip via peak) → headphone correction (parametric,
≤ 16 RBJ peaking/shelf biquads) → per-track album auto-EQ (10 peaking bands at the EQ frequencies)
→ 10-band EQ (RBJ peaking, Q 1.41, 31 Hz–16 kHz, f64) + preamp → volume (cubic taper, 0.5 ≈ −18 dB) → soft limiter (only if boost is
possible, transparent below −1 dBFS) → transport fade → f32 / int conversion (TPDF dither only for
16-bit and only when processed; silence is never dithered). All parameter changes ramp over ~10 ms. When all stages are unity
the chain is skipped → exclusive mode is bit-perfect (`OutputInfo.bitPerfect`; also requires the
source to have ≤ 24 bits that fit the device container — the pipeline is f32).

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
  ramp); `AutoEq::preamp_db` applies only when lower. The soft limiter stays as a safety net (only
  user-EQ / RG / preamp boosts engage it). Any active correction → `bitPerfect = false`.
- Each filter stage crossfades coefficient changes over ~10 ms and fades in/out with a wet/dry ramp
  (A/B toggles and strength drags are click-free); no allocation on the audio thread.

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
cargo run -p riff-engine --release --bin riff-play -- --list-devices
cargo run -p riff-engine --bin riff-play -- --hp-profile dt770 [--hp-strength 0.7] [--hp-bass 0.5] [--rate 48000]
```
`--hp-profile <ParametricEQ.txt | dt770>` prints the filters, the effective correction curve and the
automatic headroom; together with a file it also plays through the correction.

## Tests

`cargo test -p riff-engine` — DSP math, conversion, resampler, viz, waveform, WAV/CUE decoding, and
controller behaviour (queue, shuffle, repeat, prev, stop-after-current, skip on error, restore,
sample-exact gapless + CUE continuation, exclusive rate change, crossfade, viz) on the null output.
Real-file seek check: `RIFF_TEST_FILE=<path> cargo test -p riff-engine --release real_file_ -- --ignored --nocapture`.
Also `RIFF_TEST_AAC=<m4a> … real_aac_ --ignored` (gapless trim vs ffmpeg) and `RIFF_TEST_FILE=<path> … real_loudness --ignored` (LUFS/peak + timing).
