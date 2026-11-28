//! Source → device format adaptation: channel mapping + sample-rate conversion.
//!
//! `StreamProcessor` runs in the decoder thread (never in the audio thread). It maps channels first
//! (mono → L/R, 5.1 → stereo downmix, extra device channels silent), then resamples when source
//! and device rates differ:
//! - rational ratios with a small reduced input block (every real pair: 44.1k→192k = 147:640,
//!   48k→44.1k, 176.4k→192k …) use rubato's synchronous FFT resampler — ≈1176-tap Blackman-Harris²
//!   anti-alias filter (passband to ≈ 0.98 × Nyquist), several times cheaper than the sinc path;
//! - anything else falls back to the asynchronous sinc resampler (256 taps, cubic interpolation).
//!
//! The resampler's startup delay is trimmed and its tail flushed at end of stream, so output
//! length = input length × ratio and gapless splicing stays aligned.
//! For gapless transitions between tracks of the same rate the *same* processor keeps running, so
//! the filter state carries across the boundary with no discontinuity.

use rubato::audioadapter_buffers::direct::InterleavedSlice;
use rubato::{Async, FixedAsync, FixedSync, Fft, Indexing, Resampler, SincInterpolationParameters, WindowFunction};

const CHUNK: usize = 1024;
/// Target FFT sub-chunk (input frames); longer = steeper anti-alias filter.
const FFT_SUB: usize = 1024;
/// Largest reduced input block (src / gcd) the FFT path accepts.
const FFT_MAX_BLOCK: usize = 1024;

fn gcd(mut a: u32, mut b: u32) -> u32 {
    while b != 0 {
        (a, b) = (b, a % b);
    }
    a
}

fn make_resampler(src: u32, dst: u32, ch: usize) -> anyhow::Result<Box<dyn Resampler<f32>>> {
    let block = (src / gcd(src, dst).max(1)) as usize;
    if block <= FFT_MAX_BLOCK {
        // An even FFT length keeps the filter centre on an integer input frame, so the reported
        // delay (fft_size_out / 2) is exact — odd lengths would shift the output by ½ input frame.
        let sub = FFT_SUB.div_ceil(2 * block) * 2 * block;
        match Fft::<f32>::new_custom(
            src as usize,
            dst as usize,
            sub * 2,
            2,
            ch,
            WindowFunction::BlackmanHarris2,
            FixedSync::Input,
        ) {
            Ok(r) => return Ok(Box::new(r)),
            Err(e) => log::warn!("fft resampler {src}→{dst}: {e}; using sinc"),
        }
    }
    let params = SincInterpolationParameters::new(256, WindowFunction::BlackmanHarris2);
    let r = Async::<f32>::new_sinc(dst as f64 / src as f64, 1.1, &params, CHUNK, ch, FixedAsync::Input)
        .map_err(|e| anyhow::anyhow!("resampler: {e}"))?;
    Ok(Box::new(r))
}

pub struct StreamProcessor {
    pub src_rate: u32,
    pub src_ch: usize,
    pub dst_rate: u32,
    pub dst_ch: usize,
    rs: Option<Box<dyn Resampler<f32>>>,
    inbuf: Vec<f32>,
    outbuf: Vec<f32>,
    mapped: Vec<f32>,
    pad: Vec<f32>,
    trim: usize,
    total_in: u64,
    total_out: u64,
}

impl StreamProcessor {
    pub fn new(src_rate: u32, src_ch: usize, dst_rate: u32, dst_ch: usize) -> anyhow::Result<Self> {
        anyhow::ensure!(src_rate > 0 && dst_rate > 0, "invalid sample rate {src_rate} → {dst_rate}");
        let rs = if src_rate != dst_rate { Some(make_resampler(src_rate, dst_rate, dst_ch.max(1))?) } else { None };
        let mut p = StreamProcessor {
            src_rate,
            src_ch: src_ch.max(1),
            dst_rate,
            dst_ch: dst_ch.max(1),
            outbuf: vec![0.0; rs.as_ref().map_or(0, |r| r.output_frames_max() * dst_ch.max(1))],
            rs,
            inbuf: Vec::new(),
            mapped: Vec::new(),
            pad: Vec::new(),
            trim: 0,
            total_in: 0,
            total_out: 0,
        };
        p.reset();
        Ok(p)
    }

    pub fn resampling(&self) -> bool {
        self.rs.is_some()
    }

    /// Can this processor continue seamlessly with a source of this format?
    pub fn compatible(&self, src_rate: u32, src_ch: usize) -> bool {
        self.src_rate == src_rate && self.src_ch == src_ch.max(1)
    }

    /// Device frames still owed for the input fed so far: what the resampler holds back (a
    /// partial block and its filter delay). When the next track is spliced into the same
    /// processor, its first frame does not come out "now" but this many output frames later —
    /// the segment boundary (track change, ReplayGain / auto-EQ switch) belongs there.
    pub fn backlog_frames(&self) -> u64 {
        if self.rs.is_none() {
            return 0;
        }
        let expected = (self.total_in as f64 * self.dst_rate as f64 / self.src_rate as f64).round() as u64;
        expected.saturating_sub(self.total_out)
    }

