//! The decoder (producer) thread: turns tracks into device-format samples in the ring buffer.
//!
//! Owns the current decoder, the pre-opened next decoder and the `StreamProcessor`
//! (channel map + resampler). Commands come from the controller (`DecCmd`); results go back as
//! `DecMsg`. The thread never touches the device.
//!
//! Gapless: when the current decoder hits its range end and the controller has announced the next
//! item (`SetNext`), the next decoder's samples are appended to the same ring right after the last
//! frame of the current one, with a `Start` marker at the exact boundary. Cases:
//! - *CUE continuation* (same file, next range starts where this one ends): the same decoder just
//!   continues (`set_end`) — sample-exact, no reopen.
//! - same source format: the `StreamProcessor` (and resampler state) is kept — seamless.
//! - different rate in shared mode: old resampler tail is flushed, a new one starts — continuous.
//! - exclusive mode needing a different device rate, or `gapless == false`: `Eos` is pushed; the
//!   controller restarts the next track fresh (device reopened at the new rate — small gap).
//!
//! Crossfade (`crossfade_ms > 0`, next not from the same album): the last N ms of the current track
//! are mixed equal-power with the start of the next one.
//!
//! If the controller hasn't said what comes next yet (`next_known == false`) the thread waits at
//! the end of the current track instead of ending the stream.

use crate::decode::{open_decoder, Decoder, SourceInfo};
use crate::output::choose_exclusive_rate;
use crate::dsp::TrackCorr;
use crate::pipeline::{Marker, MarkerKind};
use crate::resample::StreamProcessor;
use crossbeam_channel::{Receiver, RecvTimeoutError, Sender};
use rtrb::Producer;
use std::collections::VecDeque;
use std::path::PathBuf;
use std::time::Duration;

/// A playable unit as the decoder thread sees it.
#[derive(Debug, Clone)]
pub(crate) struct Item {
    pub seq: u64,
    pub path: PathBuf,
    /// Absolute range start in the file (CUE), 0 for whole files.
    pub start: f64,
    pub end: Option<f64>,
    /// Linear ReplayGain factor.
    pub rg: f32,
    /// Per-track correction (auto-EQ + headroom) for the `Start` marker.
    pub corr: TrackCorr,
    /// Album identity for "gapless-adjacent" decisions (no crossfade inside an album).
    pub album: Option<i64>,
}

#[derive(Debug, Clone)]
pub(crate) struct TargetFormat {
    pub rate: u32,
    pub channels: usize,
    pub exclusive: bool,
    pub supported_rates: Vec<u32>,
}

pub(crate) enum DecCmd {
    Attach { ring: Producer<f32>, markers: Producer<Marker>, fmt: TargetFormat },
    Detach,
    /// Start `item` at `start_sec` (relative to the item start) in a new epoch. `decoder` is an
    /// already opened decoder (unpositioned) or None → reuse the current one (seek) or open.
    Play { epoch: u32, item: Item, start_sec: f64, decoder: Option<Box<dyn Decoder>> },
    SetNext { after_seq: u64, item: Option<Item> },
    Stop { epoch: u32 },
    Settings { gapless: bool, crossfade_ms: u32 },
    Shutdown,
}

#[derive(Debug)]
pub(crate) enum DecMsg {
    /// `seq` was appended gaplessly (or via crossfade) after the current item.
    Spliced { seq: u64, info: SourceInfo },
    /// Decoding/opening `seq` failed. `fatal` = the decoder holds nothing for it (open failure);
    /// otherwise it was a mid-stream error and decoding moved on as if the track ended.
    Error { seq: u64, msg: String, fatal: bool },
}

struct Active {
    item: Item,
    dec: Box<dyn Decoder>,
    eof: bool,
}

struct NextSlot {
    item: Item,
    dec: Option<Box<dyn Decoder>>,
    continuation: bool,
}

struct Out {
    ring: Producer<f32>,
    markers: Producer<Marker>,
    fmt: TargetFormat,
    pushed: u64,
    pend_markers: VecDeque<Marker>,
}

struct Xfade {
    b: Active,
    proc_b: StreamProcessor,
    total: u64,
    done: u64,
    xa: Vec<f32>,
    xb: Vec<f32>,
}

