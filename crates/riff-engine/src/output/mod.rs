//! Output backends.
//!
//! An output stream owns one dedicated thread that repeatedly asks the `Renderer` for samples and
//! hands them to the device. Opening is a two-step handshake so all COM objects live on that
//! thread: the thread negotiates the device format and reports it back (`OpenedFormat`), the
//! caller builds a `Renderer` for that format and sends it over, then the stream starts.
//!
//! - [`wasapi`] (Windows): event-driven WASAPI, shared (float mix format) or exclusive (integer,
//!   source rate when supported), MMCSS "Pro Audio" thread.
//! - [`null`]: no device — renders as fast as possible or paced at N× real time. Used by tests,
//!   `riff-play --null` benchmarks and as a fallback-free way to run the controller headless.

pub mod null;
#[cfg(windows)]
pub mod wasapi;

use crate::dsp::SampleFormat;
use crate::render::Renderer;
use crossbeam_channel::Sender;
use parking_lot::Mutex;
use riff_core::{OutputDevice, OutputMode, PlayerErrorKind};
use std::sync::Arc;

/// Rates probed for exclusive-mode support.
pub const PROBE_RATES: [u32; 8] = [44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000];

/// Which kind of device the player drives.
#[derive(Clone, Default)]
pub enum OutputBackend {
    /// Real device via WASAPI (Windows). On other platforms this falls back to `Null`.
    #[default]
    Wasapi,
    Null(NullConfig),
}

/// Null sink configuration.
#[derive(Clone, Default)]
pub struct NullConfig {
    /// Playback speed relative to real time; `0.0` = as fast as possible.
    pub speed: f64,
    /// Fixed "device" rate (emulates a shared-mode mix format → resampling). None = source rate.
    pub rate: Option<u32>,
    /// Optional capture of everything rendered (post-DSP, interleaved) — tests only.
    pub capture: Option<Arc<Mutex<Vec<f32>>>>,
    /// Test hook: store `true` to make the running stream fail like an unplugged device
    /// (reported on the fault channel; the flag resets so a reopened stream works).
    pub fault: Option<Arc<std::sync::atomic::AtomicBool>>,
    /// Test hook: store `true` to make the output thread panic inside its render loop (the flag
    /// resets). The thread must report it as a fault instead of dying silently.
    #[doc(hidden)]
    pub panic: Option<Arc<std::sync::atomic::AtomicBool>>,
    /// Test hook: this many of the next opens fail with "device busy" (a DAC that is not back
    /// yet after a fault, another application holding it exclusively).
    #[doc(hidden)]
    pub fail_opens: Option<Arc<std::sync::atomic::AtomicU32>>,
}

/// A device problem, classified for the user-facing message (`detail` is for the log).
#[derive(Debug, Clone)]
pub(crate) struct OutputError {
    pub kind: PlayerErrorKind,
    /// A more specific user-facing message (UI language) than the kind's default one.
    pub hint: Option<String>,
    pub detail: String,
}

impl OutputError {
    pub fn new(kind: PlayerErrorKind, detail: impl Into<String>) -> OutputError {
        OutputError { kind, hint: None, detail: detail.into() }
    }

    /// The typed error inside an `anyhow` chain, or `Other` with the chain as detail.
    pub fn of(e: &anyhow::Error) -> OutputError {
        e.downcast_ref::<OutputError>().cloned().unwrap_or_else(|| OutputError::new(PlayerErrorKind::Other, format!("{e:#}")))
    }
}

impl std::fmt::Display for OutputError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.detail)
    }
}

impl std::error::Error for OutputError {}

/// Run an output thread's render loop; a panic inside it (a bug — the render path never panics
/// by design) is reported on `faults` like a device failure instead of leaving a dead, silent
/// stream behind. Returns false when it panicked.
pub(crate) fn guard_render_loop(faults: Option<&Sender<OutputError>>, f: impl FnOnce()) -> bool {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(()) => true,
        Err(p) => {
            let msg = crate::opener::panic_text(p.as_ref());
            log::error!("output thread panicked: {msg}");
            if let Some(tx) = faults {
                let _ = tx.send(OutputError::new(PlayerErrorKind::Other, format!("audio thread panicked: {msg}")));
            }
            false
        }
    }
}

/// Endpoint notifications from Windows (`wasapi::DeviceWatcher`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DeviceEvent {
    /// The default render device changed.
    DefaultChanged,
    /// Some endpoint became active (plugged in / enabled / switched on).
    Activated,
    /// An endpoint was added, removed, or changed state (UI refreshes its device list).
    ListChanged,
}

pub(crate) struct OpenRequest {
    pub device_id: Option<String>,
    pub mode: OutputMode,
    pub src_rate: u32,
    pub src_channels: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct OpenedFormat {
    pub device_id: String,
    pub device_name: String,
    pub mode: OutputMode,
    pub rate: u32,
    pub channels: usize,
    pub sample: SampleFormat,
    /// Exclusive rates supported by the device (for gapless compatibility decisions).
    pub supported_rates: Vec<u32>,
}

pub(crate) trait OutputStream: Send {
    fn format(&self) -> &OpenedFormat;
    /// Stop the thread and release the device.
    fn close(self: Box<Self>);
}

/// Open a stream. `make` builds the renderer once the actual format is known.
/// Fatal runtime errors (device unplugged…) are reported on `faults`.
pub(crate) fn open(
    backend: &OutputBackend,
    req: &OpenRequest,
    make: &mut dyn FnMut(&OpenedFormat) -> Renderer,
    faults: Sender<OutputError>,
) -> anyhow::Result<Box<dyn OutputStream>> {
    match backend {
        #[cfg(windows)]
        OutputBackend::Wasapi => wasapi::open(req, make, faults),
        #[cfg(not(windows))]
        OutputBackend::Wasapi => null::open(&NullConfig { speed: 1.0, ..Default::default() }, req, make, Some(faults)),
        OutputBackend::Null(cfg) => null::open(cfg, req, make, Some(faults)),
    }
}

/// Pick the device rate for a source in exclusive mode: the source rate if supported, else the
/// smallest supported integer multiple above it, else the nearest higher rate, else the highest.
pub fn choose_exclusive_rate(src: u32, supported: &[u32]) -> u32 {
    if supported.is_empty() || supported.contains(&src) {
        return src;
    }
    let mut s: Vec<u32> = supported.to_vec();
    s.sort_unstable();
    if let Some(&m) = s.iter().find(|&&r| r > src && r % src == 0) {
        return m;
    }
    if let Some(&h) = s.iter().find(|&&r| r > src) {
        return h;
    }
    *s.last().unwrap()
}

/// Enumerate active render devices (with probed exclusive rates).
pub fn list_output_devices() -> Vec<OutputDevice> {
    #[cfg(windows)]
    {
        match wasapi::list_devices() {
            Ok(v) => v,
            Err(e) => {
                log::warn!("device enumeration failed: {e:#}");
                Vec::new()
            }
        }
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exclusive_rate_choice() {
        let s = [44100, 48000, 88200, 96000, 176400, 192000];
        assert_eq!(choose_exclusive_rate(96000, &s), 96000);
        assert_eq!(choose_exclusive_rate(352800, &s), 192000);
        let s2 = [48000, 96000];
        assert_eq!(choose_exclusive_rate(44100, &s2), 48000);
        assert_eq!(choose_exclusive_rate(24000, &s2), 48000);
        let s3 = [44100, 88200, 96000];
        assert_eq!(choose_exclusive_rate(22050, &s3), 44100);
        assert_eq!(choose_exclusive_rate(48000, &s3), 96000);
    }
}
