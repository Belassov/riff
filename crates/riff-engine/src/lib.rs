//! riff-engine — the audio engine of Riff.
//!
//! See `README.md` in this crate for the architecture (threads, buffers, gapless, DSP order).
//!
//! Module map:
//! - [`decode`]     — `Decoder` trait; Symphonia primary path, `ffmpeg` pipe fallback (WavPack, DSD, APE, Opus…).
//! - [`dsp`]        — EQ (RBJ biquads + presets), ReplayGain math, volume curve, smoothed DSP chain, limiter,
//!   f32 → device sample conversion with dither.
//! - [`resample`]   — channel mapping + rubato sinc resampler wrapper (`StreamProcessor`).
//! - `pipeline`     — lock-free ring buffer + marker protocol between decoder thread and output thread.
//! - `render`       — output-thread side: ring → DSP → device buffer, "heard" position + boundary events.
//! - `decoder_thread` — producer thread: decoding, gapless splicing, crossfade, CUE continuation.
//! - [`output`]     — device backends: WASAPI shared/exclusive (Windows) and a null sink (tests / benchmarks).
//! - [`viz`]        — 60 Hz spectrum/level analysis of the post-DSP signal.
//! - [`waveform`]   — fast seekbar peaks (`compute_peaks`).
//! - [`player`]     — `Player`: the thread-safe controller handle the Tauri glue talks to.
//!
//! The public surface the app needs is re-exported at the crate root.

pub mod decode;
pub mod dsp;
pub mod output;
pub mod player;
pub mod resample;
pub mod viz;
pub mod waveform;

mod decoder_thread;
mod pipeline;
mod render;

pub use decode::{open_decoder, Decoder, SourceInfo};
pub use output::{list_output_devices, NullConfig, OutputBackend};
pub use player::{EventSink, Player, PlayerEvent, PlayerOptions, TrackResolver, TrackSource};
pub use waveform::compute_peaks;