struct St {
    msgs: Sender<DecMsg>,
    out: Option<Out>,
    cur: Option<Active>,
    proc: Option<StreamProcessor>,
    next: Option<NextSlot>,
    next_known: bool,
    xfade: Option<Xfade>,
    pending: Vec<f32>,
    pend_off: usize,
    epoch: u32,
    gapless: bool,
    xfade_ms: u32,
    read_buf: Vec<f32>,
}

pub(crate) fn spawn(rx: Receiver<DecCmd>, msgs: Sender<DecMsg>) -> std::thread::JoinHandle<()> {
    std::thread::Builder::new()
        .name("riff-decoder".into())
        .spawn(move || {
            raise_priority();
            let mut st = St {
                msgs,
                out: None,
                cur: None,
                proc: None,
                next: None,
                next_known: false,
                xfade: None,
                pending: Vec::with_capacity(1 << 16),
                pend_off: 0,
                epoch: 0,
                gapless: true,
                xfade_ms: 0,
                read_buf: Vec::with_capacity(1 << 15),
            };
            st.run(rx);
        })
        .expect("spawn decoder thread")
}

/// The producer must keep a 1 s ring filled while the library scans / analyzes loudness on every
/// core: run slightly above normal priority (the output thread itself is MMCSS "Pro Audio").
fn raise_priority() {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_ABOVE_NORMAL};
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
    }
}

fn is_continuation(a: &Item, b: &Item) -> bool {
    a.path == b.path && a.end.is_some_and(|e| (b.start - e).abs() < 1e-3)
}

impl St {
    fn run(&mut self, rx: Receiver<DecCmd>) {
        loop {
            let first = if self.has_work() {
                rx.try_recv().map_err(|e| match e {
                    crossbeam_channel::TryRecvError::Empty => RecvTimeoutError::Timeout,
                    crossbeam_channel::TryRecvError::Disconnected => RecvTimeoutError::Disconnected,
                })
            } else if self.idle() {
                // Nothing to produce until the controller says so: sleep (no idle wake-ups).
                rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
            } else {
                // Ring full (or waiting for `SetNext`): the ring holds ~1 s; 10 ms polls cost nothing.
                rx.recv_timeout(Duration::from_millis(10))
            };
            match first {
                Ok(c) => {
                    if !self.handle(c) {
                        return;
                    }
                    while let Ok(c) = rx.try_recv() {
                        if !self.handle(c) {
                            return;
                        }
                    }
                }
                Err(RecvTimeoutError::Disconnected) => return,
                Err(RecvTimeoutError::Timeout) => {}
            }
            if !self.pump() {
                continue;
            }
            self.step();
            self.pump();
        }
    }

    /// No stream to feed: only a command can create work.
    fn idle(&self) -> bool {
        match self.out.as_ref() {
            None => true,
            Some(o) => self.cur.is_none() && self.xfade.is_none() && self.pending_len() == 0 && o.pend_markers.is_empty(),
        }
    }

    fn pending_len(&self) -> usize {
        self.pending.len() - self.pend_off
    }

    fn has_work(&self) -> bool {
        let Some(out) = self.out.as_ref() else { return false };
        let space = out.ring.slots();
        if self.pending_len() > 0 {
            return space >= self.pending_len().min(4096);
        }
        match &self.cur {
            Some(c) => (!c.eof || self.next_known) && space >= 16384.min(out.ring.buffer().capacity() / 2),
            None => false,
        }
    }

    /// Logical sample index of the next sample we will produce.
    fn logical(&self) -> u64 {
        self.out.as_ref().map_or(0, |o| o.pushed) + self.pending_len() as u64
    }

    fn push_marker(&mut self, kind: MarkerKind) {
        let at = self.logical();
        let epoch = self.epoch;
        if let Some(o) = self.out.as_mut() {
            o.pend_markers.push_back(Marker { at, epoch, kind });
        }
    }

