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
  sinc resampler). Produces samples already in device format.
- **Output thread** (`output/wasapi.rs`, `output/null.rs`) runs the `Renderer` (`render.rs`): no locks,
  no allocation, no IO. Pulls the ring, applies DSP, converts/dithers to the device format.
- **Viz thread** (`viz.rs`): 60 Hz FFT/levels of what is being heard. Zero cost when disabled.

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

## DSP order (output thread, per frame)

ReplayGain (track/album/auto, preamp, prevent-clip via peak) → 10-band EQ (RBJ peaking, Q 1.41,
31 Hz–16 kHz, f64) + preamp → volume (cubic taper, 0.5 ≈ −18 dB) → soft limiter (only if boost is
possible, transparent below −1 dBFS) → transport fade → f32 / int conversion (TPDF dither only for
16-bit and only when processed). All parameter changes ramp over ~10 ms. When all stages are unity
the chain is skipped → exclusive mode is bit-perfect (`OutputInfo.bitPerfect`).

EQ presets/frequencies mirror `src/lib/eq.ts` (`src/dsp/eq.rs`).

## Decoding

`decode::open_decoder(path, start, end)`: Symphonia (FLAC, ALAC/AAC/FLAC in MP4, MP3, WAV, AIFF,
Vorbis, CAF, MKV) with sample-accurate seeking (lossy codecs pre-roll 4096 frames); `ffmpeg` pipe
fallback for WavPack, DSD (→ 176.4 kHz PCM), APE, WMA, TTA, Musepack, Opus… (`ffmpeg` searched in
`$RIFF_FFMPEG_DIR`, `<exe>/ffmpeg/`, `<exe>/`, `C:\ffmpeg\bin`, `PATH`). A non-file source (e.g. a
future librespot backend) only has to implement the `Decoder` trait.

## CLI

```
cargo run -p riff-engine --release --bin riff-play -- <file> [--start s] [--end s] [--exclusive]
          [--device <substring>] [--volume 0..1] [--seconds N] [--null [--rate R]] [--peaks]
cargo run -p riff-engine --release --bin riff-play -- --list-devices
```

## Tests

`cargo test -p riff-engine` — DSP math, conversion, resampler, viz, waveform, WAV/CUE decoding, and
controller behaviour (queue, shuffle, repeat, prev, stop-after-current, skip on error, restore,
sample-exact gapless + CUE continuation, exclusive rate change, crossfade, viz) on the null output.
Real-file seek check: `RIFF_TEST_FILE=<path> cargo test -p riff-engine --release real_file_ -- --ignored --nocapture`.
