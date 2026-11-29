import type { CompactLibrarySnapshot, LibrarySnapshot, Track } from './types';

export function inflateLibrary(wire: CompactLibrarySnapshot): LibrarySnapshot {
  const tracks = wire.tracks.map((row) => {
    const tags = wire.tags[row.tags];
    const format = wire.formats[row.format];
    const track: Track = {
      id: row.id,
      path: wire.directories[row.dir] + row.file,
      title: row.title,
      artist: row.artist ?? tags.albumArtist,
      albumArtist: tags.albumArtist,
      album: tags.album,
      albumId: tags.albumId,
      trackNo: row.trackNo ?? null,
      discNo: row.discNo ?? null,
      year: tags.year,
      genre: tags.genre,
      duration: row.duration,
      codec: format.codec,
      lossless: format.lossless,
      sampleRate: format.sampleRate,
      bitDepth: format.bitDepth,
      channels: format.channels,
      bitrate: row.bitrate ?? null,
      coverKey: tags.coverKey,
      rgTrackGain: row.rgTrackGain ?? null,
      rgAlbumGain: row.rgAlbumGain ?? null,
      rgTrackPeak: row.rgTrackPeak ?? null,
      rgAlbumPeak: row.rgAlbumPeak ?? null,
      playCount: row.playCount ?? 0,
      lastPlayed: row.lastPlayed ?? null,
      addedAt: row.addedAt,
      loved: row.loved ?? false,
      missing: row.missing ?? false,
    };
    // The plain Rust Track omits absent CUE bounds. The store compares property presence.
    if (row.cueStart !== undefined) track.cueStart = row.cueStart;
    if (row.cueEnd !== undefined) track.cueEnd = row.cueEnd;
    return track;
  });
  return { tracks, albums: wire.albums, roots: wire.roots };
}
