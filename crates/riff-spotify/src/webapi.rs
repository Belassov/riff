//! Spotify Web API: JSON models (lenient — fields renamed/removed by Spotify's 2024/2026 API changes
//! are optional), conversion into Riff's model, URL builders and the 429/401/5xx retry policy.
//! The HTTP loop itself lives in `lib.rs` (`Spotify::api_get`) because it needs the token source.

use riff_core::Track;
use serde::{Deserialize, Serialize};

use crate::store::IdMap;

pub const API: &str = "https://api.spotify.com/v1";

/// Absolute URL for an API path (`/me/tracks?…`) or for a paging `next` link. `next` links come
/// from response bodies, and the request carries the bearer token — so a full URL is accepted only
/// when it points back at the API itself (`base`), never at another host.
pub fn api_url(base: &str, path_or_url: &str) -> Option<String> {
    if path_or_url.starts_with('/') {
        Some(format!("{base}{path_or_url}"))
    } else if path_or_url.strip_prefix(base).is_some_and(|rest| rest.starts_with('/')) {
        Some(path_or_url.to_string())
    } else {
        None
    }
}

// ---------------------------------------------------------------- raw JSON models

#[derive(Debug, Clone, Deserialize)]
pub struct Image {
    pub url: String,
    #[serde(default)]
    pub width: Option<u32>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ArtistRef {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub uri: Option<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub images: Option<Vec<Image>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Paging<T> {
    #[serde(default = "Vec::new")]
    pub items: Vec<Option<T>>,
    #[serde(default)]
    pub next: Option<String>,
    #[serde(default)]
    pub total: Option<u32>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AlbumObj {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub uri: Option<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub artists: Vec<ArtistRef>,
    #[serde(default)]
    pub images: Option<Vec<Image>>,
    #[serde(default)]
    pub release_date: Option<String>,
    #[serde(default)]
    pub total_tracks: Option<u32>,
    #[serde(default)]
    pub tracks: Option<Paging<TrackObj>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TrackObj {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub uri: Option<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub duration_ms: u64,
    #[serde(default)]
    pub track_number: Option<u32>,
    #[serde(default)]
    pub disc_number: Option<u32>,
    #[serde(default)]
    pub artists: Vec<ArtistRef>,
    #[serde(default)]
    pub album: Option<AlbumObj>,
    #[serde(default)]
    pub is_local: bool,
    #[serde(default)]
    pub is_playable: Option<bool>,
    #[serde(default, rename = "type")]
    pub kind: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct TotalRef {
    #[serde(default)]
    pub total: Option<u32>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Owner {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub display_name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PlaylistObj {
    pub id: String,
    #[serde(default)]
    pub uri: Option<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub owner: Option<Owner>,
    #[serde(default)]
    pub images: Option<Vec<Image>>,
    /// Pre-2026 name of the item count reference …
    #[serde(default)]
    pub tracks: Option<TotalRef>,
    /// … and its February-2026 name.
    #[serde(default)]
    pub items: Option<TotalRef>,
    #[serde(default)]
    pub snapshot_id: Option<String>,
    #[serde(default)]
    pub collaborative: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PlaylistItem {
    #[serde(default)]
    pub added_at: Option<String>,
    #[serde(default)]
    pub track: Option<TrackObj>,
    /// February-2026 name of `track`.
    #[serde(default)]
    pub item: Option<TrackObj>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SavedTrack {
    #[serde(default)]
    pub added_at: Option<String>,
    #[serde(default)]
    pub track: Option<TrackObj>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SavedAlbum {
    #[serde(default)]
    pub added_at: Option<String>,
    pub album: AlbumObj,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Me {
    pub id: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub product: Option<String>,
    #[serde(default)]
    pub country: Option<String>,
    #[serde(default)]
    pub images: Option<Vec<Image>>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct SearchResp {
    #[serde(default)]
    pub tracks: Option<Paging<TrackObj>>,
    #[serde(default)]
    pub albums: Option<Paging<AlbumObj>>,
    #[serde(default)]
    pub artists: Option<Paging<ArtistRef>>,
    #[serde(default)]
    pub playlists: Option<Paging<PlaylistObj>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TopTracks {
    #[serde(default)]
    pub tracks: Vec<TrackObj>,
}

// ---------------------------------------------------------------- UI-facing models (JSON contract)

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpUser {
    pub id: String,
    pub name: String,
    pub product: Option<String>,
    pub country: Option<String>,
    pub cover_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpPlaylist {
    pub id: String,
    pub name: String,
    pub owner: String,
    pub own: bool,
    pub description: String,
    pub cover_key: Option<String>,
    pub total: u32,
    pub snapshot_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpAlbum {
    pub id: String,
    pub name: String,
    pub artist: String,
    pub year: Option<i32>,
    pub cover_key: Option<String>,
    pub total: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpArtist {
    pub id: String,
    pub name: String,
    pub cover_key: Option<String>,
}

// ---------------------------------------------------------------- conversion

/// Cover images as `(width, url)`, largest first (width 0 = unknown), at most 3.
pub fn cover_entries(images: Option<&Vec<Image>>) -> Option<Vec<(u32, String)>> {
    let mut v: Vec<(u32, String)> = images?.iter().filter(|i| !i.url.is_empty()).map(|i| (i.width.unwrap_or(0), i.url.clone())).collect();
    if v.is_empty() {
        return None;
    }
    v.sort_by_key(|(w, _)| std::cmp::Reverse(*w));
    v.truncate(3);
    Some(v)
}

/// Short stable cover key for the `riff://cover/` protocol: `sp:<hash of the image urls>`
/// (the URLs themselves can exceed the protocol's key length limit — playlist mosaics).
pub fn cover_key_for(entries: &[(u32, String)]) -> String {
    use sha2::Digest;
    let mut h = sha2::Sha256::new();
    for (_, u) in entries {
        h.update(u.as_bytes());
        h.update(b"\n");
    }
    let d = h.finalize();
    format!("sp:{}", d[..8].iter().map(|b| format!("{b:02x}")).collect::<String>())
}

/// Smallest image >= `size` px (unknown width counts as large), else the largest.
pub fn pick_cover_url(entries: &[(u32, String)], size: u32) -> Option<String> {
    let mut list: Vec<&(u32, String)> = entries.iter().collect();
    list.sort_by_key(|(w, _)| if *w == 0 { u32::MAX } else { *w });
    list.iter().find(|(w, _)| *w == 0 || *w >= size).or(list.last()).map(|(_, u)| u.clone())
}

/// "2019-03-01" / "2019" → 2019.
pub fn year_of(release_date: Option<&str>) -> Option<i32> {
    release_date?.get(0..4)?.parse().ok()
}

/// ISO-8601 UTC ("2023-05-01T12:34:56Z") → unix ms.
pub fn iso_to_ms(s: &str) -> Option<i64> {
    let (d, t) = s.split_once('T')?;
    let mut dp = d.split('-').map(|x| x.parse::<i64>());
    let (y, m, day) = (dp.next()?.ok()?, dp.next()?.ok()?, dp.next()?.ok()?);
    let t = t.trim_end_matches('Z');
    let mut tp = t.split(':');
    let (hh, mm) = (tp.next()?.parse::<i64>().ok()?, tp.next()?.parse::<i64>().ok()?);
    let ss = tp.next().and_then(|x| x.split('.').next()?.parse::<i64>().ok()).unwrap_or(0);
    // days_from_civil (Howard Hinnant)
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = if y2 >= 0 { y2 } else { y2 - 399 } / 400;
    let yoe = y2 - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some(((days * 24 + hh) * 60 + mm) * 60_000 + ss * 1000)
}

fn join_artists(a: &[ArtistRef]) -> String {
    a.iter().map(|x| x.name.as_str()).filter(|n| !n.is_empty()).collect::<Vec<_>>().join(", ")
}

/// Web API track → Riff `Track` with a negative id. `album` overrides the track's own album
/// (album-tracks endpoints return simplified tracks without album). None for local files, episodes …
pub fn to_track(ids: &mut IdMap, t: &TrackObj, album: Option<&AlbumObj>, added_at_ms: i64, bitrate: u32) -> Option<Track> {
    if t.is_local || t.kind.as_deref().is_some_and(|k| k != "track") {
        return None;
    }
    let uri = t.uri.clone().or_else(|| t.id.as_ref().map(|id| format!("spotify:track:{id}")))?;
    if !uri.starts_with("spotify:track:") {
        return None;
    }
    let (id, _) = ids.id_for(&uri);
    let al = album.or(t.album.as_ref());
    let album_uri = al.and_then(|a| a.uri.clone().or_else(|| a.id.as_ref().map(|i| format!("spotify:album:{i}"))));
    let album_id = album_uri.map(|u| ids.id_for(&u).0).unwrap_or(id);
    let artist = join_artists(&t.artists);
    let album_artist = al.and_then(|a| a.artists.first()).map(|a| a.name.clone()).unwrap_or_else(|| artist.clone());
    Some(Track {
        id,
        path: uri,
        cue_start: None,
        cue_end: None,
        title: t.name.clone(),
        artist,
        album_artist,
        album: al.map(|a| a.name.clone()).unwrap_or_default(),
        album_id,
        track_no: t.track_number,
        disc_no: t.disc_number,
        year: al.and_then(|a| year_of(a.release_date.as_deref())),
        genre: String::new(),
        duration: t.duration_ms as f64 / 1000.0,
        codec: "Spotify".into(),
        lossless: false,
        sample_rate: 44100,
        bit_depth: None,
        channels: 2,
        bitrate: Some(bitrate),
        cover_key: al.and_then(|a| ids.cover_key(a.images.as_ref())),
        rg_track_gain: None,
        rg_album_gain: None,
        rg_track_peak: None,
        rg_album_peak: None,
        play_count: 0,
        last_played: None,
        added_at: added_at_ms,
        loved: false,
        missing: t.is_playable == Some(false),
    })
}

pub fn to_playlist(ids: &mut IdMap, p: &PlaylistObj, me: Option<&str>) -> SpPlaylist {
    let owner_id = p.owner.as_ref().map(|o| o.id.as_str()).unwrap_or("");
    SpPlaylist {
        id: p.id.clone(),
        name: p.name.clone(),
        owner: p.owner.as_ref().and_then(|o| o.display_name.clone()).unwrap_or_else(|| owner_id.to_string()),
        own: me.is_some_and(|m| m == owner_id),
        description: p.description.clone().unwrap_or_default(),
        cover_key: ids.cover_key(p.images.as_ref()),
        total: p.items.as_ref().or(p.tracks.as_ref()).and_then(|r| r.total).unwrap_or(0),
        snapshot_id: p.snapshot_id.clone(),
    }
}

pub fn to_album(ids: &mut IdMap, a: &AlbumObj) -> Option<SpAlbum> {
    Some(SpAlbum {
        id: a.id.clone()?,
        name: a.name.clone(),
        artist: join_artists(&a.artists),
        year: year_of(a.release_date.as_deref()),
        cover_key: ids.cover_key(a.images.as_ref()),
        total: a.total_tracks.unwrap_or(0),
    })
}

pub fn to_artist(ids: &mut IdMap, a: &ArtistRef) -> Option<SpArtist> {
    Some(SpArtist { id: a.id.clone()?, name: a.name.clone(), cover_key: ids.cover_key(a.images.as_ref()) })
}

/// What to do with a non-2xx answer.
#[derive(Debug, PartialEq)]
pub enum Retry {
    /// Wait this many seconds, then retry.
    After(u64),
    /// Refresh the token, then retry (once).
    Reauth,
    /// Give up.
    Fail,
}

pub fn retry_policy(status: u16, retry_after: Option<&str>, attempt: u32, reauthed: bool) -> Retry {
    match status {
        401 if !reauthed => Retry::Reauth,
        429 if attempt < 5 => Retry::After(retry_after.and_then(|s| s.trim().parse::<u64>().ok()).unwrap_or(2).clamp(1, 60)),
        500..=599 if attempt < 3 => Retry::After(attempt as u64),
        _ => Retry::Fail,
    }
}

/// `"spotify:playlist:abc"` / URL / bare id → `"abc"`.
pub fn bare_id(s: &str) -> &str {
    let s = s.rsplit(':').next().unwrap_or(s);
    let s = s.rsplit('/').next().unwrap_or(s);
    s.split('?').next().unwrap_or(s)
}

pub fn encode_query(q: &str) -> String {
    url::form_urlencoded::byte_serialize(q.as_bytes()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLAYLIST_ITEMS: &str = r#"{
      "items": [
        {"added_at": "2024-01-02T03:04:05Z", "track": {
          "id": "t1", "uri": "spotify:track:t1", "name": "Song", "duration_ms": 201500, "track_number": 3, "disc_number": 1,
          "artists": [{"id": "a1", "name": "Artist One"}, {"id": "a2", "name": "Two"}],
          "album": {"id": "al1", "uri": "spotify:album:al1", "name": "Album", "release_date": "2019-03-01",
                    "artists": [{"id": "a1", "name": "Artist One"}],
                    "images": [{"url": "https://i.scdn.co/image/small", "width": 64}, {"url": "https://i.scdn.co/image/big", "width": 640}, {"url": "https://i.scdn.co/image/mid", "width": 300}]},
          "type": "track", "is_local": false}},
        {"added_at": "2024-01-02T03:04:05Z", "item": {"id": "t2", "name": "New schema", "duration_ms": 1000, "artists": [], "type": "track"}},
        {"added_at": null, "track": {"id": null, "uri": "spotify:local:x:y:z:1", "name": "Local", "duration_ms": 1000, "artists": [], "is_local": true}},
        {"added_at": null, "track": {"id": "e1", "uri": "spotify:episode:e1", "name": "Pod", "duration_ms": 1000, "artists": [], "type": "episode"}},
        {"added_at": null, "track": null}
      ],
      "next": null, "total": 5
    }"#;

    #[test]
    fn parses_playlist_items_old_and_new_schema() {
        let p: Paging<PlaylistItem> = serde_json::from_str(PLAYLIST_ITEMS).unwrap();
        let mut ids = IdMap::default();
        let tracks: Vec<Track> = p
            .items
            .iter()
            .flatten()
            .filter_map(|it| {
                let t = it.item.as_ref().or(it.track.as_ref())?;
                to_track(&mut ids, t, None, it.added_at.as_deref().and_then(iso_to_ms).unwrap_or(0), 320)
            })
            .collect();
        assert_eq!(tracks.len(), 2);
        let t = &tracks[0];
        assert_eq!(t.id, -1);
        assert_eq!(t.path, "spotify:track:t1");
        assert_eq!(t.artist, "Artist One, Two");
        assert_eq!(t.album_artist, "Artist One");
        assert_eq!(t.year, Some(2019));
        assert_eq!(t.duration, 201.5);
        assert_eq!(t.codec, "Spotify");
        assert_eq!(t.album_id, -2);
        let k = t.cover_key.clone().unwrap();
        assert!(k.starts_with("sp:") && k.len() == 19, "{k}");
        assert_eq!(ids.cover_url(&k, 200).unwrap(), "https://i.scdn.co/image/mid");
        assert_eq!(t.added_at, 1_704_164_645_000);
        assert_eq!(tracks[1].path, "spotify:track:t2");
        assert_eq!(tracks[1].album_id, tracks[1].id);
    }

    #[test]
    fn cover_size_pick() {
        let e = vec![(640, "big".to_string()), (300, "mid".into()), (64, "small".into())];
        assert_eq!(pick_cover_url(&e, 40).unwrap(), "small");
        assert_eq!(pick_cover_url(&e, 200).unwrap(), "mid");
        assert_eq!(pick_cover_url(&e, 1000).unwrap(), "big");
        assert_eq!(pick_cover_url(&[(0, "m".into())], 64).unwrap(), "m");
        assert_ne!(cover_key_for(&e), cover_key_for(&e[..1]));
        assert_eq!(cover_key_for(&e), cover_key_for(&e.clone()));
    }

    #[test]
    fn playlist_counts_both_schemas() {
        let old: PlaylistObj = serde_json::from_str(r#"{"id":"p","name":"P","owner":{"id":"me","display_name":"Me"},"images":null,"tracks":{"total":7},"snapshot_id":"s"}"#).unwrap();
        let new: PlaylistObj = serde_json::from_str(r#"{"id":"p","name":"P","owner":{"id":"x"},"items":{"total":9}}"#).unwrap();
        let mut ids = IdMap::default();
        let a = to_playlist(&mut ids, &old, Some("me"));
        assert_eq!((a.total, a.own, a.owner.as_str(), a.cover_key), (7, true, "Me", None));
        let b = to_playlist(&mut ids, &new, Some("me"));
        assert_eq!((b.total, b.own), (9, false));
    }

    #[test]
    fn search_with_null_items() {
        let s: SearchResp = serde_json::from_str(r#"{"playlists":{"items":[null,{"id":"p","name":"X"}],"next":null},"tracks":{"items":[]}}"#).unwrap();
        assert_eq!(s.playlists.unwrap().items.iter().flatten().count(), 1);
    }

    #[test]
    fn retry_rules() {
        assert_eq!(retry_policy(429, Some("7"), 1, false), Retry::After(7));
        assert_eq!(retry_policy(429, None, 1, false), Retry::After(2));
        assert_eq!(retry_policy(429, Some("9999"), 1, false), Retry::After(60));
        assert_eq!(retry_policy(429, Some("1"), 5, false), Retry::Fail);
        assert_eq!(retry_policy(401, None, 1, false), Retry::Reauth);
        assert_eq!(retry_policy(401, None, 2, true), Retry::Fail);
        assert_eq!(retry_policy(503, None, 1, false), Retry::After(1));
        assert_eq!(retry_policy(403, None, 1, false), Retry::Fail);
    }

    #[test]
    fn misc_helpers() {
        assert_eq!(bare_id("spotify:playlist:abc"), "abc");
        assert_eq!(bare_id("https://open.spotify.com/playlist/abc?si=1"), "abc");
        assert_eq!(iso_to_ms("1970-01-01T00:00:01Z"), Some(1000));
        assert_eq!(year_of(Some("1999")), Some(1999));
        assert_eq!(encode_query("a b&c"), "a+b%26c");
        // The bearer token only ever goes to the API host.
        assert_eq!(api_url(API, "/me").as_deref(), Some("https://api.spotify.com/v1/me"));
        assert_eq!(api_url(API, "https://api.spotify.com/v1/me/tracks?offset=50").as_deref(), Some("https://api.spotify.com/v1/me/tracks?offset=50"));
        assert_eq!(api_url(API, "https://evil.example/v1/me"), None);
        assert_eq!(api_url(API, "https://api.spotify.com.evil.example/v1/me"), None);
        assert_eq!(api_url(API, "https://api.spotify.com/v1evil"), None);
        assert_eq!(api_url(API, "http://api.spotify.com/v1/me"), None);
    }
}
