use crate::{Album, LibrarySnapshot, Track};

#[test]
fn compact_library_size_for_4000_tracks() {
    const TRACKS: u32 = 4000;
    const PER_ALBUM: u32 = 12;
    let roots = vec![r"C:\Audio\Library".to_owned(), r"D:\Archive\Concerts".to_owned()];
    let mut snapshot = LibrarySnapshot { roots, ..Default::default() };
    for group in 0..TRACKS.div_ceil(PER_ALBUM) {
        let album_id = i64::from(group + 1);
        let artist = format!("The Night Session {}", group % 64 + 1);
        let title = format!("Songs from the Coast {album_id}");
        let year = 1980 + (group % 45) as i32;
        let genre = ["Jazz", "Folk Rock", "Progressive Rock", "Electronic"][group as usize % 4];
        let cover_key = (!group.is_multiple_of(9)).then(|| format!("a{album_id}-{album_id:08x}"));
        let root = &snapshot.roots[group as usize % snapshot.roots.len()];
        let directory = format!(r"{root}\{artist}\[{year}] {title}");
        let cue = group.is_multiple_of(13);
        let lossless = cue || !group.is_multiple_of(3);
        let codec = if lossless { "FLAC" } else { "MP3" };
        // Untagged and pending, measured track loudness, or a complete set of ReplayGain tags.
        let has_track_gain = !group.is_multiple_of(4);
        let has_album_gain = group % 4 >= 2;
        let mut track_ids = Vec::new();
        for track_no in 1..=(TRACKS - group * PER_ALBUM).min(PER_ALBUM) {
            let ordinal = group * PER_ALBUM + track_no;
            let id = i64::from(ordinal);
            let track_title = format!("On the way home {track_no}");
            let file = if cue { format!("{title}.flac") } else { format!("{track_no:02} - {track_title}.{}", codec.to_lowercase()) };
            let play_count = if ordinal.is_multiple_of(5) { ordinal % 8 + 1 } else { 0 };
            snapshot.tracks.push(Track {
                id,
                path: format!(r"{directory}\{file}"),
                cue_start: cue.then_some(f64::from(track_no - 1) * 210.5),
                cue_end: cue.then_some(f64::from(track_no) * 210.5),
                title: track_title,
                artist: if ordinal.is_multiple_of(37) { "Guest Vocalist".into() } else { artist.clone() },
                album_artist: artist.clone(),
                album: title.clone(),
                album_id,
                track_no: Some(track_no),
                disc_no: group.is_multiple_of(5).then_some(1),
                year: Some(year),
                genre: genre.into(),
                duration: if cue { 210.5 } else { 182.375 + f64::from(ordinal % 85) },
                codec: codec.into(),
                lossless,
                sample_rate: 44_100,
                bit_depth: lossless.then_some(16),
                channels: 2,
                bitrate: Some(if lossless { 720 + ordinal % 200 } else { 320 }),
                cover_key: cover_key.clone(),
                rg_track_gain: has_track_gain.then_some(-6.25 + (ordinal % 9) as f32 * 0.5),
                rg_album_gain: has_album_gain.then_some(-5.5),
                rg_track_peak: has_track_gain.then_some(0.9823),
                rg_album_peak: has_album_gain.then_some(0.9912),
                play_count,
                last_played: (play_count > 0).then_some(1_780_000_000_000 + id * 1000),
                added_at: 1_750_000_000_000 + album_id * 1000,
                loved: ordinal.is_multiple_of(17),
                missing: ordinal.is_multiple_of(173),
            });
            track_ids.push(id);
        }
        snapshot.albums.push(Album { id: album_id, title, artist, year: Some(year), cover_key, track_ids });
    }

    assert_eq!(snapshot.tracks.len(), TRACKS as usize);
    let plain = serde_json::to_vec(&snapshot).unwrap().len();
    let compact = serde_json::to_vec(&snapshot.compact()).unwrap().len();
    println!("{TRACKS} tracks / {} albums: {plain} bytes plain, {compact} bytes compact", snapshot.albums.len());
    assert!(compact * 100 <= plain * 60, "expected at least a 40% reduction, got {compact} bytes from {plain}");
}