    /// Move pending markers/samples into the rings. Returns false if blocked by a full ring.
    fn pump(&mut self) -> bool {
        let Some(o) = self.out.as_mut() else {
            self.pending.clear();
            self.pend_off = 0;
            return true;
        };
        while let Some(m) = o.pend_markers.front() {
            if o.markers.push(*m).is_err() {
                break;
            }
            o.pend_markers.pop_front();
        }
        let mut avail = self.pending.len() - self.pend_off;
        if let Some(m) = o.pend_markers.front() {
            // Never let samples run past an undelivered marker.
            avail = avail.min(m.at.saturating_sub(o.pushed) as usize);
        }
        let n = avail.min(o.ring.slots());
        if n > 0 {
            if let Ok(mut c) = o.ring.write_chunk(n) {
                let (a, b) = c.as_mut_slices();
                let src = &self.pending[self.pend_off..self.pend_off + n];
                a.copy_from_slice(&src[..a.len()]);
                b.copy_from_slice(&src[a.len()..]);
                c.commit_all();
            }
            self.pend_off += n;
            o.pushed += n as u64;
        }
        if self.pend_off == self.pending.len() {
            self.pending.clear();
            self.pend_off = 0;
            true
        } else {
            if self.pend_off > (1 << 18) {
                self.pending.drain(..self.pend_off);
                self.pend_off = 0;
            }
            false
        }
    }

    fn send_err(&self, seq: u64, msg: String) {
        log::warn!("decode error (seq {seq}): {msg}");
        let _ = self.msgs.send(DecMsg::Error { seq, msg, fatal: true });
    }

    fn send_stream_err(&self, seq: u64, msg: String) {
        log::warn!("decode error mid-stream (seq {seq}): {msg}");
        let _ = self.msgs.send(DecMsg::Error { seq, msg, fatal: false });
    }

    fn handle(&mut self, c: DecCmd) -> bool {
        match c {
            DecCmd::Shutdown => return false,
            DecCmd::Attach { ring, markers, fmt } => {
                self.reset_stream();
                self.proc = None;
                self.out = Some(Out { ring, markers, fmt, pushed: 0, pend_markers: VecDeque::new() });
            }
            DecCmd::Detach => {
                self.reset_stream();
                self.cur = None;
                self.next = None;
                self.next_known = false;
                self.out = None;
            }
            DecCmd::Stop { epoch } => {
                self.epoch = epoch;
                self.reset_stream();
                self.cur = None;
                self.next = None;
                self.next_known = false;
            }
            DecCmd::Settings { gapless, crossfade_ms } => {
                self.gapless = gapless;
                self.xfade_ms = crossfade_ms;
            }
            DecCmd::SetNext { after_seq, item } => {
                // During a crossfade the decoder's "current" for planning purposes is the incoming track.
                let base = match self.xfade.as_ref() {
                    Some(x) => Some(&x.b.item),
                    None => self.cur.as_ref().map(|c| &c.item),
                };
                let Some(base) = base.cloned() else { return true };
                if base.seq != after_seq {
                    return true; // stale
                }
                self.next_known = true;
                match item {
                    None => self.next = None,
                    Some(it) => {
                        let same = self.next.as_ref().is_some_and(|n| {
                            n.item.seq == it.seq && n.item.path == it.path && n.item.start == it.start
                        });
                        if same {
                            if let Some(n) = self.next.as_mut() {
                                n.item = it; // refresh RG etc., keep the pre-opened decoder
                            }
                        } else {
                            let continuation = is_continuation(&base, &it);
                            self.next = Some(NextSlot { item: it, dec: None, continuation });
                        }
                    }
                }
            }
            DecCmd::Play { epoch, item, start_sec, decoder } => {
                self.epoch = epoch;
                self.reset_stream();
                if let Some(o) = self.out.as_mut() {
                    o.pend_markers.clear();
                }
                let reuse = decoder.is_none() && self.cur.as_ref().is_some_and(|c| c.item.seq == item.seq);
                let mut dec = match decoder {
                    Some(d) => d,
                    None if reuse => self.cur.take().map(|c| c.dec).expect("reuse"),
                    None => match open_decoder(&item.path, item.start, item.end) {
                        Ok(d) => d,
                        Err(e) => {
                            self.cur = None;
                            self.send_err(item.seq, format!("{e:#}"));
                            return true;
                        }
                    },
                };
                if !reuse {
                    // New current item: a `next` announced for the old one no longer applies.
                    if self.cur.as_ref().map(|c| c.item.seq) != Some(item.seq) {
                        self.next = None;
                        self.next_known = false;
                    }
                }
                let rel = item.start + start_sec.max(0.0) - dec.range_start();
                if rel > 0.0 || reuse {
                    if let Err(e) = dec.seek(rel.max(0.0)) {
                        self.cur = None;
                        self.send_err(item.seq, format!("seek: {e:#}"));
                        return true;
                    }
                }
                if reuse {
                    // A reused decoder may have been extended by a CUE continuation; restore the range.
                    dec.set_end(item.end);
                }
                if !self.ensure_proc(dec.info()) {
                    self.send_err(item.seq, "resampler setup failed".into());
                    return true;
                }
                self.push_marker(MarkerKind::Start { seq: item.seq, start_sec: start_sec.max(0.0), rg: item.rg, corr: item.corr });
                self.cur = Some(Active { item, dec, eof: false });
            }
        }
        true
    }

