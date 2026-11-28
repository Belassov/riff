//! `spotify:track:<id>` as a riff-engine [`Decoder`].
//!
//! librespot session → `AudioItem` (metadata, files, availability, alternatives) → best file for the
//! configured bitrate (OGG Vorbis 320 → 160 → 96, then MP3) → audio key → `AudioFile` (CDN stream with
//! read-ahead + random access) → `AudioDecrypt` → skip Spotify's 0xa7-byte OGG header page →
//! the engine's own Symphonia decoder (`SymphoniaDecoder::open_source`). So gapless, seeking (OGG page
//! bisection over the decrypted stream), EQ, ReplayGain, viz and WASAPI work exactly like for files.
//!
//! The normalisation block of the Spotify header (offset 144) is stored per track and surfaces as the
//! track's ReplayGain values from the next resolve on (the engine resolves RG before opening).

use std::io::{self, Read, Seek, SeekFrom};
use std::sync::Arc;

use anyhow::{anyhow, bail, Context};
use librespot_audio::{AudioDecrypt, AudioFile, StreamLoaderController};
use librespot_core::audio_key::AudioKey;
use librespot_core::{FileId, SpotifyUri};
use librespot_metadata::audio::{AudioFileFormat, AudioFiles, AudioItem};
use riff_engine::decode::symph::SymphoniaDecoder;
use riff_engine::{Decoder, SourceInfo};

use crate::store::Norm;
use crate::Spotify;

/// Spotify prefixes its OGG files with a custom page of this length.
pub const SPOTIFY_OGG_HEADER_END: u64 = 0xa7;

/// Preference order for a configured bitrate.
pub fn format_order(bitrate: u32) -> &'static [AudioFileFormat] {
    use AudioFileFormat::*;
    match bitrate {
        96 => &[OGG_VORBIS_96, OGG_VORBIS_160, OGG_VORBIS_320, MP3_96, MP3_160, MP3_256, MP3_320],
        160 => &[OGG_VORBIS_160, OGG_VORBIS_96, OGG_VORBIS_320, MP3_160, MP3_96, MP3_256, MP3_320],
        _ => &[OGG_VORBIS_320, OGG_VORBIS_160, OGG_VORBIS_96, MP3_320, MP3_256, MP3_160, MP3_96],
    }
}

pub fn pick_format(files: &AudioFiles, bitrate: u32) -> Option<(AudioFileFormat, FileId)> {
    format_order(bitrate).iter().find_map(|f| files.get(f).map(|id| (*f, *id)))
}

/// Download rate hint for librespot's read-ahead (bytes/s), as librespot-playback uses.
pub fn bytes_per_second(f: AudioFileFormat) -> usize {
    use AudioFileFormat::*;
    let kbps = match f {
        OGG_VORBIS_96 | MP3_96 => 12,
        OGG_VORBIS_160 | MP3_160 | MP3_160_ENC => 20,
        OGG_VORBIS_320 | MP3_320 => 40,
        MP3_256 => 32,
        _ => 40,
    };
    kbps * 1024
}

pub fn kbps_of(f: AudioFileFormat) -> u32 {
    use AudioFileFormat::*;
    match f {
        OGG_VORBIS_96 | MP3_96 => 96,
        OGG_VORBIS_160 | MP3_160 | MP3_160_ENC => 160,
        MP3_256 => 256,
        _ => 320,
    }
}

/// A window `[offset, len)` of a seekable stream presented as a standalone stream.
pub struct Subfile<T> {
    inner: T,
    offset: u64,
    len: u64,
}

impl<T: Read + Seek> Subfile<T> {
    pub fn new(mut inner: T, offset: u64, total_len: u64) -> io::Result<Self> {
        inner.seek(SeekFrom::Start(offset))?;
        Ok(Subfile { inner, offset, len: total_len.saturating_sub(offset) })
    }
}

impl<T: Read> Read for Subfile<T> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.inner.read(buf)
    }
}

impl<T: Seek> Seek for Subfile<T> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        let abs = match pos {
            SeekFrom::Start(p) => SeekFrom::Start(p + self.offset),
            SeekFrom::End(p) => SeekFrom::Start((self.offset as i64 + self.len as i64 + p).max(self.offset as i64) as u64),
            SeekFrom::Current(p) => SeekFrom::Current(p),
        };
        let r = self.inner.seek(abs)?;
        Ok(r.saturating_sub(self.offset))
    }
}

