/**
 * Track rows (memo, primitive props). Each row subscribes narrowly to: its track, its selection
 * bit, "am I playing" and its queue position — so playback/queue/selection changes re-render only
 * the affected rows. Hover is pure CSS. Events are delegated to the list (see trackList.ts).
 *
 * Duplicates: a playlist may hold the same track several times. Only the copy the player is actually on
 * (the play context's index → "n-th occurrence of this id") shows as playing; see `playingOcc`.
 */
import { memo, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { PlayerState, Track, TrackId } from '@/api/types';
import { Bars } from '@/components/Bars';
import { Icon } from '@/components/Icon';
import { fmtDate, useT } from '@/i18n';
import { headHeight } from '@/lib/theme';
import { formatBadge, formatTime } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { usePlayFail } from '@/features/transport/playerErrors';
import { queueMark } from '@/features/nowplaying/queueMarks';
import { useCursorRow, useSelected, type Selection } from './selection';
import { hiddenHit } from './filterWhy';

// «now playing» bars: JS-driven at 12 fps, not a CSS animation (components/Bars.tsx explains why)
export { Bars };

/**
 * One player subscription per row: play state (0 = not current, 1 = current but paused/stopped,
 * 2 = playing), queue position (-1 = not queued) and the newest occurrence seen for removal.
 */
function useRowPlayer(id: TrackId, src = '', dup = 0, dupN = 1) {
  return usePlayer(useShallow((s) => {
    const mine = s.trackId === id && (dupN <= 1 || Math.min(playingOcc(s, id, src), dupN - 1) === dup);
    const mark = queueMark(s, id);
    return [mine ? (s.status === 'playing' ? 2 : 1) : 0, mark?.position ?? -1, mark?.newest] as const;
  }));
}

/**
 * Which copy of `id` the player is on within the list `src` (0-based among equal ids): the number of earlier
 * occurrences of `id` in the play context before its index. 0 when the track plays from another source or from
 * the queue (then the first copy is marked). Rank among duplicates is the same in the playlist and in any
 * filtered / sorted view of it (stable sort, equal keys), so rows compare it with their own occurrence number.
 */
export function playingOcc(s: Pick<PlayerState, 'context'>, id: TrackId, src: string): number {
  const c = s.context;
  if (!c || c.sourceId !== src || c.trackIds[c.index] !== id) return 0;
  let n = 0;
  for (let i = 0; i < c.index; i++) if (c.trackIds[i] === id) n++;
  return n;
}

/** Per-row occurrence number and count for lists with duplicates; null when every id is unique. */
export function dupInfo(ids: TrackId[]): { occ: Int32Array; cnt: Int32Array } | null {
  const seen = new Map<TrackId, number>();
  for (const id of ids) seen.set(id, (seen.get(id) ?? 0) + 1);
  if (seen.size === ids.length) return null;
  const occ = new Int32Array(ids.length), cnt = new Int32Array(ids.length), run = new Map<TrackId, number>();
  for (let i = 0; i < ids.length; i++) { const n = run.get(ids[i]) ?? 0; occ[i] = n; run.set(ids[i], n + 1); cnt[i] = seen.get(ids[i])!; }
  return { occ, cnt };
}

/** Row duration; «—» for a file the scanner could not measure (0 s) instead of a misleading «0:00». */
const dur = (seconds: number) => (seconds > 0 ? formatTime(seconds) : '—');

/** `playing` and `sel` are independent (a selected playing row gets a ring); `cur` = keyboard cursor row. */
function rowClass(base: string, playing: number, selected: boolean, cursor: boolean, missing: boolean) {
  return base + (playing ? ' playing' : '') + (selected ? ' sel' : '') + (cursor ? ' cur' : '') + (missing ? ' missing' : '');
}

/** Why this track cannot be played: its file is missing (library scan) or it failed to play in this session. */
function useUnplayable(id: TrackId, missing: boolean | undefined): string | undefined {
  const t = useT();
  const failed = usePlayFail((s) => s.ids[id]);
  return failed ?? (missing ? t('playlist.row.fileNotFound') : undefined);
}
const Warn = ({ why }: { why: string }) => <span className="c-warn" title={why} aria-label={why}><Icon name="warning" size={13} /></span>;

function RowButtons({ q, newest }: { q: number; newest?: number }) {
  const t = useT();
  return (
    <>
      <button className={q >= 0 ? 'rb rb-q queued' : 'rb rb-q'} data-act="queue" data-queue-through={newest} tabIndex={-1}
        title={q >= 0 ? t('playlist.row.inQueue', { n: String(q + 1) }) : t('playlist.row.addQueue')}>{q < 0 ? '+' : q < 99 ? q + 1 : '99+'}</button>
      <button className="rb rb-more" data-act="more" tabIndex={-1} title={t('playlist.row.more')}><Icon name="more" size={16} /></button>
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
  showLoved?: boolean;
  showAlbum: boolean;
  showYear: boolean;
  showFormat?: boolean;
  showPlays?: boolean;
  showAdded?: boolean;
  /** Play-context source id of this list (the playlist id) — tells duplicate copies apart. */
  src?: string;
  /** Occurrence number of this row's track among equal ids in the playlist, and how many copies there are. */
  dup?: number;
  dupN?: number;
  /** Filter «подсветка» mode: this row matches the query. */
  hit?: boolean;
  /** Filter text + hidden-column mask (filterWhy.ts): a row matching only through a hidden column shows that field. */
  mq?: string;
  hidden?: number;
}

/** «· All Hope Is Gone» after the title: the hidden field the filter matched, the matched part marked. */
function Why({ t, q, hidden }: { t: Track | undefined; q: string; hidden: number }) {
  const tr = useT();
  const h = useMemo(() => hiddenHit(t, q, hidden), [t, q, hidden]);
  if (!h) return null;
  const at = h.text.toLocaleLowerCase().indexOf(h.token);
  return (
    <span className="c-why" title={tr(h.field === 'album' ? 'playlist.row.whyAlbum' : h.field === 'year' ? 'playlist.row.whyYear' : 'overlays.details.genre')}>
      {' · '}{at < 0 ? h.text : <>{h.text.slice(0, at)}<mark>{h.text.slice(at, at + h.token.length)}</mark>{h.text.slice(at + h.token.length)}</>}
    </span>
  );
}

/** A virtualized cursor row can still be mounted above the viewport or behind the sticky header. */
function observeCursorRow(row: HTMLDivElement | null) {
  const scroll = row?.closest('.tt-scroll'), frame = scroll?.parentElement;
  if (!row || !scroll || !frame) return;
  const observer = new IntersectionObserver(([entry]) => {
    frame.toggleAttribute('data-cursor-visible', entry.intersectionRatio >= 0.99);
  }, { root: scroll, rootMargin: `-${headHeight()}px 0px 0px`, threshold: 0.99 });
  observer.observe(row);
  return () => { observer.disconnect(); frame.removeAttribute('data-cursor-visible'); };
}

export const PlaylistRow = memo(function PlaylistRow({ i, k, id, top, sel, showNo, showLoved, showAlbum, showYear, showFormat, showPlays, showAdded, src, dup, dupN, hit, mq, hidden }: PlaylistRowProps) {
  const tr = useT();
  const t = useLibrary((s) => s.tracks.get(id));
  const selected = useSelected(sel, k);
  const cursor = useCursorRow(sel, k);
  const [playing, q, newest] = useRowPlayer(id, src, dup, dupN);
  const bad = useUnplayable(id, t?.missing);
  return (
    <div ref={cursor ? observeCursorRow : undefined} className={rowClass('tt-row', playing, selected, cursor, !!bad) + (hit ? ' hit' : '')} data-i={i} role="row" aria-rowindex={i + 2} aria-selected={selected} aria-current={playing ? 'true' : undefined} style={{ transform: `translateY(${top}px)` }}>
      {showNo && <div className="c-no" role="gridcell">{playing ? <Bars paused={playing === 1} /> : k + 1}</div>}
      {showLoved && (
        <div className="c-love-cell" role="gridcell">
          {id >= 0 && (
            <button type="button" className={t?.loved ? 'c-love on' : 'c-love'} data-act="love" tabIndex={-1}
              title={t?.loved ? tr('overlays.menu.unlove') : tr('overlays.menu.love')}
              aria-label={t?.loved ? tr('overlays.menu.unlove') : tr('overlays.menu.love')} aria-pressed={!!t?.loved}>
              <Icon name={t?.loved ? 'heartFill' : 'heart'} size={13} />
            </button>
          )}
        </div>
      )}
      <div className="c-artist ellipsis" role="gridcell">{t?.artist ?? '—'}</div>
      <div className="c-title ellipsis" role="gridcell">{bad && <Warn why={bad} />}{t?.title ?? tr('playlist.row.notInLibrary')}{mq && hidden ? <Why t={t} q={mq} hidden={hidden} /> : null}</div>
      {showAlbum && <div className="c-album ellipsis" role="gridcell">{t?.album}</div>}
      {showYear && <div className="c-year" role="gridcell">{t?.year ?? ''}</div>}
      {showFormat && <div className="c-fmt ellipsis mono" role="gridcell">{t ? formatBadge(t) : ''}</div>}
      {showPlays && <div className="c-plays mono" role="gridcell">{t && t.playCount > 0 ? t.playCount : ''}</div>}
      {showAdded && <div className="c-added mono" role="gridcell">{t?.addedAt ? fmtDate(t.addedAt, { day: '2-digit', month: '2-digit', year: '2-digit' }) : ''}</div>}
      <div className="c-dur" role="gridcell">{t ? dur(t.duration) : ''}</div>
      <RowButtons q={q} newest={newest} />
    </div>
  );
});

export interface AlbumRowProps { i: number; k: number; id: TrackId; sel: Selection; showArtist?: boolean }

export const AlbumRow = memo(function AlbumRow({ i, k, id, sel, showArtist }: AlbumRowProps) {
  const t = useLibrary((s) => s.tracks.get(id));
  const selected = useSelected(sel, k);
  const cursor = useCursorRow(sel, k);
  const [playing, q, newest] = useRowPlayer(id);
  const bad = useUnplayable(id, t?.missing);
  // Compilations / «feat.» tracks (or flat genre/folder lists): show the track artist after the title.
  const albumArtist = useLibrary((s) => (t && !showArtist ? s.albums.get(t.albumId)?.artist : undefined));
  const other = t && t.artist.trim() && (showArtist || (albumArtist !== undefined && t.artist.trim().toLocaleLowerCase() !== albumArtist.trim().toLocaleLowerCase())) ? t.artist : null;
  return (
    <div className={rowClass('al-row', playing, selected, cursor, !!bad)} data-i={i} role="row" aria-rowindex={i + 1} aria-selected={selected} aria-current={playing ? 'true' : undefined}>
      <div className="c-no" role="gridcell">{playing ? <Bars paused={playing === 1} /> : (t?.trackNo ?? k + 1)}</div>
      {other
        ? <div className="c-title al-t" role="gridcell" title={`${t!.title} · ${other}`}>{bad && <Warn why={bad} />}<span className="al-t-name ellipsis">{t!.title}</span><span className="al-t-artist ellipsis">{other}</span></div>
        : <div className="c-title ellipsis" role="gridcell">{bad && <Warn why={bad} />}{t?.title}</div>}
      <div className="c-dur" role="gridcell">{t ? dur(t.duration) : ''}</div>
      <RowButtons q={q} newest={newest} />
    </div>
  );
});
