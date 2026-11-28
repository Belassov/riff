//! f32 → device sample format conversion.
//!
//! Integer outputs are scaled by 2^(valid_bits−1), rounded and clamped, then left-justified in the
//! container (24-in-32 = value << 8). For a bit-exact block (DSP identity) integer sources survive
//! this unchanged, e.g. a 24-bit FLAC sample → f32 (exact) → i32 (exact). TPDF dither (±1 LSB) is
//! added only for ≤16-bit outputs and only when the block was actually processed.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SampleFormat {
    F32,
    I16,
    /// Packed 3-byte little endian.
    I24,
    /// 32-bit container with `valid` significant bits (24 or 32).
    I32 { valid: u16 },
}

impl SampleFormat {
    pub fn bytes(&self) -> usize {
        match self {
            SampleFormat::F32 => 4,
            SampleFormat::I16 => 2,
            SampleFormat::I24 => 3,
            SampleFormat::I32 { .. } => 4,
        }
    }

    /// Significant bits (what OutputInfo reports as bit depth).
    pub fn valid_bits(&self) -> u32 {
        match self {
            SampleFormat::F32 => 32,
            SampleFormat::I16 => 16,
            SampleFormat::I24 => 24,
            SampleFormat::I32 { valid } => *valid as u32,
        }
    }
}

pub struct Converter {
    pub fmt: SampleFormat,
    rng: u32,
}

impl Converter {
    pub fn new(fmt: SampleFormat) -> Converter {
        Converter { fmt, rng: 0x1234_5678 }
    }

    #[inline]
    fn rand(&mut self) -> f32 {
        // xorshift32 → [0,1)
        let mut x = self.rng;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.rng = x;
        (x >> 8) as f32 / (1u32 << 24) as f32
    }

    /// Convert `src` (interleaved f32) into `dst` bytes. `dst.len()` must be `src.len() * bytes()`.
    pub fn write(&mut self, src: &[f32], dst: &mut [u8], dither: bool) {
        // NaN / Inf never reach a device: `clamp` keeps a NaN (shared-mode float would hand it to
        // the Windows audio engine) and turns Inf into a full-scale click. Both become silence.
        #[inline]
        fn fin(s: f32) -> f32 {
            if s.is_finite() {
                s
            } else {
                0.0
            }
        }
        match self.fmt {
            SampleFormat::F32 => {
                for (s, d) in src.iter().zip(dst.as_chunks_mut::<4>().0.iter_mut()) {
                    d.copy_from_slice(&fin(*s).clamp(-1.0, 1.0).to_le_bytes());
                }
            }
            SampleFormat::I16 => {
                for (s, d) in src.iter().zip(dst.as_chunks_mut::<2>().0.iter_mut()) {
                    let mut v = fin(*s) * 32768.0;
                    if dither {
                        v += self.rand() - self.rand();
                    }
                    let q = v.round().clamp(-32768.0, 32767.0) as i16;
                    d.copy_from_slice(&q.to_le_bytes());
                }
            }
            SampleFormat::I24 => {
                for (s, d) in src.iter().zip(dst.as_chunks_mut::<3>().0.iter_mut()) {
                    let q = (fin(*s) as f64 * 8_388_608.0).round().clamp(-8_388_608.0, 8_388_607.0) as i32;
                    let b = q.to_le_bytes();
                    d.copy_from_slice(&b[..3]);
                }
            }
            SampleFormat::I32 { valid } => {
                let valid = valid.clamp(16, 32) as i32;
                let scale = (1u64 << (valid - 1)) as f64;
                let max = scale - 1.0;
                let shift = 32 - valid;
                for (s, d) in src.iter().zip(dst.as_chunks_mut::<4>().0.iter_mut()) {
                    let q = (fin(*s) as f64 * scale).round().clamp(-scale, max) as i64;
                    let v = (q << shift) as i32;
                    d.copy_from_slice(&v.to_le_bytes());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn int24_roundtrip_is_exact() {
        let mut c = Converter::new(SampleFormat::I32 { valid: 24 });
        let samples: Vec<i32> = vec![0, 1, -1, 8_388_607, -8_388_608, 123_456, -654_321];
        let f: Vec<f32> = samples.iter().map(|&s| s as f32 / 8_388_608.0).collect();
        let mut out = vec![0u8; f.len() * 4];
        c.write(&f, &mut out, false);
        for (i, ch) in out.as_chunks::<4>().0.iter().enumerate() {
            let v = i32::from_le_bytes(*ch) >> 8;
            assert_eq!(v, samples[i]);
        }
    }

    #[test]
    fn non_finite_samples_become_silence_in_every_format() {
        let src = [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, 0.5, 2.0, -2.0];
        let mut c = Converter::new(SampleFormat::F32);
        let mut out = vec![0u8; src.len() * 4];
        c.write(&src, &mut out, false);
        let back: Vec<f32> = out.as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes(*b)).collect();
        assert_eq!(back, vec![0.0, 0.0, 0.0, 0.5, 1.0, -1.0]);
        let mut c = Converter::new(SampleFormat::I16);
        let mut out = vec![0u8; src.len() * 2];
        c.write(&src, &mut out, true);
        let back: Vec<i16> = out.as_chunks::<2>().0.iter().map(|b| i16::from_le_bytes(*b)).collect();
        assert!(back[..3].iter().all(|v| v.abs() <= 1), "{back:?}"); // ± dither LSB
        assert_eq!(&back[4..], &[32767, -32768]);
        for fmt in [SampleFormat::I24, SampleFormat::I32 { valid: 24 }, SampleFormat::I32 { valid: 32 }] {
            let mut c = Converter::new(fmt);
            let mut out = vec![0xFFu8; src.len() * fmt.bytes()];
            c.write(&src, &mut out, false);
            assert!(out[..3 * fmt.bytes()].iter().all(|b| *b == 0), "{fmt:?}");
        }
    }

    #[test]
    fn int16_exact_without_dither() {
        let mut c = Converter::new(SampleFormat::I16);
        let s: Vec<f32> = [-32768i16, -1, 0, 1, 32767].iter().map(|&v| v as f32 / 32768.0).collect();
        let mut out = vec![0u8; s.len() * 2];
        c.write(&s, &mut out, false);
        let back: Vec<i16> = out.as_chunks::<2>().0.iter().map(|b| i16::from_le_bytes(*b)).collect();
        assert_eq!(back, vec![-32768, -1, 0, 1, 32767]);
    }
}
