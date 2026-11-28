//! Null output: renders into a scratch buffer with no device. Paced at `speed`× real time
//! (or unpaced when `speed == 0`). Optionally captures the rendered signal for tests.

use super::{NullConfig, OpenRequest, OpenedFormat, OutputStream};
use crate::dsp::SampleFormat;
use crate::render::Renderer;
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
    faults: Option<crossbeam_channel::Sender<String>>,
) -> anyhow::Result<Box<dyn OutputStream>> {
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
    let (rate, ch) = (fmt.rate, fmt.channels);
    let thread = std::thread::Builder::new().name("riff-null-out".into()).spawn(move || {
        let period = (rate / 100).max(64) as usize;
        let mut buf = vec![0f32; period * ch];
        let t0 = Instant::now();
        let mut frames_done: u64 = 0;
        let mut idle = 0u32;
        while !stop2.load(Ordering::Acquire) {
            if fault.as_ref().is_some_and(|f| f.swap(false, Ordering::AcqRel)) {
                if let Some(tx) = faults.as_ref() {
                    let _ = tx.send("output device disconnected (simulated)".into());
                }
                return;
            }
            let n = r.render(&mut buf, 0);
            if let Some(c) = capture.as_ref() {
                c.lock().extend_from_slice(&buf);
            }
            frames_done += period as u64;
            if speed > 0.0 {
                let due = Duration::from_secs_f64(frames_done as f64 / rate as f64 / speed);
                let el = t0.elapsed();
                if due > el {
                    std::thread::sleep(due - el);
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
    })?;
    Ok(Box::new(NullStream { fmt, stop, thread: Some(thread) }))
}

impl OutputStream for NullStream {
    fn format(&self) -> &OpenedFormat {
        &self.fmt
    }

    fn close(mut self: Box<Self>) {
        self.stop.store(true, Ordering::Release);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}