    pub fn reset(&mut self) {
        self.inbuf.clear();
        self.total_in = 0;
        self.total_out = 0;
        if let Some(r) = self.rs.as_mut() {
            r.reset();
            self.trim = r.output_delay();
        }
    }

    /// Feed interleaved source frames; appends device-format frames to `out`.
    pub fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        if self.rs.is_none() {
            map_channels(input, self.src_ch, self.dst_ch, out);
            return;
        }
        self.mapped.clear();
        map_channels(input, self.src_ch, self.dst_ch, &mut self.mapped);
        self.total_in += (self.mapped.len() / self.dst_ch) as u64;
        self.inbuf.extend_from_slice(&self.mapped);
        self.run(out, false);
    }

    /// End of stream: push out everything still inside the resampler.
    pub fn flush(&mut self, out: &mut Vec<f32>) {
        if self.rs.is_none() {
            return;
        }
        self.run(out, true);
        self.reset();
    }

    fn run(&mut self, out: &mut Vec<f32>, flush: bool) {
        let ch = self.dst_ch;
        let Some(rs) = self.rs.as_mut() else { return };
        let ratio = self.dst_rate as f64 / self.src_rate as f64;
        let expected = (self.total_in as f64 * ratio).round() as u64;
        let mut consumed = 0usize;
        loop {
            let need = rs.input_frames_next();
            let have = self.inbuf.len() / ch - consumed;
            let partial = if have >= need {
                None
            } else if flush {
                if self.total_out >= expected {
                    break;
                }
                Some(have)
            } else {
                break;
            };
            let out_cap = self.outbuf.len() / ch;
            let start = consumed * ch;
            let in_frames = partial.unwrap_or(need);
            // A partial (final) chunk is padded with silence to the full input size.
            let in_slice: &[f32] = if partial.is_some() {
                self.pad.clear();
                self.pad.extend_from_slice(&self.inbuf[start..start + in_frames * ch]);
                self.pad.resize(need * ch, 0.0);
                &self.pad
            } else {
                &self.inbuf[start..start + need * ch]
            };
            let (written, read) = {
                let Ok(input) = InterleavedSlice::new(in_slice, ch, need) else { break };
                let Ok(mut output) = InterleavedSlice::new_mut(&mut self.outbuf[..], ch, out_cap) else { break };
                let idx = partial.map(|p| Indexing::new().partial_len(p));
                match rs.process_into_buffer(&input, &mut output, idx.as_ref()) {
                    Ok((r, w)) => (w, r),
                    Err(e) => {
                        log::warn!("resampler error: {e}");
                        break;
                    }
                }
            };
            consumed += read.min(in_frames);
            let mut produced = &self.outbuf[..written * ch];
            if self.trim > 0 {
                let t = self.trim.min(written);
                self.trim -= t;
                produced = &produced[t * ch..];
            }
            let mut frames = produced.len() / ch;
            if flush {
                let left = expected.saturating_sub(self.total_out) as usize;
                frames = frames.min(left);
            }
            out.extend_from_slice(&produced[..frames * ch]);
            self.total_out += frames as u64;
            if partial.is_some() && flush && self.total_out >= expected {
                break;
            }
        }
        if consumed > 0 {
            let n = (consumed * ch).min(self.inbuf.len());
            self.inbuf.drain(..n);
        }
    }
}

