/**
 * Track rows (memo, primitive props). Each row subscribes narrowly to: its track, its selection
 * bit, "am I playing" and its queue position — so playback/queue/selection changes re-render only
 * the affected rows. Hover is pure CSS. Events are delegated to the list (see trackList.ts).
 */
import { memo } from 'react';
import type { TrackId } from '@/api/types';
import { Icon } from '@/components/Icon';
import { formatTime } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useSelected, type Selection } from './selection';

export function Bars({ paused }: { paused?: boolean }) {
  return <span className={paused ? 'bars paused' : 'bars'} aria-hidden><i /><i /><i /></span>;
}

/** 0 = not current, 1 = current but not playing, 2 = playing. */
const usePlayState = (id: TrackId) => usePlayer((s) => (s.trackId === id ? (s.status === 'playing' ? 2 : 1) : 0));
const useQueuePos = (id: TrackId) => usePlayer((s) => s.queue.indexOf(id));

function rowClass(base: string, playing: number, selected: boolean, missing: boolean | undefined) {
  return base + (playing ? ' playing' : selected ? ' sel' : '') + (missing ? ' missing' : '');
}

function RowButtons({ q }: { q: number }) {
  return (
    <>
      <button className={q >= 0 ? 'rb rb-q queued' : 'rb rb-q'} data-act="queue" tabIndex={-1}
        title={q >= 0 ? `В очереди №${q + 1} — убрать` : 'Добавить в очередь'}>{q >= 0 ? q + 1 : '+'}</button>
      <button className="rb rb-more" data-act="more" tabIndex={-1} title="Ещё…"><Icon name="more" size={16} /></button>
    </>
  );
}

export interface PlaylistRowProps {
  /** Visible index (data-i). */
  i: number;
  /** Row key = index into the playlist. */
  k: number;
  id: TrackId;
  top: number;
  sel: Selection;
  showNo: boolean;
  showAlbum: boolean;
  showYear: boolean;
}

export const PlaylistRow = memo(function PlaylistRow({ i, k, id, top, sel, showNo, showAlbum, showYear }: PlaylistRowProps) {
  const t = useLibrary((s) => s.tracks.get(id));
  const selected = useSelected(sel, k);
  const playing = usePlayState(id);
  const q = useQueuePos(id);
  return (
    <div className={rowClass('tt-row', playing, selected, t?.missing)} data-i={i} style={{ transform: `translateY(${top}px)` }}>
      {showNo && <div className="c-no">{playing ? <Bars paused={playing === 1} /> : k + 1}</div>}
      <div className="c-artist ellipsis">{t?.artist ?? '—'}</div>
      <div className="c-title ellipsis">{t?.missing && <span className="c-warn" title="Файл не найден"><Icon name="warning" size={13} /></span>}{t?.title ?? 'Нет в библиотеке'}</div>
      {showAlbum && <div className="c-album ellipsis">{t?.album}</div>}
      {showYear && <div className="c-year">{t?.year ?? ''}</div>}
      <div className="c-dur">{t ? formatTime(t.duration) : ''}</div>
      <RowButtons q={q} />
    </div>
  );
});

export interface AlbumRowProps { i: number; k: number; id: TrackId; sel: Selection }

export const AlbumRow = memo(function AlbumRow({ i, k, id, sel }: AlbumRowProps) {
  const t = useLibrary((s) => s.tracks.get(id));
  const selected = useSelected(sel, k);
  const playing = usePlayState(id);
  const q = useQueuePos(id);
  return (
    <div className={rowClass('al-row', playing, selected, t?.missing)} data-i={i}>
      <div className="c-no">{playing ? <Bars paused={playing === 1} /> : (t?.trackNo ?? k + 1)}</div>
      <div className="c-title ellipsis">{t?.missing && <span className="c-warn" title="Файл не найден"><Icon name="warning" size={13} /></span>}{t?.title}</div>
      <div className="c-dur">{t ? formatTime(t.duration) : ''}</div>
      <RowButtons q={q} />
    </div>
  );
});