    fn reset_stream(&mut self) {
        self.pending.clear();
        self.pend_off = 0;
        self.xfade = None;
        if let Some(p) = self.proc.as_mut() {
            p.reset();
        }
    }

    /// Make `proc` match a source; keeps the existing one when compatible (seamless splice).
    fn ensure_proc(&mut self, info: &SourceInfo) -> bool {
        let Some(o) = self.out.as_ref() else { return true };
        if let Some(p) = &self.proc {
            if p.compatible(info.sample_rate, info.channels) && p.dst_rate == o.fmt.rate && p.dst_ch == o.fmt.channels {
                return true;
            }
        }
        if let Some(mut p) = self.proc.take() {
            p.flush(&mut self.pending);
        }
        match StreamProcessor::new(info.sample_rate, info.channels, o.fmt.rate, o.fmt.channels) {
            Ok(p) => {
                self.proc = Some(p);
                true
            }
            Err(e) => {
                log::error!("{e:#}");
                false
            }
        }
    }

    fn compatible_next(&self, info: &SourceInfo) -> bool {
        let Some(o) = self.out.as_ref() else { return false };
        if o.fmt.exclusive {
            choose_exclusive_rate(info.sample_rate, &o.fmt.supported_rates) == o.fmt.rate
        } else {
            true
        }
    }

    fn open_next_decoder(&mut self) -> Option<Box<dyn Decoder>> {
        let n = self.next.as_mut()?;
        if let Some(d) = n.dec.take() {
            return Some(d);
        }
        match open_decoder(&n.item.path, n.item.start, n.item.end) {
            Ok(d) => Some(d),
            Err(e) => {
                let seq = n.item.seq;
                self.next = None;
                self.next_known = false; // wait for the controller to pick a replacement
                self.send_err(seq, format!("{e:#}"));
                None
            }
        }
    }

