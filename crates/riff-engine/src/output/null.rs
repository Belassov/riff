//! Null output: renders into a scratch buffer with no device. Paced at `speed`× real time
//! (or unpaced when `speed == 0`). Optionally captures the rendered signal for tests.

use super::{guard_render_loop, NullConfig, OpenRequest, OpenedFormat, OutputError, OutputStream};
use crate::dsp::SampleFormat;
use crate::render::Renderer;
use riff_core::PlayerErrorKind;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub(crate) struct NullStream {
    fmt: OpenedFormat,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

pub(crate) fn open(
    cfg: &NullConfig,
    req: &OpenRequest,
    make: &mut dyn FnMut(&OpenedFormat) -> Renderer,
    faults: Option<crossbeam_channel::Sender<OutputError>>,
) -> anyhow::Result<Box<dyn OutputStream>> {
    if let Some(n) = cfg.fail_opens.as_ref() {
        let left = n.load(Ordering::Acquire);
        if left > 0 && n.compare_exchange(left, left - 1, Ordering::AcqRel, Ordering::Acquire).is_ok() {
            return Err(anyhow::Error::new(OutputError::new(PlayerErrorKind::DeviceBusy, "output device is busy (simulated)")));
        }
    }
    let fmt = OpenedFormat {
        device_id: "null".into(),
        device_name: "Null output".into(),
        mode: req.mode,
        rate: cfg.rate.unwrap_or(req.src_rate),
        channels: req.src_channels.max(2),
        sample: SampleFormat::F32,
        supported_rates: Vec::new(),
    };
    let mut r = make(&fmt);
    let stop = Arc::new(AtomicBool::new(false));
    let stop2 = stop.clone();
    let speed = cfg.speed;
    let capture = cfg.capture.clone();
    let fault = cfg.fault.clone();
    let panic = cfg.panic.clone();
    let (rate, ch) = (fmt.rate, fmt.channels);
    let thread = std::thread::Builder::new().name("riff-null-out".into()).spawn(move || {
        crate::dsp::flush_denormals_on_this_thread();
        let faults2 = faults.clone();
        guard_render_loop(faults2.as_ref(), move || {
            let period = (rate / 100).max(64) as usize;
            let mut buf = vec![0f32; period * ch];
            let mut t0 = Instant::now();
            let mut frames_done: u64 = 0;
            let mut idle = 0u32;
            while !stop2.load(Ordering::Acquire) {
                if fault.as_ref().is_some_and(|f| f.swap(false, Ordering::AcqRel)) {
                    if let Some(tx) = faults.as_ref() {
                        let _ = tx.send(OutputError::new(PlayerErrorKind::DeviceLost, "output device disconnected (simulated)"));
                    }
                    return;
                }
                if panic.as_ref().is_some_and(|f| f.swap(false, Ordering::AcqRel)) {
                    panic!("simulated panic on the output thread");
                }
                let n = {
                    // Tests: every render call of every player test runs under the allocation
                    // guard (the real-time rule "no allocation on the render path").
                    #[cfg(test)]
                    let _no_alloc = crate::alloc_guard::forbid();
                    r.render(&mut buf, 0)
                };
                if let Some(c) = capture.as_ref() {
                    c.lock().extend_from_slice(&buf);
                }
                frames_done += period as u64;
                if speed > 0.0 {
                    let due = Duration::from_secs_f64(frames_done as f64 / rate as f64 / speed);
                    let el = t0.elapsed();
                    if due > el {
                        std::thread::sleep(due - el);
                    } else if el - due > Duration::from_millis(60) {
                        // Stalled (a loaded machine): a real device would have glitched, not
                        // played the backlog faster than real time afterwards. Forget the debt, so
                        // audio time never runs ahead of the wall clock (track boundaries, the
                        // heard position and listened-time accounting stay honest).
                        t0 += el - due;
                    }
                } else if n == 0 {
                    // Underrun in unpaced mode: spin politely (Windows sleeps are >= 1 ms).
                    idle += 1;
                    if idle > 2000 {
                        std::thread::sleep(Duration::from_millis(1));
                    } else {
                        std::thread::yield_now();
                    }
                } else {
                    idle = 0;
                }
            }
        });
    })?;
    Ok(Box::new(NullStream { fmt, stop, thread: Some(thread) }))
}

impl OutputStream for NullStream {
    fn format(&self) -> &OpenedFormat {
        &self.fmt
    }

    fn close(self: Box<Self>) {
        // `Drop` stops the thread
    }
}

impl Drop for NullStream {
    /// However the stream goes away (also when the controller is unwinding from a panic), its
    /// thread ends with it.
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}
