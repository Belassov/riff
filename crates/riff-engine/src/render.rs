//! Output-thread side of the pipeline: pulls device-format samples from the ring, applies the DSP
//! chain and the transport fade, tracks what is *heard*, and reports segment boundaries.
//!
//! Real-time rules: no locks, no allocation, no IO. Everything here is preallocated in `new`.
//!
//! Heard-position model: every `render` call records (frames written, audio frames among them).
//! The device thread passes the current queue length (`queued`, i.e. WASAPI padding), so the frame
//! being played right now is `written − queued`. Mapping that back through the write history gives
//! the audio frame being heard, which (via segment records created at `Start` markers) gives
//! "track seq at second X". Boundary events (`Heard`, `Ended`) fire when that point is reached —
//! the UI therefore switches tracks exactly when the listener hears the switch.
//!
//! Transport: pause / seek fade the signal over 5 ms (seek = fade out old audio, flush, fade in
//! new). While paused the renderer writes silence and stops consuming the ring.

use crate::dsp::{DspChain, EqParams, HpParams};
use crate::pipeline::{AudioEvent, Marker, MarkerKind, OutCmd, Shared};
use crossbeam_channel::Sender;
use riff_core::now_ms;
use rtrb::{Consumer, Producer};
use std::sync::atomic::Ordering;
use std::sync::Arc;

#[derive(Clone, Copy, Default)]
struct Hist {
    w_start: u64,
    w_len: u64,
    a_start: u64,
    a_len: u64,
}

#[derive(Clone, Copy)]
struct SegRec {
    audio_at: u64,
    seq: u64,
    start_sec: f64,
    epoch: u32,
}

#[derive(Clone, Copy)]
enum NoteKind {
    Heard,
    Ended,
}

#[derive(Clone, Copy)]
struct Note {
    at_audio: u64,
    seq: u64,
    epoch: u32,
    kind: NoteKind,
}

const HIST: usize = 64;
const SEGS: usize = 8;
const NOTES: usize = 16;

fn newer(a: u32, b: u32) -> bool {
    (a.wrapping_sub(b) as i32) > 0
}

pub(crate) struct Renderer {
    ring: Consumer<f32>,
    markers: Consumer<Marker>,
    ctl: Consumer<OutCmd>,
    events: Sender<AudioEvent>,
    shared: Arc<Shared>,
    pub ch: usize,
    rate: u32,
    read_pos: u64,
    epoch: u32,
    want_epoch: u32,
    playing: bool,
    pending_flush: Option<u32>,
    tgain: f32,
    tstep: f32,
    audio_frames: u64,
    written_frames: u64,
    hist: [Hist; HIST],
    hist_i: usize,
    hist_n: usize,
    segs: [Option<SegRec>; SEGS],
    notes: [Option<Note>; NOTES],
    last_heard_audio: u64,
    dsp: DspChain,
    viz: Option<Producer<f32>>,
    /// True when the last block left the samples untouched (no DSP, no fade) — no dither needed.
    pub last_exact: bool,
}

pub(crate) struct RendererInit {
    pub ring: Consumer<f32>,
    pub markers: Consumer<Marker>,
    pub ctl: Consumer<OutCmd>,
    pub events: Sender<AudioEvent>,
    pub shared: Arc<Shared>,
    pub viz: Option<Producer<f32>>,
    pub rate: u32,
    pub channels: usize,
    pub rg: f32,
    pub volume: f32,
    pub eq: EqParams,
    pub hp: HpParams,
}

impl Renderer {
    pub fn new(i: RendererInit) -> Renderer {
        let fade = (i.rate / 200).max(1) as f32; // 5 ms
        Renderer {
            ring: i.ring,
            markers: i.markers,
            ctl: i.ctl,
            events: i.events,
            shared: i.shared,
            ch: i.channels.max(1),
            rate: i.rate,
            read_pos: 0,
            epoch: 0,
            want_epoch: 0,
            playing: false,
            pending_flush: None,
            tgain: 0.0,
            tstep: 1.0 / fade,
            audio_frames: 0,
            written_frames: 0,
            hist: [Hist::default(); HIST],
            hist_i: 0,
            hist_n: 0,
            segs: [None; SEGS],
            notes: [None; NOTES],
            last_heard_audio: 0,
            dsp: DspChain::with_hp(i.rate, i.channels, i.rg, i.volume, i.eq, i.hp),
            viz: i.viz,
            last_exact: true,
        }
    }

    fn drain_ctl(&mut self) {
        while let Ok(c) = self.ctl.pop() {
            match c {
                OutCmd::Play => self.playing = true,
                OutCmd::Pause => self.playing = false,
                OutCmd::Flush(e) => self.pending_flush = Some(e),
                OutCmd::Volume(v) => self.dsp.set_volume(v),
                OutCmd::Rg(g) => self.dsp.set_rg(g),
                OutCmd::Eq(p) => self.dsp.set_eq(p),
                OutCmd::Hp(p) => self.dsp.set_hp(p),
                OutCmd::Corr(c) => self.dsp.set_corr(c),
            }
        }
    }

