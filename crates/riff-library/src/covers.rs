//! Cover art: source selection, F2K custom covers index, thumbnail generation + disk cache.
//!
//! Source priority for an album (resolved lazily on first `cover_bytes` request, memoized):
//!   (a) custom stylized cover from `custom_covers/album_covers` (F2K `byKey` → `bySlug` → file
//!       probe), then `custom_covers/artist_covers` (exact → slug → primary artist before
//!       feat./ft./,/&) — only when setting `custom_covers` is on (default on);
//!   (b) folder image chosen during the scan from the walk listing (cover/folder/front/album…,
//!       else the largest image; then a clear front cover in artwork sub-folders such as
//!       `Covers/`, `Artwork/`, `Scans/`) — stored in `albums.art_path`;
//!   (c) embedded picture of the first track that has one (`albums.art_track`), read via lofty.
//!
//! Thumbnails: size buckets 64/128/256/512/1024 (smallest bucket ≥ requested), aspect kept,
//! never upscaled, JPEG q88 (alpha flattened onto black), cached as
//! `covers/<coverKey>[-c]-<bucket>.jpg` (`-c` = custom source). Cover keys embed a hash of the
//! art source identity, so changed art produces a new key and stale cache files are never hit.
//! JPEG sources use DCT-domain downscaling (jpeg-decoder `scale`) before the resize, which keeps
//! typical misses well under 30 ms even for 3000 px scans.

use anyhow::{anyhow, Result};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

pub const BUCKETS: [u32; 5] = [64, 128, 256, 512, 1024];

/// Smallest bucket ≥ `size` (capped at 1024; 0 → 256).
pub fn bucket(size: u32) -> u32 {
    if size == 0 {
        return 256;
    }
    BUCKETS.iter().copied().find(|b| *b >= size).unwrap_or(1024)
}

#[derive(Debug, Clone)]
pub struct ImageEntry {
    pub path: PathBuf,
    pub size: u64,
    pub mtime: i64,
}

fn is_non_front(stem: &str) -> bool {
    [
        "back", "inner", "inlay", "booklet", "cd", "disc", "obi", "matrix", "tray", "insert", "spine", "gatefold", "sticker",
        "label", "poster", "lyric", "vinyl", "side", "artist", "photo",
    ]
    .iter()
    .any(|w| stem.contains(w))
}

/// Pick the folder image among a folder's image files: well-known names (cover, folder,
/// front, album…), then names starting with cover/front/album that are not back/inlay/cd…,
/// else the largest image (≥ 1 KB) that is not obviously a back/gatefold/booklet scan,
/// else the largest image.
pub fn pick_folder_art(images: &[ImageEntry]) -> Option<&ImageEntry> {
    let stem = |i: &ImageEntry| crate::util::stem(&i.path).to_lowercase();
    pick_front(images)
        .or_else(|| images.iter().filter(|i| i.size >= 1024 && !is_non_front(&stem(i))).max_by_key(|i| i.size))
        .or_else(|| images.iter().filter(|i| i.size >= 1024).max_by_key(|i| i.size))
}

/// Strict variant for artwork sub-folders (`Covers/`, `Artwork/`, `Scans/`): only images that
/// are clearly the front cover — never "the largest booklet page".
pub fn pick_front(images: &[ImageEntry]) -> Option<&ImageEntry> {
    const EXACT: [&str; 10] =
        ["cover", "folder", "front", "album", "albumart", "albumartlarge", "front_cover", "cover_front", "front cover", "cover front"];
    const PREFIX: [&str; 4] = ["cover", "front", "folder", "album"];
    let usable: Vec<&ImageEntry> = images.iter().filter(|i| i.size >= 1024).collect();
    let stem = |i: &ImageEntry| crate::util::stem(&i.path).to_lowercase();
    for name in EXACT {
        if let Some(i) = usable.iter().filter(|i| stem(i) == name).max_by_key(|i| i.size) {
            return Some(i);
        }
    }
    for p in PREFIX {
        if let Some(i) = usable.iter().filter(|i| stem(i).starts_with(p) && !is_non_front(&stem(i))).max_by_key(|i| i.size) {
            return Some(i);
        }
    }
    usable.into_iter().filter(|i| stem(i).contains("front") && !is_non_front(&stem(i))).max_by_key(|i| i.size)
}

/// In-memory index of F2K stylized covers copied into `custom_covers/`.
#[derive(Debug, Default)]
pub struct CustomCovers {
    album_dir: PathBuf,
    artist_dir: PathBuf,
    album_by_key: HashMap<String, String>,
    album_by_slug: HashMap<String, String>,
    album_files: HashSet<String>,
    artist_by_name: HashMap<String, String>,
    artist_by_slug: HashMap<String, String>,
    artist_files: HashSet<String>,
}

