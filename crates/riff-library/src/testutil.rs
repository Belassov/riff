//! Test helpers: tiny generated WAV files (hound) with optional RIFF INFO tags.

use std::path::Path;

/// Write a 16-bit stereo sine WAV of `secs` seconds.
pub fn write_wav(path: &Path, rate: u32, secs: f64) {
    write_wav_tagged(path, rate, secs, &[]);
}

/// Write a WAV and append a `LIST/INFO` chunk with the given tags
/// (`INAM` title, `IART` artist, `IPRD` album, `IPRT`/`ITRK` track number, `ICRD` date, `IGNR` genre).
pub fn write_wav_tagged(path: &Path, rate: u32, secs: f64, tags: &[(&[u8; 4], &str)]) {
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d).unwrap();
    }
    let spec = hound::WavSpec { channels: 2, sample_rate: rate, bits_per_sample: 16, sample_format: hound::SampleFormat::Int };
    let mut w = hound::WavWriter::create(path, spec).unwrap();
    let n = (rate as f64 * secs) as u32;
    for i in 0..n {
        let v = ((i as f32 * 440.0 * std::f32::consts::TAU / rate as f32).sin() * 3000.0) as i16;
        w.write_sample(v).unwrap();
        w.write_sample(v).unwrap();
    }
    w.finalize().unwrap();
    if tags.is_empty() {
        return;
    }
    let mut b = std::fs::read(path).unwrap();
    let mut info: Vec<u8> = b"INFO".to_vec();
    for (k, v) in tags {
        let mut val = v.as_bytes().to_vec();
        val.push(0);
        info.extend_from_slice(*k);
        info.extend_from_slice(&(val.len() as u32).to_le_bytes());
        info.extend_from_slice(&val);
        if val.len() % 2 == 1 {
            info.push(0);
        }
    }
    b.extend_from_slice(b"LIST");
    b.extend_from_slice(&(info.len() as u32).to_le_bytes());
    b.extend_from_slice(&info);
    let riff = (b.len() - 8) as u32;
    b[4..8].copy_from_slice(&riff.to_le_bytes());
    std::fs::write(path, b).unwrap();
}
