/** What ReplayGain does to a track right now (mirrors riff-engine `dsp::replaygain_gain`). */
import type { AudioSettings, Track } from '@/api/types';

export const fmtDb = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)} дБ`;

export function rgApplied(audio: AudioSettings, t: Track, shuffle: boolean): { db: number; source: 'album' | 'track' | 'none'; clipped: boolean } | null {
  if (audio.replayGain === 'off') return null;
  // «Авто»: album gain unless shuffling track by track (album shuffle keeps albums whole)
  const album = audio.replayGain === 'album' || (audio.replayGain === 'auto' && (!shuffle || audio.shuffleMode === 'albums'));
  const first = album ? t.rgAlbumGain : t.rgTrackGain, second = album ? t.rgTrackGain : t.rgAlbumGain;
  const gain = first ?? second;
  if (gain == null || !Number.isFinite(gain)) return { db: audio.rgPreampNoTags ?? 0, source: 'none', clipped: false };
  const useAlbum = first != null ? album : !album;
  let db = gain + audio.rgPreamp, clipped = false;
  const peak = (useAlbum ? t.rgAlbumPeak : t.rgTrackPeak) ?? t.rgTrackPeak ?? t.rgAlbumPeak;
  if (audio.rgPreventClip && peak && peak > 0) {
    const lim = -20 * Math.log10(peak);
    if (db > lim) { db = lim; clipped = true; }
  }
  return { db, source: useAlbum ? 'album' : 'track', clipped };
}
