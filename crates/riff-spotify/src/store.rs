//! On-disk state in `data/spotify/`:
//!
//! ```text
//! data/spotify/
//!   token.json          keymaster OAuth token (access + refresh)      — secret, never logged
//!   token_webapi.json   token of the user's own Client ID (optional)   — secret
//!   credentials.json    librespot reusable credentials (auth blob)     — secret
//!   config.json         { enabled, clientId, bitrate } — `enabled` mirrors the UI's «Spotify» switch
//!   connecting          crash guard: number of session connects that never came back (see lib.rs)
//!   ids.json            URI ↔ negative TrackId/AlbumId map (append-only → stable across sessions)
//!   tracks.json         synthesized `Track` objects of every Spotify track seen (instant startup)
//!   norm.json           normalisation gains learned from file headers (→ ReplayGain fields)
//!   lists/*.json        cached lists: playlists, playlist contents, saved tracks/albums
//!   files/              librespot's encrypted audio cache (size-limited)
//! data/covers/spotify/  downloaded cover images
//! ```

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use anyhow::Context;
use riff_core::{Track, TrackId};
use serde::{de::DeserializeOwned, Deserialize, Serialize};

pub fn write_atomic(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, bytes).with_context(|| format!("write {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("rename {}", path.display()))?;
    Ok(())
}

pub fn read_json<T: DeserializeOwned>(path: &Path) -> Option<T> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

pub fn write_json<T: Serialize>(path: &Path, v: &T) -> anyhow::Result<()> {
    write_atomic(path, &serde_json::to_vec(v)?)
}

/// URI ↔ negative id. Index `i` of `uris` has id `-(i + 1)`. Append-only, so ids are stable.
#[derive(Default, Serialize, Deserialize)]
pub struct IdMap {
    uris: Vec<String>,
    #[serde(skip)]
    by_uri: HashMap<String, i64>,
    /// Cover key (`sp:<hash>`) -> images `(width, url)`.
    #[serde(default)]
    covers: HashMap<String, Vec<(u32, String)>>,
}

impl IdMap {
    pub fn from_uris(uris: Vec<String>) -> Self {
        let by_uri = uris.iter().enumerate().map(|(i, u)| (u.clone(), -(i as i64) - 1)).collect();
        IdMap { uris, by_uri, covers: HashMap::new() }
    }

    pub fn load(path: &Path) -> Self {
        let m: IdMap = read_json(path).unwrap_or_default();
        let covers = m.covers;
        IdMap { covers, ..Self::from_uris(m.uris) }
    }

    /// Every stored image URL of a cover key (largest first).
    pub fn cover_urls(&self, key: &str) -> Vec<String> {
        self.covers.get(key).map(|v| v.iter().map(|(_, u)| u.clone()).collect()).unwrap_or_default()
    }

    /// Register cover images and return their short key.
    pub fn cover_key(&mut self, images: Option<&Vec<crate::webapi::Image>>) -> Option<String> {
        let e = crate::webapi::cover_entries(images)?;
        let k = crate::webapi::cover_key_for(&e);
        self.covers.insert(k.clone(), e);
        Some(k)
    }

    pub fn cover_url(&self, key: &str, size: u32) -> Option<String> {
        crate::webapi::pick_cover_url(self.covers.get(key)?, size)
    }

    /// Id for `uri`, allocating a new one. Returns (id, newly_allocated).
    pub fn id_for(&mut self, uri: &str) -> (i64, bool) {
        if let Some(&id) = self.by_uri.get(uri) {
            return (id, false);
        }
        self.uris.push(uri.to_string());
        let id = -(self.uris.len() as i64);
        self.by_uri.insert(uri.to_string(), id);
        (id, true)
    }

    pub fn get(&self, uri: &str) -> Option<i64> {
        self.by_uri.get(uri).copied()
    }

    pub fn uri(&self, id: i64) -> Option<&str> {
        if id >= 0 {
            return None;
        }
        self.uris.get((-id - 1) as usize).map(String::as_str)
    }

    pub fn len(&self) -> usize {
        self.uris.len()
    }

    pub fn is_empty(&self) -> bool {
        self.uris.is_empty()
    }
}

/// Normalisation data from the Spotify OGG header (gains in dB, peaks linear).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
pub struct Norm {
    pub track_gain: f32,
    pub track_peak: f32,
    pub album_gain: f32,
    pub album_peak: f32,
}

impl Norm {
    /// Parse the 16 bytes at offset 144 of a decrypted Spotify OGG file.
    pub fn parse(b: &[u8; 16]) -> Option<Norm> {
        let f = |i: usize| f32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]);
        let n = Norm { track_gain: f(0), track_peak: f(4), album_gain: f(8), album_peak: f(12) };
        let sane = |g: f32| g.is_finite() && (-40.0..=40.0).contains(&g);
        let sane_p = |p: f32| p.is_finite() && p > 0.0 && p < 10.0;
        (sane(n.track_gain) && sane(n.album_gain) && sane_p(n.track_peak) && sane_p(n.album_peak)).then_some(n)
    }
}

/// A cached list of track ids (playlist contents, saved tracks, album, search …).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedList {
    pub fetched_at: i64,
    #[serde(default)]
    pub snapshot_id: Option<String>,
    pub track_ids: Vec<TrackId>,
}

pub struct Paths {
    pub root: PathBuf,
    pub covers: PathBuf,
}