impl<T: Read + Seek + Send + Sync> symphonia::core::io::MediaSource for Subfile<T> {
    fn is_seekable(&self) -> bool {
        true
    }
    fn byte_len(&self) -> Option<u64> {
        Some(self.len)
    }
}

/// librespot's file + loader handle after the async part of opening.
pub(crate) struct Opened {
    pub file: AudioFile,
    pub key: AudioKey,
    pub format: AudioFileFormat,
    pub duration_ms: u32,
    pub ctl: StreamLoaderController,
    /// URI actually played (an alternative when the original is unavailable in the region).
    pub played_uri: String,
}

impl Spotify {
    /// Async part: metadata, availability/alternatives, file choice, key, CDN stream.
    pub(crate) async fn open_stream(self: Arc<Self>, uri: String, bitrate: u32) -> anyhow::Result<Opened> {
        let session = self.session().await?;
        let spuri = SpotifyUri::from_uri(&uri).map_err(|e| anyhow!("bad uri {uri}: {e}"))?;
        let mut item = AudioItem::get_file(&session, spuri).await.map_err(|e| anyhow!("метаданные трека недоступны: {e}"))?;
        let usable = |i: &AudioItem| i.availability.is_ok() && pick_format(&i.files, bitrate).is_some();
        if !usable(&item) {
            let alts: Vec<SpotifyUri> = item.alternatives.as_ref().map(|a| a.0.clone()).unwrap_or_default();
            for alt in alts {
                if let Ok(a) = AudioItem::get_file(&session, alt).await {
                    if usable(&a) {
                        item = a;
                        break;
                    }
                }
            }
        }
        if let Err(r) = &item.availability {
            bail!("трек недоступен в вашем регионе или аккаунте ({r:?})");
        }
        let (format, file_id) = pick_format(&item.files, bitrate).ok_or_else(|| anyhow!("у трека нет поддерживаемого аудиофайла"))?;
        let track_id = match &item.track_id {
            SpotifyUri::Track { id } => *id,
            _ => bail!("не трек: {uri}"),
        };
        let key = session.audio_key().request(track_id, file_id).await.map_err(|e| {
            anyhow!("Spotify не выдал ключ расшифровки ({e}). Spotify ограничивает сторонние плееры (librespot) для части аккаунтов")
        })?;
        let file = AudioFile::open(&session, file_id, bytes_per_second(format)).await.map_err(|e| anyhow!("не удалось скачать трек: {e}"))?;
        let ctl = file.get_stream_loader_controller().map_err(|e| anyhow!("{e}"))?;
        Ok(Opened { file, key, format, duration_ms: item.duration_ms, ctl, played_uri: item.uri.clone() })
    }
}

pub struct SpotifyDecoder {
    inner: SymphoniaDecoder,
    info: SourceInfo,
    ctl: StreamLoaderController,
}

impl Drop for SpotifyDecoder {
    fn drop(&mut self) {
        self.ctl.close();
    }
}