fn read_map(v: &serde_json::Value, field: &str) -> HashMap<String, String> {
    v.get(field)
        .and_then(|m| m.as_object())
        .map(|o| o.iter().filter_map(|(k, v)| v.as_str().map(|s| (k.to_lowercase(), s.to_string()))).collect())
        .unwrap_or_default()
}

fn list_png(dir: &Path) -> HashSet<String> {
    std::fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().to_lowercase())
                .filter(|n| n.ends_with(".png") || n.ends_with(".jpg") || n.ends_with(".webp"))
                .collect()
        })
        .unwrap_or_default()
}

impl CustomCovers {
    pub fn load(custom_dir: &Path) -> Self {
        let album_dir = custom_dir.join("album_covers");
        let artist_dir = custom_dir.join("artist_covers");
        let aj: serde_json::Value = std::fs::read(album_dir.join("index.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let rj: serde_json::Value = std::fs::read(artist_dir.join("index.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        CustomCovers {
            album_by_key: read_map(&aj, "byKey"),
            album_by_slug: read_map(&aj, "bySlug"),
            album_files: list_png(&album_dir),
            artist_by_name: read_map(&rj, "byArtist"),
            artist_by_slug: read_map(&rj, "slugMap"),
            artist_files: list_png(&artist_dir),
            album_dir,
            artist_dir,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.album_files.is_empty() && self.artist_files.is_empty()
    }

    fn existing(&self, dir: &Path, files: &HashSet<String>, name: &str) -> Option<PathBuf> {
        files.contains(&name.to_lowercase()).then(|| dir.join(name))
    }

    pub fn album(&self, artist: &str, album: &str) -> Option<PathBuf> {
        let (a, b) = (artist.trim().to_lowercase(), album.trim().to_lowercase());
        if a.is_empty() || b.is_empty() {
            return None;
        }
        if let Some(f) = self.album_by_key.get(&format!("{a}|{b}")) {
            if let Some(p) = self.existing(&self.album_dir, &self.album_files, f) {
                return Some(p);
            }
        }
        let full = format!("{}__{}", crate::util::slugify(&a), crate::util::slugify(&b));
        let short = crate::util::album_slug(&a, &b);
        for slug in [&full, &short] {
            if let Some(f) = self.album_by_slug.get(slug.as_str()) {
                if let Some(p) = self.existing(&self.album_dir, &self.album_files, f) {
                    return Some(p);
                }
            }
            if let Some(p) = self.existing(&self.album_dir, &self.album_files, &format!("{slug}.png")) {
                return Some(p);
            }
        }
        None
    }

    fn artist_once(&self, lower: &str) -> Option<PathBuf> {
        if lower.is_empty() {
            return None;
        }
        if let Some(f) = self.artist_by_name.get(lower) {
            if let Some(p) = self.existing(&self.artist_dir, &self.artist_files, f) {
                return Some(p);
            }
        }
        let slug = crate::util::slugify(lower);
        if slug.is_empty() {
            return None;
        }
        if let Some(f) = self.artist_by_slug.get(&slug) {
            if let Some(p) = self.existing(&self.artist_dir, &self.artist_files, f) {
                return Some(p);
            }
        }
        self.existing(&self.artist_dir, &self.artist_files, &format!("{slug}.png"))
    }

    pub fn artist(&self, artist: &str) -> Option<PathBuf> {
        let lower = artist.trim().to_lowercase();
        self.artist_once(&lower).or_else(|| {
            let p = primary_artist(&lower);
            (p != lower).then(|| self.artist_once(&p)).flatten()
        })
    }

    /// Album cover first, then artist fallback.
    pub fn lookup(&self, artist: &str, album: &str) -> Option<PathBuf> {
        self.album(artist, album).or_else(|| self.artist(artist))
    }
}

/// Primary artist before ` feat.`, ` ft.`, ` featuring`, `,` or `&`.
pub fn primary_artist(lower: &str) -> String {
    let mut cut = lower.len();
    for pat in [",", "&", " feat.", " feat ", " ft.", " ft ", " featuring "] {
        if let Some(i) = lower.find(pat) {
            cut = cut.min(i);
        }
    }
    lower[..cut].trim().to_string()
}

/// Where a cover comes from.
#[derive(Debug, Clone, PartialEq)]
pub enum ArtSource {
    /// Custom stylized cover file.
    Custom(PathBuf),
    /// Image file next to the music.
    File(PathBuf),
    /// Embedded picture of this audio file.
    Embedded(PathBuf),
}

impl ArtSource {
    pub fn load(&self) -> Option<Vec<u8>> {
        match self {
            ArtSource::Custom(p) | ArtSource::File(p) => std::fs::read(p).ok(),
            ArtSource::Embedded(p) => crate::tags::read_embedded_picture(p).map(|x| x.1),
        }
    }
    pub fn is_custom(&self) -> bool {
        matches!(self, ArtSource::Custom(_))
    }
}

/// Decoded RGB8 image.
struct Rgb {
    w: u32,
    h: u32,
    px: Vec<u8>,
}

fn decode_jpeg_scaled(bytes: &[u8], target: u32) -> Option<Rgb> {
    let mut d = jpeg_decoder::Decoder::new(bytes);
    let t = target.min(u16::MAX as u32) as u16;
    d.scale(t, t).ok()?;
    let data = d.decode().ok()?;
    let info = d.info()?;
    let (w, h) = (info.width as u32, info.height as u32);
    let px = match info.pixel_format {
        jpeg_decoder::PixelFormat::RGB24 => data,
        jpeg_decoder::PixelFormat::L8 => data.iter().flat_map(|v| [*v, *v, *v]).collect(),
        jpeg_decoder::PixelFormat::L16 => data.as_chunks::<2>().0.iter().flat_map(|c| [c[0], c[0], c[0]]).collect(),
        jpeg_decoder::PixelFormat::CMYK32 => data
            .as_chunks::<4>().0.iter()
            .flat_map(|c| {
                // Adobe CMYK JPEGs are stored inverted.
                let k = c[3] as u32;
                [(c[0] as u32 * k / 255) as u8, (c[1] as u32 * k / 255) as u8, (c[2] as u32 * k / 255) as u8]
            })
            .collect(),
    };
    if px.len() < (w * h * 3) as usize {
        return None;
    }
    Some(Rgb { w, h, px })
}

fn decode_any(bytes: &[u8], target: u32) -> Result<Rgb> {
    let fmt = image::guess_format(bytes).ok();
    if fmt == Some(image::ImageFormat::Jpeg) {
        if let Some(r) = decode_jpeg_scaled(bytes, target) {
            return Ok(r);
        }
    }
    let img = image::load_from_memory(bytes)?;
    let (w, h) = (img.width(), img.height());
    let px = if img.color().has_alpha() {
        let rgba = img.to_rgba8();
        rgba.pixels()
            .flat_map(|p| {
                let a = p[3] as u32;
                [(p[0] as u32 * a / 255) as u8, (p[1] as u32 * a / 255) as u8, (p[2] as u32 * a / 255) as u8]
            })
            .collect()
    } else {
        img.to_rgb8().into_raw()
    };
    Ok(Rgb { w, h, px })
}

/// Make a JPEG thumbnail whose longer side is ≤ `bucket` (never upscales).
pub fn make_thumb(bytes: &[u8], bucket: u32) -> Result<Vec<u8>> {
    make_thumb_q(bytes, bucket, 88)
}

/// `make_thumb` with an explicit JPEG quality.
pub fn make_thumb_q(bytes: &[u8], bucket: u32, quality: u8) -> Result<Vec<u8>> {
    use fast_image_resize as fr;
    let src = decode_any(bytes, bucket)?;
    if src.w == 0 || src.h == 0 {
        return Err(anyhow!("empty image"));
    }
    let scale = (bucket as f64 / src.w.max(src.h) as f64).min(1.0);
    let (dw, dh) = (((src.w as f64 * scale).round() as u32).max(1), ((src.h as f64 * scale).round() as u32).max(1));
    let px = if (dw, dh) == (src.w, src.h) {
        src.px
    } else {
        let s = fr::images::Image::from_vec_u8(src.w, src.h, src.px, fr::PixelType::U8x3)?;
        let mut d = fr::images::Image::new(dw, dh, fr::PixelType::U8x3);
        let opts = fr::ResizeOptions::new().resize_alg(fr::ResizeAlg::Convolution(fr::FilterType::CatmullRom));
        fr::Resizer::new().resize(&s, &mut d, &opts)?;
        d.into_vec()
    };
    let mut out = Vec::with_capacity((dw * dh / 4) as usize);
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality).encode(&px, dw, dh, image::ExtendedColorType::Rgb8)?;
    Ok(out)
}

/// Cache file for a key/source/bucket.
pub fn cache_path(cache_dir: &Path, key: &str, custom: bool, bucket: u32) -> PathBuf {
    let safe: String = key.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
    cache_dir.join(format!("{safe}{}-{bucket}.jpg", if custom { "-c" } else { "" }))
}

/// What a file name in the cover cache folder is, judged by its name alone.
#[derive(Debug, PartialEq)]
pub enum CacheFile<'a> {
    /// A thumbnail written by [`cached_thumb`]; the payload is the album's base cover key
    /// (`a<album id>-<8 hex>`).
    Thumb(&'a str),
    /// A temp file of a thumbnail write (current `….jpg.tmp<pid>-<n>` or old `….tmp<pid>` form).
    Temp,
}

/// Recognize the names this crate gives its cache files: `a<digits>-<8 hex>[…]-<bucket>.jpg` and
/// their temp files. Anything else in the folder is not ours — the pruner never touches it.
pub fn cache_file_kind(name: &str) -> Option<CacheFile<'_>> {
    let rest = name.strip_prefix('a')?;
    let digits = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 || digits > 18 {
        return None;
    }
    let after = rest[digits..].strip_prefix('-')?;
    let hex = after.get(..8)?;
    if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let base = &name[..1 + digits + 1 + 8];
    let tail = &after[8..];
    if tail.contains(".tmp") {
        return Some(CacheFile::Temp);
    }
    // `-<bucket>.jpg`, optionally preceded by `-c<8 hex>` (custom key) and/or `-c` (custom source)
    let stem = tail.strip_suffix(".jpg")?;
    let (mid, bucket) = stem.rsplit_once('-')?;
    let known_bucket = bucket.parse::<u32>().is_ok_and(|b| BUCKETS.contains(&b));
    let mid_ok = mid.split('-').skip(1).all(|p| p == "c" || (p.len() == 9 && p.starts_with('c') && p[1..].bytes().all(|b| b.is_ascii_hexdigit())));
    (known_bucket && (mid.is_empty() || (mid.starts_with('-') && mid_ok))).then_some(CacheFile::Thumb(base))
}

/// A complete JPEG: starts with SOI and ends with EOI. A cache file cut short by a crash or a
/// full disk fails this and is regenerated instead of being served forever.
fn is_whole_jpeg(b: &[u8]) -> bool {
    b.len() > 4 && b[..2] == [0xFF, 0xD8] && b[b.len() - 2..] == [0xFF, 0xD9]
}

/// 1024 px JPEG (q92) "master" of a custom cover, cached in `covers/custom/<stem>.jpg`.
/// Custom covers are 1280 px RGBA PNGs (~4 MB, ~60 ms to decode); one custom file serves many
/// albums (artist fallback), so every thumbnail is derived from this master (~5 ms).
pub fn custom_master(cache_dir: &Path, src: &Path) -> Option<Vec<u8>> {
    let folder = src.parent().map(crate::util::dir_name).unwrap_or_default();
    let mp = cache_dir.join("custom").join(format!("{folder}-{}.jpg", crate::util::stem(src)));
    if let Ok(b) = std::fs::read(&mp) {
        if is_whole_jpeg(&b) {
            return Some(b);
        }
    }
    let raw = std::fs::read(src).ok()?;
    let m = make_thumb_q(&raw, 1024, 92).ok()?;
    store_cache_file(&mp, &m);
    Some(m)
}

/// Write a cache file (temp + rename, through the write guard). Failing to cache is not an
/// error: the caller already has the bytes.
fn store_cache_file(path: &Path, bytes: &[u8]) {
    let res = match path.parent() {
        Some(d) => crate::fsguard::create_dir_all(d).and_then(|()| crate::fsguard::write_via_temp(path, bytes, false)),
        None => crate::fsguard::write_via_temp(path, bytes, false),
    };
    if let Err(e) = res {
        log::debug!("cover cache: cannot store {}: {e}", path.display());
    }
}

/// Sources larger than this go through the 1024 master thumbnail.
const MASTER_THRESHOLD: usize = 3 << 20;

/// Get-or-create a cached thumbnail. Returns JPEG bytes.
pub fn cached_thumb(cache_dir: &Path, key: &str, src: &ArtSource, size: u32) -> Option<Vec<u8>> {
    let b = bucket(size);
    let cp = cache_path(cache_dir, key, src.is_custom(), b);
    if let Ok(bytes) = std::fs::read(&cp) {
        if is_whole_jpeg(&bytes) {
            return Some(bytes);
        }
        log::warn!("cover cache: {} is damaged — regenerating", cp.display());
    }
    let raw = match src {
        ArtSource::Custom(p) => custom_master(cache_dir, p)?,
        _ => src.load()?,
    };
    // Huge sources (multi-MB scans, 100+ MB PNGs): decode once into the 1024 "master"
    // thumbnail and derive smaller buckets from it.
    let raw = if b < 1024 && raw.len() > MASTER_THRESHOLD {
        drop(raw);
        cached_thumb(cache_dir, key, src, 1024)?
    } else {
        raw
    };
    let thumb = match make_thumb(&raw, b) {
        Ok(t) => t,
        Err(e) => {
            log::warn!("thumbnail failed for {key}: {e}");
            return None;
        }
    };
    store_cache_file(&cp, &thumb);
    Some(thumb)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn buckets() {
        assert_eq!(bucket(10), 64);
        assert_eq!(bucket(64), 64);
        assert_eq!(bucket(65), 128);
        assert_eq!(bucket(300), 512);
        assert_eq!(bucket(5000), 1024);
    }

    #[test]
    fn picks_named_then_largest() {
        let e = |n: &str, s: u64| ImageEntry { path: PathBuf::from(n), size: s, mtime: 0 };
        let v = vec![e("scan1.jpg", 900_000), e("Cover.JPG", 50_000), e("back.jpg", 60_000)];
        assert_eq!(pick_folder_art(&v).unwrap().path, PathBuf::from("Cover.JPG"));
        let v = vec![e("Album1.jpg", 10_000), e("x.png", 90_000)];
        assert_eq!(pick_folder_art(&v).unwrap().path, PathBuf::from("Album1.jpg"));
        let v = vec![e("a.jpg", 10_000), e("b.png", 90_000), e("tiny.png", 10)];
        assert_eq!(pick_folder_art(&v).unwrap().path, PathBuf::from("b.png"));
        let v = vec![e("cover_back.jpg", 90_000), e("booklet1.jpg", 900_000), e("front_cover.jpg", 10_000)];
        assert_eq!(pick_front(&v).unwrap().path, PathBuf::from("front_cover.jpg"));
        let v = vec![e("cover_back.jpg", 90_000), e("booklet1.jpg", 900_000)];
        assert!(pick_front(&v).is_none());
    }

    #[test]
    fn cache_file_names() {
        assert_eq!(cache_file_kind("a12-deadbeef-256.jpg"), Some(CacheFile::Thumb("a12-deadbeef")));
        assert_eq!(cache_file_kind("a7-0011aabb-c1234abcd-c-1024.jpg"), Some(CacheFile::Thumb("a7-0011aabb")));
        assert_eq!(cache_file_kind("a7-0011aabb-c-64.jpg"), Some(CacheFile::Thumb("a7-0011aabb")));
        assert_eq!(cache_file_kind("a12-deadbeef-256.jpg.tmp4242-7"), Some(CacheFile::Temp));
        assert_eq!(cache_file_kind("a12-deadbeef-256.tmp4242"), Some(CacheFile::Temp));
        // what a music folder holds never looks like one of ours
        for other in ["cover.jpg", "album.jpg", "a.jpg", "a1.jpg", "a12-cover.jpg", "a12-deadbeef.jpg", "a12-deadbeef-300.jpg",
            "a12-deadbeef-x-256.jpg", "artist-12345678-256.jpg", "a12-deadbeef-256.png", "a12-дeadbeef-256.jpg", "x.tmp"]
        {
            assert_eq!(cache_file_kind(other), None, "{other}");
        }
        assert!(is_whole_jpeg(&[0xFF, 0xD8, 1, 2, 0xFF, 0xD9]));
        assert!(!is_whole_jpeg(&[0xFF, 0xD8, 1, 2, 3, 4]));
        assert!(!is_whole_jpeg(&[]));
    }

    #[test]
    fn primary() {
        assert_eq!(primary_artist("linkin park feat. jay-z"), "linkin park");
        assert_eq!(primary_artist("the chemical brothers & beck"), "the chemical brothers");
    }

    #[test]
    fn thumb_roundtrip() {
        let mut img = image::RgbaImage::new(300, 200);
        for (x, _y, p) in img.enumerate_pixels_mut() {
            *p = image::Rgba([x as u8, 100, 200, 128]);
        }
        let mut png = Vec::new();
        img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
        let t = make_thumb(&png, 128).unwrap();
        let back = image::load_from_memory(&t).unwrap();
        assert_eq!((back.width(), back.height()), (128, 85));
        // JPEG source, DCT scaling path
        let mut jpg = Vec::new();
        image::DynamicImage::ImageRgba8(img).to_rgb8().write_to(&mut std::io::Cursor::new(&mut jpg), image::ImageFormat::Jpeg).unwrap();
        let t = make_thumb(&jpg, 64).unwrap();
        let back = image::load_from_memory(&t).unwrap();
        assert_eq!(back.width(), 64);
    }
}
