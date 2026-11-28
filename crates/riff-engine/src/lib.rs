//! riff-engine — the audio engine of Riff.
//!
//! See `README.md` in this crate for the architecture (threads, buffers, gapless, DSP order).
//!
//! Module map:
//! - [`decode`]     — `Decoder` trait; Symphonia primary path, `ffmpeg` pipe fallback (WavPack, DSD, APE, Opus…).
//! - [`dsp`]        — EQ (RBJ biquads + presets), headphone correction + per-track auto-EQ (`dsp::headphone`), ReplayGain math, volume curve, smoothed DSP chain, limiter,
//!   f32 → device sample conversion with dither.
//! - [`resample`]   — channel mapping + rubato sinc resampler wrapper (`StreamProcessor`).
//! - `pipeline`     — lock-free ring buffer + marker protocol between decoder thread and output thread.
//! - `render`       — output-thread side: ring → DSP → device buffer, "heard" position + boundary events.
//! - `decoder_thread` — producer thread: decoding, gapless splicing, crossfade, CUE continuation.
//! - `opener`       — decoder opens on short-lived helper threads (never on the engine / producer / output threads).
//! - [`output`]     — device backends: WASAPI shared/exclusive (Windows) and a null sink (tests / benchmarks).
//! - [`viz`]        — 60 Hz spectrum/level analysis of the post-DSP signal.
//! - [`waveform`]   — fast seekbar peaks (`compute_peaks`).
//! - [`loudness`]   — EBU R128 analysis → ReplayGain 2.0 values (`analyze_loudness`, `analyze_album`).
//! - [`analysis`]   — one-decode album analysis: loudness + long-term average spectrum (Auto-EQ input).
//! - [`player`]     — `Player`: the thread-safe controller handle the Tauri glue talks to.
//!
//! The public surface the app needs is re-exported at the crate root.

pub mod analysis;
pub mod decode;
pub mod dsp;
pub mod loudness;
pub mod output;
pub mod player;
pub mod resample;
pub mod shuffle;
pub mod viz;
pub mod waveform;

mod decoder_thread;
mod opener;
mod pipeline;
mod render;

/// Unit tests run under a counting allocator: the render path must not touch the heap.
#[cfg(test)]
mod alloc_guard;
/// Random-command soak tests and the source-format matrix (null output).
#[cfg(test)]
mod soak_tests;
/// `next` pressed the moment the state shows the new track (the E2E album-shuffle walk).
#[cfg(test)]
mod walk_tests;
/// `PlayerState::up_next` is what `next` / the natural track ends play (every shuffle flavour).
#[cfg(test)]
mod upnext_tests;
#[cfg(test)]
#[global_allocator]
static TEST_ALLOC: alloc_guard::CountingAlloc = alloc_guard::CountingAlloc;

pub use decode::{open_decoder, register_decoder_scheme, source_error_kind, Decoder, SchemeFactory, SourceError, SourceErrorKind, SourceInfo};
pub use output::{list_output_devices, NullConfig, OutputBackend};
pub use pipeline::RenderStats;
pub use player::{EventSink, Player, PlayerError, PlayerEvent, PlayerOptions, TrackResolver, TrackSource};
pub use shuffle::ShuffleHint;
pub use dsp::{AutoEq, ParametricEq, PeqFilter, PeqKind};
pub use loudness::{
    analyze_album, analyze_album_with, analyze_loudness, analyze_loudness_with, AlbumLoudness, AnalyzeOpts, Loudness, LoudnessItem,
};
pub use analysis::{
    analyze_album_full_with, analyze_spectrum, spectrum_centers, AlbumAnalysis, AnalysisItem, Spectrum, SPECTRUM_BANDS, SPECTRUM_VERSION,
};
pub use waveform::{compute_peaks, compute_peaks_cancellable, PeaksCancelled};