/// Factory registered with riff-engine for the `spotify:` scheme.
pub fn open(sp: &Arc<Spotify>, uri: &str, start: f64, end: Option<f64>) -> anyhow::Result<Box<dyn Decoder>> {
    if !uri.starts_with("spotify:track:") {
        bail!("unsupported Spotify uri {uri}");
    }
    if !sp.is_logged_in() {
        bail!("Spotify: вход не выполнен");
    }
    let bitrate = sp.config().bitrate();
    let me = sp.clone();
    let u = uri.to_string();
    let t0 = std::time::Instant::now();
    let o = sp.run(async move { me.open_stream(u, bitrate).await })?;
    let Opened { file, key, format, duration_ms, ctl, played_uri } = o;
    let total = ctl.len() as u64;
    ctl.set_random_access_mode();
    let mut dec = AudioDecrypt::new(Some(key), file);
    let is_ogg = AudioFiles::is_ogg_vorbis(format);
    let (offset, ext) = if is_ogg { (SPOTIFY_OGG_HEADER_END, "ogg") } else { (0, "mp3") };
    if is_ogg {
        let mut b = [0u8; 16];
        if dec.seek(SeekFrom::Start(144)).is_ok() && dec.read_exact(&mut b).is_ok() {
            if let Some(n) = Norm::parse(&b) {
                sp.learn_norm(uri, n);
            }
        }
        // A refused/wrong key yields noise here instead of an OGG page: fail fast and clearly.
        let mut magic = [0u8; 4];
        dec.seek(SeekFrom::Start(offset)).context("seek")?;
        dec.read_exact(&mut magic).context("read header")?;
        if &magic != b"OggS" {
            bail!("поток не расшифрован (ключ отклонён Spotify)");
        }
    }
    let src = Subfile::new(dec, offset, total).context("seek")?;
    let inner = SymphoniaDecoder::open_source(Box::new(src), ext, start, end)?;
    ctl.set_stream_mode();
    let mut info = inner.info().clone();
    info.codec = format!("{} {}", if is_ogg { "Vorbis" } else { "MP3" }, kbps_of(format));
    if info.duration.is_none() && duration_ms > 0 {
        info.duration = Some((duration_ms as f64 / 1000.0 - start).max(0.0));
    }
    log::info!(
        "spotify: opened {} ({}) in {} ms{}",
        uri,
        info.codec,
        t0.elapsed().as_millis(),
        if played_uri != uri { format!(" via alternative {played_uri}") } else { String::new() }
    );
    Ok(Box::new(SpotifyDecoder { inner, info, ctl }))
}

impl Decoder for SpotifyDecoder {
    fn info(&self) -> &SourceInfo {
        &self.info
    }
    fn read(&mut self, out: &mut Vec<f32>) -> anyhow::Result<bool> {
        self.inner.read(out)
    }
    fn seek(&mut self, sec: f64) -> anyhow::Result<()> {
        self.ctl.set_random_access_mode();
        let r = self.inner.seek(sec);
        self.ctl.set_stream_mode();
        r
    }
    fn set_end(&mut self, end_abs: Option<f64>) {
        self.inner.set_end(end_abs);
        if let Some(d) = self.inner.info().duration {
            self.info.duration = Some(d);
        }
    }
    fn range_start(&self) -> f64 {
        self.inner.range_start()
    }
    fn remaining_frames(&self) -> Option<u64> {
        self.inner.remaining_frames()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::io::Cursor;

    #[test]
    fn subfile_window() {
        let data: Vec<u8> = (0..=255u8).collect();
        let mut s = Subfile::new(Cursor::new(data), 0xa7, 256).unwrap();
        let mut b = [0u8; 4];
        s.read_exact(&mut b).unwrap();
        assert_eq!(b, [0xa7, 0xa8, 0xa9, 0xaa]);
        assert_eq!(s.seek(SeekFrom::Start(0)).unwrap(), 0);
        s.read_exact(&mut b).unwrap();
        assert_eq!(b[0], 0xa7);
        assert_eq!(s.seek(SeekFrom::End(-1)).unwrap(), 256 - 0xa7 - 1);
        s.read_exact(&mut b[..1]).unwrap();
        assert_eq!(b[0], 255);
        assert_eq!(s.seek(SeekFrom::Current(-2)).unwrap(), 256 - 0xa7 - 2);
        assert_eq!(symphonia::core::io::MediaSource::byte_len(&s), Some(256 - 0xa7));
    }

    #[test]
    fn format_choice() {
        let mut m = HashMap::new();
        m.insert(AudioFileFormat::OGG_VORBIS_160, FileId([1; 20]));
        m.insert(AudioFileFormat::OGG_VORBIS_96, FileId([2; 20]));
        m.insert(AudioFileFormat::MP3_320, FileId([3; 20]));
        let f = AudioFiles(m);
        assert_eq!(pick_format(&f, 320).unwrap().0, AudioFileFormat::OGG_VORBIS_160);
        assert_eq!(pick_format(&f, 96).unwrap().0, AudioFileFormat::OGG_VORBIS_96);
        assert!(pick_format(&AudioFiles::default(), 320).is_none());
        assert_eq!(bytes_per_second(AudioFileFormat::OGG_VORBIS_320), 40 * 1024);
        assert_eq!(kbps_of(AudioFileFormat::OGG_VORBIS_160), 160);
    }
}