    fn step(&mut self) {
        if self.out.is_none() || self.cur.is_none() {
            return;
        }
        if self.xfade.is_some() {
            self.step_xfade();
            return;
        }
        // Pre-open the next decoder ~15 s before the end; maybe start a crossfade.
        let mut xfade_at: Option<(u64, u64)> = None;
        let (remaining, src_rate) = {
            let c = self.cur.as_ref().unwrap();
            (c.dec.remaining_frames(), c.dec.info().sample_rate)
        };
        if let (Some(rem), Some(n)) = (remaining, self.next.as_ref()) {
            if !n.continuation && n.dec.is_none() && rem < src_rate as u64 * 15 {
                let item = n.item.clone();
                match open_decoder(&item.path, item.start, item.end) {
                    Ok(d) => {
                        if let Some(n) = self.next.as_mut() {
                            n.dec = Some(d);
                        }
                    }
                    Err(e) => {
                        self.next = None;
                        self.next_known = false;
                        self.send_err(item.seq, format!("{e:#}"));
                    }
                }
            }
            if self.xfade_ms > 0 && self.gapless_eligible_for_xfade() {
                let xf = src_rate as u64 * self.xfade_ms as u64 / 1000;
                if rem <= xf && rem > 0 {
                    // Track shorter than the fade (or first check already inside it).
                    self.start_xfade(rem, &[]);
                    if self.xfade.is_some() {
                        return;
                    }
                } else if rem > xf {
                    xfade_at = Some((rem, xf));
                }
            }
        }
        let cur = self.cur.as_mut().unwrap();
        if cur.eof {
            self.handle_eof();
            return;
        }
        self.read_buf.clear();
        match cur.dec.read(&mut self.read_buf) {
            Ok(true) => {
                let ch = cur.dec.info().channels;
                let n = (self.read_buf.len() / ch) as u64;
                // Does this chunk cross the crossfade start? Split it exactly there.
                let split = xfade_at.filter(|&(rem, xf)| rem.saturating_sub(n) < xf).map(|(rem, xf)| ((rem - xf) as usize, xf));
                let keep = split.map_or(self.read_buf.len(), |(k, _)| k * ch);
                if let Some(p) = self.proc.as_mut() {
                    p.process(&self.read_buf[..keep], &mut self.pending);
                }
                if let Some((_, xf)) = split {
                    let carry = self.read_buf.split_off(keep);
                    self.start_xfade(xf, &carry);
                    if self.xfade.is_none() {
                        if let Some(p) = self.proc.as_mut() {
                            p.process(&carry, &mut self.pending);
                        }
                    }
                }
            }
            Ok(false) => {
                cur.eof = true;
                self.handle_eof();
            }
            Err(e) => {
                cur.eof = true;
                let seq = cur.item.seq;
                self.send_stream_err(seq, format!("{e:#}"));
                self.handle_eof();
            }
        }
    }

    fn gapless_eligible_for_xfade(&self) -> bool {
        let (Some(c), Some(n)) = (self.cur.as_ref(), self.next.as_ref()) else { return false };
        if n.continuation {
            return false;
        }
        // Same album → gapless-adjacent → never crossfade.
        !(c.item.album.is_some() && c.item.album == n.item.album)
    }

    fn end_stream(&mut self) {
        if let Some(p) = self.proc.as_mut() {
            p.flush(&mut self.pending);
        }
        if let Some(c) = self.cur.take() {
            self.push_marker(MarkerKind::Eos { seq: c.item.seq });
        }
        self.next = None;
        self.next_known = false;
    }

    fn handle_eof(&mut self) {
        if !self.next_known {
            return; // wait for SetNext
        }
        let Some(ns) = self.next.as_ref() else {
            self.end_stream();
            return;
        };
        if ns.continuation {
            let ns = self.next.take().unwrap();
            let cur = self.cur.as_mut().unwrap();
            cur.dec.set_end(ns.item.end);
            let info = cur.dec.info().clone();
            cur.item = ns.item;
            cur.eof = false;
            let (seq, rg, corr) = (cur.item.seq, cur.item.rg, cur.item.corr);
            self.next_known = false;
            self.push_marker(MarkerKind::Start { seq, start_sec: 0.0, rg, corr });
            let _ = self.msgs.send(DecMsg::Spliced { seq, info });
            return;
        }
        if !self.gapless {
            self.end_stream(); // controller starts the next track fresh
            return;
        }
        let Some(dec) = self.open_next_decoder() else { return };
        let info = dec.info().clone();
        if !self.compatible_next(&info) {
            drop(dec);
            self.end_stream(); // controller reopens the device at the new rate
            return;
        }
        let ns = self.next.take().unwrap();
        if !self.ensure_proc(&info) {
            self.send_err(ns.item.seq, "resampler setup failed".into());
            self.end_stream();
            return;
        }
        let (seq, rg, corr) = (ns.item.seq, ns.item.rg, ns.item.corr);
        self.push_marker(MarkerKind::Start { seq, start_sec: 0.0, rg, corr });
        self.cur = Some(Active { item: ns.item, dec, eof: false });
        self.next_known = false;
        let _ = self.msgs.send(DecMsg::Spliced { seq, info });
    }