/// Map interleaved frames from `src_ch` to `dst_ch` channels, appending to `out`.
pub fn map_channels(input: &[f32], src_ch: usize, dst_ch: usize, out: &mut Vec<f32>) {
    if src_ch == dst_ch {
        out.extend_from_slice(input);
        return;
    }
    let frames = input.len() / src_ch;
    out.reserve(frames * dst_ch);
    for f in input.chunks_exact(src_ch) {
        match (src_ch, dst_ch) {
            (1, _) => {
                out.push(f[0]);
                out.push(f[0]);
                out.extend(std::iter::repeat_n(0.0, dst_ch.saturating_sub(2)));
                if dst_ch == 1 {
                    out.pop();
                }
            }
            (2, 1) => out.push(0.5 * (f[0] + f[1])),
            (6, 2) | (8, 2) => {
                // FL FR FC LFE BL BR [SL SR]: ITU-style downmix, normalized to avoid clipping.
                const K: f32 = std::f32::consts::FRAC_1_SQRT_2;
                let norm = 1.0 / (1.0 + 2.0 * K);
                let (sl, sr) = if src_ch == 8 { (f[4] + f[6], f[5] + f[7]) } else { (f[4], f[5]) };
                out.push((f[0] + K * f[2] + K * sl) * norm);
                out.push((f[1] + K * f[2] + K * sr) * norm);
            }
            _ => {
                out.extend(f.iter().copied().chain(std::iter::repeat(0.0)).take(dst_ch));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resample_length_and_sine() {
        let mut p = StreamProcessor::new(44100, 2, 48000, 2).unwrap();
        let n = 44100;
        let input: Vec<f32> = (0..n)
            .flat_map(|i| {
                let v = (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / 44100.0).sin() * 0.5;
                [v, v]
            })
            .collect();
        let mut out = Vec::new();
        for c in input.chunks(2 * 777) {
            p.process(c, &mut out);
        }
        p.flush(&mut out);
        assert_eq!(out.len() / 2, 48000);
        // Mid-stream amplitude preserved and frequency right (zero crossings ≈ 2000/s).
        let mid = &out[2 * 10000..2 * 34000];
        let peak = mid.iter().fold(0f32, |a, b| a.max(b.abs()));
        assert!((peak - 0.5).abs() < 0.01, "{peak}");
        let zc = mid.as_chunks::<2>().0.windows(2).filter(|w| (w[0][0] < 0.0) != (w[1][0] < 0.0)).count();
        assert!((zc as i32 - 1000).abs() <= 2, "{zc}");
        // Alignment: delay trimmed → phase matches the ideal sine at 48k.
        let i = 20000;
        let ideal = (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / 48000.0).sin() * 0.5;
        // Within one output sample of the ideal phase (max slope 0.065/sample).
        assert!((out[2 * i] - ideal).abs() < 0.05, "{} vs {ideal}", out[2 * i]);
    }

    /// Length exact, amplitude kept, phase aligned (delay trimmed) for FFT and sinc paths.
    fn check_pair(src: u32, dst: u32, hz: f32, tol: f32) {
        let mut p = StreamProcessor::new(src, 2, dst, 2).unwrap();
        let n = src as usize; // 1 s
        let input: Vec<f32> =
            (0..n).flat_map(|i| [(2.0 * std::f32::consts::PI * hz * i as f32 / src as f32).sin() * 0.5; 2]).collect();
        let mut out = Vec::new();
        for c in input.chunks(2 * 1111) {
            p.process(c, &mut out);
        }
        p.flush(&mut out);
        assert_eq!(out.len() / 2, dst as usize, "{src}→{dst}");
        let mid = &out[2 * (dst as usize / 4)..2 * (dst as usize * 3 / 4)];
        let peak = mid.iter().fold(0f32, |a, b| a.max(b.abs()));
        assert!((peak - 0.5).abs() < 0.01, "{src}→{dst}: peak {peak}");
        let max_err = (dst as usize / 4..dst as usize * 3 / 4)
            .map(|i| (out[2 * i] - (2.0 * std::f32::consts::PI * hz * i as f32 / dst as f32).sin() * 0.5).abs())
            .fold(0f32, f32::max);
        assert!(max_err < tol, "{src}→{dst}: max error vs ideal {max_err}");
    }

    #[test]
    fn resampler_paths_are_exact_length_and_aligned() {
        // FFT path: sample-aligned and clean (< −54 dB error vs the ideal sine).
        check_pair(44100, 192000, 1000.0, 2e-3); // shared mode on the K11
        check_pair(192000, 44100, 3000.0, 2e-3); // downsampling
        check_pair(176400, 192000, 5000.0, 2e-3); // DSD→PCM at a 192k mix
        // Sinc fallback (gcd 1): within one output frame of the ideal phase.
        check_pair(44100, 44101, 1000.0, 0.08);
    }

    /// A track spliced into a running resampler starts `backlog_frames()` after what has been
    /// emitted so far (the resampler still holds the previous track's tail).
    #[test]
    fn backlog_locates_a_splice_in_the_output() {
        for (src, dst) in [(44100u32, 192000u32), (44100, 48000), (48000, 44100), (44100, 44100)] {
            let mut p = StreamProcessor::new(src, 2, dst, 2).unwrap();
            let mut out = Vec::new();
            let a = vec![0.1f32; 2 * 30_011]; // odd length: the splice is in the middle of a block
            for c in a.chunks(2 * 1000) {
                p.process(c, &mut out);
            }
            let backlog = p.backlog_frames() as usize;
            let boundary = out.len() / 2 + backlog; // where the next track's first frame will be
            if src == dst {
                assert_eq!(backlog, 0);
            } else {
                assert!(backlog > 0, "{src}→{dst}: a resampler always holds something back");
            }
            let b = vec![0.4f32; 2 * 20_000];
            for c in b.chunks(2 * 1000) {
                p.process(c, &mut out);
            }
            p.flush(&mut out);
            // the step 0.1 → 0.4 crosses the half-way level at the splice (linear-phase filter)
            let found = out.iter().step_by(2).position(|v| *v > 0.25).unwrap();
            assert!((found as i64 - boundary as i64).abs() <= 2, "{src}→{dst}: splice at {found}, predicted {boundary} (backlog {backlog})");
            assert_eq!(boundary, (30_011f64 * dst as f64 / src as f64).round() as usize);
        }
    }

    #[test]
    fn mono_to_stereo() {
        let mut o = Vec::new();
        map_channels(&[0.1, 0.2], 1, 2, &mut o);
        assert_eq!(o, vec![0.1, 0.1, 0.2, 0.2]);
    }
}