    fn skip(&mut self, n: u64) -> u64 {
        let n = (n as usize).min(self.ring.slots());
        if n > 0 {
            if let Ok(c) = self.ring.read_chunk(n) {
                c.commit_all();
            }
            self.read_pos += n as u64;
        }
        n as u64
    }

    /// Discard stale samples until the `Start` marker of `want_epoch`.
    fn sync_epoch(&mut self) {
        loop {
            let m = match self.markers.peek() {
                Ok(m) => *m,
                Err(_) => {
                    let n = self.ring.slots() as u64;
                    if self.markers.peek().is_ok() {
                        continue; // marker appeared meanwhile: those samples may be fresh
                    }
                    self.skip(n);
                    return;
                }
            };
            if m.epoch == self.want_epoch {
                let need = m.at.saturating_sub(self.read_pos);
                if self.skip(need) < need {
                    return; // stale samples still arriving
                }
                self.epoch = self.want_epoch;
                self.segs = [None; SEGS];
                self.notes = [None; NOTES];
                return;
            } else if newer(m.epoch, self.want_epoch) {
                // Belongs to a flush we haven't been told about yet: everything before it is stale.
                let need = m.at.saturating_sub(self.read_pos);
                self.skip(need);
                return;
            } else {
                let _ = self.markers.pop();
            }
        }
    }

    fn add_note(&mut self, n: Note) {
        if let Some(slot) = self.notes.iter_mut().find(|s| s.is_none()) {
            *slot = Some(n);
        }
    }

    fn add_seg(&mut self, s: SegRec) {
        // Keep the newest SEGS records: drop the oldest when full.
        if let Some(slot) = self.segs.iter_mut().find(|x| x.is_none()) {
            *slot = Some(s);
            return;
        }
        let oldest = (0..SEGS).min_by_key(|&i| self.segs[i].map_or(0, |r| r.audio_at)).unwrap_or(0);
        self.segs[oldest] = Some(s);
    }

    /// Handle markers positioned exactly at `read_pos` (current epoch).
    fn handle_markers(&mut self) {
        while let Ok(m) = self.markers.peek() {
            let m = *m;
            if m.epoch != self.epoch {
                if newer(m.epoch, self.epoch) {
                    return; // barrier
                }
                let _ = self.markers.pop();
                continue;
            }
            if m.at > self.read_pos {
                return;
            }
            let _ = self.markers.pop();
            match m.kind {
                MarkerKind::Start { seq, start_sec, rg, corr } => {
                    // Per-track gain + auto-EQ switch on the boundary frame itself (gapless-safe).
                    self.dsp.set_rg(rg);
                    self.dsp.set_corr(corr);
                    self.add_seg(SegRec { audio_at: self.audio_frames, seq, start_sec, epoch: m.epoch });
                    self.add_note(Note { at_audio: self.audio_frames, seq, epoch: m.epoch, kind: NoteKind::Heard });
                }
                MarkerKind::Eos { seq } => {
                    self.add_note(Note { at_audio: self.audio_frames, seq, epoch: m.epoch, kind: NoteKind::Ended });
                }
            }
        }
    }

    fn heard_audio(&self, played: u64) -> u64 {
        let mut best: Option<u64> = None;
        for k in 0..self.hist_n {
            let h = &self.hist[(self.hist_i + HIST - 1 - k) % HIST];
            if played >= h.w_start + h.w_len {
                return best.unwrap_or(h.a_start + h.a_len);
            }
            if played >= h.w_start {
                return h.a_start + (played - h.w_start).min(h.a_len);
            }
            best = Some(h.a_start);
        }
        best.unwrap_or(0)
    }

