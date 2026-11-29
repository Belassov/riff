//! The JSON response to `get_library`. All strings borrow from the cached plain snapshot.

use std::collections::HashMap;
use std::hash::Hash;

use serde::Serialize;

use super::{Album, AlbumId, LibrarySnapshot, Track, TrackId};

#[derive(Serialize)]
pub struct CompactLibrarySnapshot<'a> {
    tracks: Vec<CompactTrack<'a>>,
    albums: &'a [Album],
    roots: &'a [String],
    directories: Vec<&'a str>,
    tags: Vec<AlbumTags<'a>>,
    formats: Vec<AudioFormat<'a>>,
}

// An album's tracks can have different tags. Missing and imported tracks can even
// refer to an album outside the visible album list. Intern the actual field values.
#[derive(Clone, Copy, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct AlbumTags<'a> {
    album_id: AlbumId,
    album: &'a str,
    album_artist: &'a str,
    year: Option<i32>,
    genre: &'a str,
    cover_key: Option<&'a str>,
}

#[derive(Clone, Copy, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct AudioFormat<'a> {
    codec: &'a str,
    lossless: bool,
    sample_rate: u32,
    bit_depth: Option<u32>,
    channels: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CompactTrack<'a> {
    id: TrackId,
    dir: usize,
    file: &'a str,
    tags: usize,
    format: usize,
    title: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    artist: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cue_start: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cue_end: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    track_no: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disc_no: Option<u32>,
    duration: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    bitrate: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rg_track_gain: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rg_album_gain: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rg_track_peak: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rg_album_peak: Option<f32>,
    #[serde(skip_serializing_if = "is_zero")]
    play_count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_played: Option<i64>,
    added_at: i64,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    loved: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    missing: bool,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

fn intern<T: Copy + Eq + Hash>(index: &mut HashMap<T, usize>, values: &mut Vec<T>, value: T) -> usize {
    *index.entry(value).or_insert_with(|| {
        values.push(value);
        values.len() - 1
    })
}

impl LibrarySnapshot {
    pub fn compact(&self) -> CompactLibrarySnapshot<'_> {
        let Self { tracks, albums, roots } = self;
        let mut wire = CompactLibrarySnapshot {
            tracks: Vec::with_capacity(tracks.len()),
            albums,
            roots,
            directories: Vec::new(),
            tags: Vec::new(),
            formats: Vec::new(),
        };
        let mut dirs = HashMap::new();
        let mut tag_sets = HashMap::new();
        let mut formats = HashMap::new();
        for track in tracks {
            // Exhaustive so adding a plain Track field requires updating the wire contract.
            let &Track {
                id, ref path, cue_start, cue_end, ref title, ref artist, ref album_artist, ref album,
                album_id, track_no, disc_no, year, ref genre, duration, ref codec, lossless,
                sample_rate, bit_depth, channels, bitrate, ref cover_key, rg_track_gain,
                rg_album_gain, rg_track_peak, rg_album_peak, play_count, last_played, added_at,
                loved, missing,
            } = track;
            // Keep the separator in the prefix. Path parsing/joining would normalize mixed
            // slashes, repeated separators or paths outside the configured roots.
            let (directory, file) = path.split_at(path.rfind(['/', '\\']).map_or(0, |i| i + 1));
            let dir = intern(&mut dirs, &mut wire.directories, directory);
            let tags = intern(&mut tag_sets, &mut wire.tags, AlbumTags {
                album_id, album, album_artist, year, genre, cover_key: cover_key.as_deref(),
            });
            let format = intern(&mut formats, &mut wire.formats, AudioFormat {
                codec, lossless, sample_rate, bit_depth, channels,
            });
            wire.tracks.push(CompactTrack {
                id, dir, file, tags, format, title, artist: (artist != album_artist).then_some(artist),
                cue_start, cue_end, track_no, disc_no, duration, bitrate, rg_track_gain, rg_album_gain,
                rg_track_peak, rg_album_peak, play_count, last_played, added_at, loved, missing,
            });
        }
        wire
    }
}