impl Paths {
    pub fn new(data_dir: &Path) -> Self {
        Paths { root: data_dir.join("spotify"), covers: data_dir.join("covers").join("spotify") }
    }
    pub fn token(&self) -> PathBuf {
        self.root.join("token.json")
    }
    pub fn token_webapi(&self) -> PathBuf {
        self.root.join("token_webapi.json")
    }
    pub fn config(&self) -> PathBuf {
        self.root.join("config.json")
    }
    pub fn ids(&self) -> PathBuf {
        self.root.join("ids.json")
    }
    pub fn tracks(&self) -> PathBuf {
        self.root.join("tracks.json")
    }
    pub fn norm(&self) -> PathBuf {
        self.root.join("norm.json")
    }
    pub fn device_id(&self) -> PathBuf {
        self.root.join("device_id")
    }
    /// Crash guard marker (see `Spotify::connect`).
    pub fn connecting(&self) -> PathBuf {
        self.root.join("connecting")
    }
    pub fn lists_dir(&self) -> PathBuf {
        self.root.join("lists")
    }
    pub fn files(&self) -> PathBuf {
        self.root.join("files")
    }
    pub fn list(&self, key: &str) -> PathBuf {
        let safe: String = key.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
        self.root.join("lists").join(format!("{safe}.json"))
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    /// The UI's «Spotify» switch as last reported (`Spotify::set_enabled`). While false the backend
    /// does nothing Spotify-related; at boot it only decides whether negative track ids resolve.
    pub enabled: bool,
    /// User's own Spotify Developer app Client ID (Web API only). None = keymaster.
    pub client_id: Option<String>,
    /// Preferred stream bitrate: 320 | 160 | 96.
    pub bitrate: u32,
}

impl Config {
    pub fn bitrate(&self) -> u32 {
        match self.bitrate {
            96 | 160 => self.bitrate,
            _ => 320,
        }
    }
}

/// All tracks seen, keyed by id (persisted in tracks.json as a list).
#[derive(Default)]
pub struct TrackStore {
    pub map: HashMap<TrackId, Track>,
}

impl TrackStore {
    pub fn load(path: &Path) -> Self {
        let v: Vec<Track> = read_json(path).unwrap_or_default();
        TrackStore { map: v.into_iter().map(|t| (t.id, t)).collect() }
    }
    pub fn to_json(&self) -> anyhow::Result<Vec<u8>> {
        let mut v: Vec<&Track> = self.map.values().collect();
        v.sort_by_key(|t| -t.id);
        Ok(serde_json::to_vec(&v)?)
    }
    pub fn save(&self, path: &Path) -> anyhow::Result<()> {
        write_atomic(path, &self.to_json()?)
    }
    /// Drop tracks whose id does not map to their own URI any more (the id map was lost or is
    /// older than the track store) — they would otherwise play another track. Returns how many.
    pub fn retain_consistent(&mut self, ids: &IdMap) -> usize {
        let before = self.map.len();
        self.map.retain(|id, t| ids.uri(*id) == Some(t.path.as_str()));
        before - self.map.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idmap_is_stable() {
        let mut m = IdMap::default();
        assert_eq!(m.id_for("spotify:track:a"), (-1, true));
        assert_eq!(m.id_for("spotify:track:b"), (-2, true));
        assert_eq!(m.id_for("spotify:track:a"), (-1, false));
        let json = serde_json::to_string(&m).unwrap();
        let m2: IdMap = serde_json::from_str(&json).unwrap();
        let m2 = IdMap::from_uris(m2.uris);
        assert_eq!(m2.get("spotify:track:b"), Some(-2));
        assert_eq!(m2.uri(-1), Some("spotify:track:a"));
        assert_eq!(m2.uri(5), None);
        assert_eq!(m2.uri(-3), None);
    }

    #[test]
    fn stale_tracks_are_dropped() {
        let mut ids = IdMap::default();
        ids.id_for("spotify:track:a");
        let mk = |id: i64, uri: &str| {
            let mut t: Track = serde_json::from_value(serde_json::json!({
                "id": id, "path": uri, "cueStart": null, "cueEnd": null, "title": "", "artist": "", "albumArtist": "", "album": "", "albumId": id,
                "trackNo": null, "discNo": null, "year": null, "genre": "", "duration": 1.0, "codec": "Spotify", "lossless": false, "sampleRate": 44100,
                "bitDepth": null, "channels": 2, "bitrate": 320, "coverKey": null, "rgTrackGain": null, "rgAlbumGain": null, "rgTrackPeak": null,
                "rgAlbumPeak": null, "playCount": 0, "lastPlayed": null, "addedAt": 0, "loved": false, "missing": false
            }))
            .unwrap();
            t.id = id;
            t
        };
        let mut st = TrackStore::default();
        st.map.insert(-1, mk(-1, "spotify:track:a"));
        st.map.insert(-2, mk(-2, "spotify:track:gone")); // id never allocated in this map
        st.map.insert(-1 - 5, mk(-6, "spotify:track:b"));
        assert_eq!(st.retain_consistent(&ids), 2);
        assert_eq!(st.map.keys().copied().collect::<Vec<_>>(), vec![-1]);
    }

    #[test]
    fn norm_parse() {
        let mut b = [0u8; 16];
        b[0..4].copy_from_slice(&(-6.5f32).to_le_bytes());
        b[4..8].copy_from_slice(&0.98f32.to_le_bytes());
        b[8..12].copy_from_slice(&(-7.0f32).to_le_bytes());
        b[12..16].copy_from_slice(&1.0f32.to_le_bytes());
        let n = Norm::parse(&b).unwrap();
        assert_eq!(n.track_gain, -6.5);
        assert_eq!(n.album_peak, 1.0);
        assert!(Norm::parse(&[0xff; 16]).is_none());
    }

    #[test]
    fn list_paths_are_safe() {
        let p = Paths::new(Path::new("D"));
        assert!(p.list("playlist:37i9/..\\x").ends_with("playlist_37i9____x.json"));
    }
}