    /// Fill `out` (interleaved f32, device channel count). `queued` = frames currently queued in the
    /// device (WASAPI padding) before this write. Returns the number of audio frames consumed.
    pub fn render(&mut self, out: &mut [f32], queued: u32) -> usize {
        self.drain_ctl();
        self.shared.latency_frames.store(queued, Ordering::Relaxed);
        let ch = self.ch;
        let frames_total = out.len() / ch;
        let played = self.written_frames.saturating_sub(queued as u64);
        let heard = self.heard_audio(played);
        let audio_start = self.audio_frames;
        // Silence and untouched audio are exact (no dither); DSP or a fade in progress is not.
        let mut exact = true;
        let mut i = 0;
        while i < out.len() {
            if let Some(e) = self.pending_flush {
                if self.tgain <= 0.0 {
                    self.want_epoch = e;
                    self.pending_flush = None;
                }
            }
            if self.epoch != self.want_epoch {
                self.sync_epoch();
            }
            let synced = self.epoch == self.want_epoch;
            let on = self.playing && self.pending_flush.is_none() && synced;
            if !on && self.tgain <= 0.0 {
                out[i..].fill(0.0);
                break;
            }
            if synced {
                self.handle_markers();
            }
            let mut n = out.len() - i;
            n = n.min(if synced { self.ring.slots() } else { 0 });
            if let Ok(m) = self.markers.peek() {
                if m.epoch == self.epoch && m.at > self.read_pos {
                    n = n.min((m.at - self.read_pos) as usize);
                } else {
                    n = 0; // marker at read_pos of a newer epoch → barrier
                }
            }
            if !on {
                let rem = (self.tgain / self.tstep).ceil().max(1.0) as usize;
                n = n.min(rem * ch);
            }
            n -= n % ch;
            if n == 0 {
                if !on {
                    self.tgain = 0.0; // nothing left to fade: it's silence anyway
                    continue;
                }
                out[i..].fill(0.0); // underrun or end of stream
                break;
            }
            if let Ok(c) = self.ring.read_chunk(n) {
                let (a, b) = c.as_slices();
                out[i..i + a.len()].copy_from_slice(a);
                out[i + a.len()..i + a.len() + b.len()].copy_from_slice(b);
                c.commit_all();
            }
            self.read_pos += n as u64;
            let block = &mut out[i..i + n];
            if !self.dsp.is_identity() {
                exact = false;
            }
            self.dsp.process(block);
            let target = if on { 1.0 } else { 0.0 };
            if self.tgain != target {
                exact = false;
                for f in block.chunks_exact_mut(ch) {
                    if self.tgain < target {
                        self.tgain = (self.tgain + self.tstep).min(1.0);
                    } else if self.tgain > target {
                        self.tgain = (self.tgain - self.tstep).max(0.0);
                    }
                    for s in f.iter_mut() {
                        *s *= self.tgain;
                    }
                }
            }
            self.audio_frames += (n / ch) as u64;
            i += n;
        }
        self.last_exact = exact;

        // Record this write for latency mapping.
        let a_len = self.audio_frames - audio_start;
        self.hist[self.hist_i] =
            Hist { w_start: self.written_frames, w_len: frames_total as u64, a_start: audio_start, a_len };
        self.hist_i = (self.hist_i + 1) % HIST;
        self.hist_n = (self.hist_n + 1).min(HIST);
        self.written_frames += frames_total as u64;

        self.publish(heard);
        self.feed_viz(out);
        a_len as usize
    }

    fn publish(&mut self, heard: u64) {
        // Deliver due notes in stream order (slots are not ordered).
        loop {
            let due = (0..NOTES)
                .filter(|&k| self.notes[k].is_some_and(|n| n.at_audio <= heard))
                .min_by_key(|&k| self.notes[k].map(|n| (n.at_audio, matches!(n.kind, NoteKind::Ended))));
            let Some(k) = due else { break };
            let n = self.notes[k].unwrap();
            let ev = match n.kind {
                NoteKind::Heard => AudioEvent::Heard { seq: n.seq, epoch: n.epoch },
                NoteKind::Ended => AudioEvent::Ended { seq: n.seq, epoch: n.epoch },
            };
            if self.events.try_send(ev).is_err() {
                break; // controller lagging: retry next period
            }
            self.notes[k] = None;
        }
        let seg = self
            .segs
            .iter()
            .flatten()
            .filter(|s| s.audio_at <= heard)
            .max_by_key(|s| s.audio_at)
            .copied();
        let audible = heard > self.last_heard_audio;
        self.last_heard_audio = heard;
        let sh = &self.shared;
        if let Some(s) = seg {
            let pos = s.start_sec + (heard - s.audio_at) as f64 / self.rate as f64;
            sh.heard_pos.store(pos.to_bits(), Ordering::Release);
            sh.heard_seq.store(s.seq, Ordering::Release);
            sh.heard_epoch.store(s.epoch, Ordering::Release);
            sh.heard_at.store(now_ms(), Ordering::Release);
        }
        sh.audible.store(audible, Ordering::Release);
    }

    fn feed_viz(&mut self, out: &[f32]) {
        if !self.shared.viz_enabled.load(Ordering::Relaxed) {
            return;
        }
        let Some(p) = self.viz.as_mut() else { return };
        let ch = self.ch;
        let frames = (out.len() / ch).min(p.slots() / 2);
        if frames == 0 {
            return;
        }
        if let Ok(mut c) = p.write_chunk(frames * 2) {
            let (a, b) = c.as_mut_slices();
            let mut k = 0;
            for f in out.chunks_exact(ch).take(frames) {
                let (l, r) = (f[0], if ch > 1 { f[1] } else { f[0] });
                for v in [l, r] {
                    if k < a.len() {
                        a[k] = v;
                    } else {
                        b[k - a.len()] = v;
                    }
                    k += 1;
                }
            }
            c.commit_all();
        }
    }
}
