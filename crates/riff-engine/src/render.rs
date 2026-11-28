//! Output-thread side of the pipeline: pulls device-format samples from the ring, applies the DSP
//! chain and the transport fade, tracks what is *heard*, and reports segment boundaries.
//!
//! Real-time rules: no allocation, no IO, no logging, no blocking. Everything here is preallocated
//! in `new`; commands and markers are plain `Copy` data from lock-free queues. The one exception
//! to "lock-free" is `events.try_send` (a few times per track): crossbeam takes its internal waker
//! mutex for a moment to wake the controller — it never waits for the controller itself.
//! `render_alloc_tests` (below) runs the whole path under an allocation guard.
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

use crate::dsp::{CrossfeedParams, DspChain, EqParams, HpParams};
use crate::pipeline::{AudioEvent, Marker, MarkerKind, OutCmd, Shared, VizClock};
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
    /// Frames written into the viz ring so far (the viz thread counts what it drains the same way).
    viz_fed: u64,
    /// True when the last block left the samples untouched (no DSP, no fade) — no dither needed.
    pub last_exact: bool,
    /// Audio of the current stream has been consumed and no `Eos` was seen since: an empty ring
    /// now is an underrun (the producer fell behind), not the end of the stream.
    flowing: bool,
    /// Inside a dry spell (one underrun event is counted per spell).
    starving: bool,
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
    pub crossfeed: CrossfeedParams,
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
            dsp: DspChain::with_stages(i.rate, i.channels, i.rg, i.volume, i.eq, i.hp, i.crossfeed),
            viz: i.viz,
            viz_fed: 0,
            last_exact: true,
            flowing: false,
            starving: false,
        }
    }

    /// The atomics shared with the controller (the device loop records its timing there).
    pub fn shared(&self) -> &Shared {
        &self.shared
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
                OutCmd::Crossfeed(p) => self.dsp.set_crossfeed(p),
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
            // Only (epoch, at) are looked at: a marker is ~4 kB (it carries the track's correction).
            let (m_epoch, m_at) = match self.markers.peek() {
                Ok(m) => (m.epoch, m.at),
                Err(_) => {
                    let n = self.ring.slots() as u64;
                    if self.markers.peek().is_ok() {
                        continue; // marker appeared meanwhile: those samples may be fresh
                    }
                    self.skip(n);
                    return;
                }
            };
            if m_epoch == self.want_epoch {
                let need = m_at.saturating_sub(self.read_pos);
                if self.skip(need) < need {
                    return; // stale samples still arriving
                }
                self.epoch = self.want_epoch;
                self.segs = [None; SEGS];
                self.notes = [None; NOTES];
                self.flowing = false;
                self.starving = false;
                return;
            } else if newer(m_epoch, self.want_epoch) {
                // Belongs to a flush we haven't been told about yet: everything before it is stale.
                let need = m_at.saturating_sub(self.read_pos);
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
            let (m_epoch, m_at) = (m.epoch, m.at);
            if m_epoch != self.epoch {
                if newer(m_epoch, self.epoch) {
                    return; // barrier
                }
                let _ = self.markers.pop();
                continue;
            }
            if m_at > self.read_pos {
                return;
            }
            let Ok(m) = self.markers.pop() else { return };
            match m.kind {
                MarkerKind::Start { seq, start_sec, rg, corr } => {
                    // Per-track gain + auto-EQ switch on the boundary frame itself (gapless-safe).
                    self.dsp.set_rg(rg);
                    self.dsp.set_corr(corr);
                    self.add_seg(SegRec { audio_at: self.audio_frames, seq, start_sec, epoch: m.epoch });
                    self.add_note(Note { at_audio: self.audio_frames, seq, epoch: m.epoch, kind: NoteKind::Heard });
                }
                MarkerKind::Eos { seq } => {
                    self.flowing = false; // an empty ring after this is the end, not an underrun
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
                // Underrun or end of stream. A dry ring in the middle of a stream (audio was
                // flowing, no `Eos`, no flush barrier) is an underrun: count it.
                if self.flowing && synced && self.ring.slots() < ch {
                    if !self.starving {
                        self.starving = true;
                        self.shared.underruns.fetch_add(1, Ordering::Relaxed);
                    }
                    self.shared.underrun_frames.fetch_add(((out.len() - i) / ch) as u64, Ordering::Relaxed);
                }
                out[i..].fill(0.0);
                break;
            }
            self.flowing = true;
            self.starving = false;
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
        self.feed_viz(out, queued as u64 + frames_total as u64);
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
        // One consistent snapshot (sequence lock): readers never mix two tracks at a boundary.
        let pos = seg.map(|s| (s.epoch, s.seq, s.start_sec + (heard - s.audio_at) as f64 / self.rate as f64, now_ms()));
        self.shared.publish_heard(pos, audible);
    }

    /// Copy the block to the viz ring and publish what is audible now in that stream's terms:
    /// `queued_after` = frames in the device queue once this block is in (the newest of them is
    /// the last frame of `out`; the oldest is being played right now).
    fn feed_viz(&mut self, out: &[f32], queued_after: u64) {
        if !self.shared.viz_enabled.load(Ordering::Relaxed) {
            return;
        }
        let Some(p) = self.viz.as_mut() else { return };
        let ch = self.ch;
        let frames = (out.len() / ch).min(p.slots() / 2);
        let heard = (self.viz_fed + frames as u64).saturating_sub(queued_after);
        self.shared.viz_clock.store(VizClock::pack(heard, VizClock::ticks()), Ordering::Release);
        if frames == 0 {
            return;
        }
        self.viz_fed += frames as u64;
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

/// The render path under the allocation guard (`alloc_guard.rs`): every stage engaged, parameter
/// blocks arriving between periods, a gapless boundary with a different per-track correction,
/// the end of the stream, an underrun, a pause and a seek — and not one heap operation.
#[cfg(test)]
mod render_alloc_tests {
    use super::*;
    use crate::dsp::headphone::{correction, AutoEq};
    use crate::dsp::TrackCorr;
    use crate::pipeline::{CTL_CAP, MARKER_CAP};
    use riff_core::{CrossfeedLevel, EqState, PeqFilter, PeqKind};
    use rtrb::RingBuffer;

    #[test]
    fn render_does_not_touch_the_heap() {
        let (rate, ch) = (48000u32, 2usize);
        let fs = rate as f64;
        let (mut ring_p, ring_c) = RingBuffer::<f32>::new(rate as usize * ch);
        let (mut mark_p, mark_c) = RingBuffer::<Marker>::new(MARKER_CAP);
        let (mut ctl_p, ctl_c) = RingBuffer::<OutCmd>::new(CTL_CAP);
        let (viz_p, mut viz_c) = RingBuffer::<f32>::new(32768);
        let (ev_tx, ev_rx) = crossbeam_channel::bounded::<AudioEvent>(256);
        // A receiver blocked in `recv`, like the engine thread: `try_send` has to wake it.
        let events = std::thread::spawn(move || ev_rx.iter().collect::<Vec<_>>());
        let shared = Arc::new(Shared::new());
        shared.viz_enabled.store(true, Ordering::Release);
        let eq = |pre: f32| EqParams::from_state(&EqState { enabled: true, preamp: pre, bands: vec![4.0, 3.0, 1.0, -1.0, -2.0, -1.0, 1.0, 3.0, 4.0, 4.0], preset: "Rock".into() }, rate);
        let hp = |g: f32| {
            HpParams::from_filters(
                &[
                    PeqFilter { kind: PeqKind::LowShelf, freq_hz: 105.0, q: 0.7, gain_db: g },
                    PeqFilter { kind: PeqKind::Peaking, freq_hz: 3000.0, q: 2.0, gain_db: -4.0 },
                ],
                fs,
            )
        };
        let corr = |band: usize, db: f32, hp: &HpParams| {
            let mut a = AutoEq::default();
            a.bands_db[band] = db;
            correction(hp, Some((&a, 1.0)), fs)
        };
        let mut r = Renderer::new(RendererInit {
            ring: ring_c,
            markers: mark_c,
            ctl: ctl_c,
            events: ev_tx,
            shared: shared.clone(),
            viz: Some(viz_p),
            rate,
            channels: ch,
            rg: 1.0,
            volume: 1.0,
            eq: eq(6.0),
            hp: hp(5.0),
            crossfeed: CrossfeedParams::from_level(CrossfeedLevel::Medium, fs),
        });
        // Epoch 1: two segments (a gapless boundary: other ReplayGain + auto-EQ), then the end.
        let frames = 30_000usize;
        let noise = |i: usize| (((i * 7919) % 2000) as f32 / 1000.0 - 1.0) * 0.95;
        ctl_p.push(OutCmd::Flush(1)).unwrap();
        ctl_p.push(OutCmd::Play).unwrap();
        mark_p.push(Marker { at: 0, epoch: 1, kind: MarkerKind::Start { seq: 1, start_sec: 0.0, rg: 1.6, corr: corr(2, 6.0, &hp(5.0)) } }).unwrap();
        mark_p.push(Marker { at: (20_000 * ch) as u64, epoch: 1, kind: MarkerKind::Start { seq: 2, start_sec: 0.0, rg: 0.8, corr: corr(7, -5.0, &hp(5.0)) } }).unwrap();
        mark_p.push(Marker { at: (frames * ch) as u64, epoch: 1, kind: MarkerKind::Eos { seq: 2 } }).unwrap();
        for i in 0..frames * ch {
            ring_p.push(noise(i)).unwrap();
        }
        let mut out = vec![0f32; 480 * ch];
        let mut rendered = 0usize;
        for k in 0..100 {
            // Parameter blocks are built and queued by the controller (outside the guard) …
            let cmd = match k % 10 {
                1 => Some(OutCmd::Volume(0.6 + 0.04 * (k % 7) as f32)),
                2 => Some(OutCmd::Eq(eq((k % 5) as f32))),
                3 => Some(OutCmd::Hp(hp(2.0 + (k % 4) as f32))),
                4 => Some(OutCmd::Corr(corr(k % 10, 3.0, &hp(5.0)))),
                5 => Some(OutCmd::Crossfeed(CrossfeedParams::from_level(if k % 20 < 10 { CrossfeedLevel::Strong } else { CrossfeedLevel::Off }, fs))),
                6 => Some(OutCmd::Rg(1.2)),
                7 if k == 47 => Some(OutCmd::Pause),
                8 if k == 48 => Some(OutCmd::Play),
                _ => None,
            };
            if let Some(c) = cmd {
                ctl_p.push(c).unwrap();
            }
            // … the audio thread only applies them.
            let guard = crate::alloc_guard::forbid();
            rendered += r.render(&mut out, 0);
            assert_eq!(guard.hits(), 0, "heap use in render period {k}");
            drop(guard);
            assert!(out.iter().all(|v| v.is_finite() && v.abs() <= 1.0), "period {k}");
            while viz_c.pop().is_ok() {}
        }
        assert_eq!(rendered, frames, "the whole stream was rendered");
        // A seek (new epoch) with nothing queued yet, then audio again — still no heap use.
        ctl_p.push(OutCmd::Flush(2)).unwrap();
        mark_p.push(Marker { at: (frames * ch) as u64, epoch: 2, kind: MarkerKind::Start { seq: 3, start_sec: 12.0, rg: 1.0, corr: TrackCorr::OFF } }).unwrap();
        for i in 0..4800 * ch {
            ring_p.push(noise(i)).unwrap();
        }
        for k in 0..20 {
            let guard = crate::alloc_guard::forbid();
            r.render(&mut out, 0); // the last ones run dry: an underrun
            assert_eq!(guard.hits(), 0, "heap use after the seek, period {k}");
        }
        assert_eq!(shared.underruns.load(Ordering::Relaxed), 1, "the dry ring after the seek is one underrun; the end of the stream before it is none");
        drop(r); // closes the event channel
        let ev = events.join().unwrap();
        assert_eq!(
            ev,
            vec![
                AudioEvent::Heard { seq: 1, epoch: 1 },
                AudioEvent::Heard { seq: 2, epoch: 1 },
                AudioEvent::Ended { seq: 2, epoch: 1 },
                AudioEvent::Heard { seq: 3, epoch: 2 }
            ]
        );
        let (epoch, seq, pos, _, _) = shared.heard();
        assert_eq!((epoch, seq), (2, 3));
        assert!((pos - 12.1).abs() < 0.02, "{pos}");
    }

    /// The viz clock names the frame of the viz stream that is audible right after a write: the
    /// whole device queue (what was queued before + this block) lies ahead of it. Exclusive-mode
    /// shape: a 20 ms buffer per period, the other buffer still playing (`queued` = one buffer).
    #[test]
    fn viz_clock_is_the_oldest_queued_frame() {
        let (rate, ch, buf) = (48000u32, 2usize, 960usize);
        let (mut ring_p, ring_c) = RingBuffer::<f32>::new(rate as usize * ch);
        let (mut mark_p, mark_c) = RingBuffer::<Marker>::new(MARKER_CAP);
        let (mut ctl_p, ctl_c) = RingBuffer::<OutCmd>::new(CTL_CAP);
        let (viz_p, mut viz_c) = RingBuffer::<f32>::new(32768);
        let (ev_tx, _ev_rx) = crossbeam_channel::bounded::<AudioEvent>(256);
        let shared = Arc::new(Shared::new());
        shared.viz_enabled.store(true, Ordering::Release);
        let fs = rate as f64;
        let mut r = Renderer::new(RendererInit {
            ring: ring_c,
            markers: mark_c,
            ctl: ctl_c,
            events: ev_tx,
            shared: shared.clone(),
            viz: Some(viz_p),
            rate,
            channels: ch,
            rg: 1.0,
            volume: 1.0,
            eq: EqParams::from_state(&EqState::default(), rate),
            hp: HpParams::from_filters(&[], fs),
            crossfeed: CrossfeedParams::from_level(CrossfeedLevel::Off, fs),
        });
        ctl_p.push(OutCmd::Flush(1)).unwrap();
        ctl_p.push(OutCmd::Play).unwrap();
        mark_p.push(Marker { at: 0, epoch: 1, kind: MarkerKind::Start { seq: 1, start_sec: 0.0, rg: 1.0, corr: TrackCorr::OFF } }).unwrap();
        for i in 0..20 * buf * ch {
            ring_p.push((i % 100) as f32 / 1000.0).unwrap();
        }
        let mut out = vec![0f32; buf * ch];
        r.render(&mut out, 0); // prefill: nothing queued before
        let heard = |sh: &Shared| sh.viz_clock.load(Ordering::Acquire) >> 24;
        assert_eq!(heard(&shared), 0, "prefill: the device plays its first frame next");
        let mut drained = 0u64;
        for k in 1..10u64 {
            r.render(&mut out, buf as u32);
            drained += (viz_c.slots() / 2) as u64;
            while viz_c.pop().is_ok() {}
            // fed (k+1) buffers; two are in the device: the one playing + this one
            assert_eq!(heard(&shared), (k - 1) * buf as u64, "period {k}");
            assert_eq!(drained, (k + 1) * buf as u64);
        }
    }
}