    /// Begin a crossfade over the remaining `rem_src` source frames of the current track.
    /// `carry` = already-decoded current-track frames that belong to the fade region.
    fn start_xfade(&mut self, rem_src: u64, carry: &[f32]) {
        let Some(dec) = self.open_next_decoder() else { return };
        let info = dec.info().clone();
        if !self.compatible_next(&info) {
            if let Some(n) = self.next.as_mut() {
                n.dec = Some(dec); // keep it; EOF handling will end the stream
            }
            return;
        }
        let Some(o) = self.out.as_ref() else { return };
        let Ok(proc_b) = StreamProcessor::new(info.sample_rate, info.channels, o.fmt.rate, o.fmt.channels) else {
            return;
        };
        let src_rate = self.cur.as_ref().unwrap().dec.info().sample_rate;
        let total = (rem_src as f64 * o.fmt.rate as f64 / src_rate as f64).round().max(1.0) as u64;
        let ns = self.next.take().unwrap();
        let (seq, rg, corr) = (ns.item.seq, ns.item.rg, ns.item.corr);
        self.push_marker(MarkerKind::Start { seq, start_sec: 0.0, rg, corr });
        self.next_known = false;
        let _ = self.msgs.send(DecMsg::Spliced { seq, info });
        let mut xa = Vec::new();
        if let Some(p) = self.proc.as_mut() {
            p.process(carry, &mut xa);
        }
        self.xfade = Some(Xfade { b: Active { item: ns.item, dec, eof: false }, proc_b, total, done: 0, xa, xb: Vec::new() });
    }

    fn step_xfade(&mut self) {
        let ch = self.out.as_ref().map_or(2, |o| o.fmt.channels);
        let mut x = self.xfade.take().unwrap();
        let cur = self.cur.as_mut().unwrap();
        // Keep both accumulators fed (only A once B has ended — B shorter than the fade or a
        // decode error in B — otherwise nothing would make progress).
        if !cur.eof && (x.xa.len() <= x.xb.len() || x.b.eof) {
            self.read_buf.clear();
            match cur.dec.read(&mut self.read_buf) {
                Ok(true) => {
                    if let Some(p) = self.proc.as_mut() {
                        p.process(&self.read_buf, &mut x.xa);
                    }
                }
                _ => {
                    cur.eof = true;
                    if let Some(p) = self.proc.as_mut() {
                        p.flush(&mut x.xa);
                    }
                }
            }
        } else if !x.b.eof {
            self.read_buf.clear();
            match x.b.dec.read(&mut self.read_buf) {
                Ok(true) => x.proc_b.process(&self.read_buf, &mut x.xb),
                _ => x.b.eof = true,
            }
        }
        let a_done = cur.eof;
        let n = (x.xa.len().min(x.xb.len()) / ch) * ch;
        if n > 0 || a_done {
            let n = if a_done && x.b.eof { x.xa.len().min(x.xb.len()) / ch * ch } else { n };
            for f in 0..n / ch {
                let t = ((x.done + f as u64) as f64 / x.total as f64).min(1.0);
                let (ga, gb) = ((t * std::f64::consts::FRAC_PI_2).cos() as f32, (t * std::f64::consts::FRAC_PI_2).sin() as f32);
                for c in 0..ch {
                    let k = f * ch + c;
                    self.pending.push(x.xa[k] * ga + x.xb[k] * gb);
                }
            }
            x.done += (n / ch) as u64;
            x.xa.drain(..n);
            x.xb.drain(..n);
        }
        if a_done && x.xa.is_empty() {
            // Fade finished: B becomes the current stream.
            self.pending.extend_from_slice(&x.xb);
            self.cur = Some(x.b);
            self.proc = Some(x.proc_b);
            return;
        }
        if a_done && x.b.eof && !x.xa.is_empty() {
            // B shorter than the fade: flush A's remainder, still fading out.
            let frames = x.xa.len() / ch;
            for f in 0..frames {
                let t = ((x.done + f as u64) as f64 / x.total as f64).min(1.0);
                let ga = (t * std::f64::consts::FRAC_PI_2).cos() as f32;
                self.pending.extend(x.xa[f * ch..(f + 1) * ch].iter().map(|v| v * ga));
            }
            x.done += frames as u64;
            x.xa.clear();
        }
        self.xfade = Some(x);
    }
}
