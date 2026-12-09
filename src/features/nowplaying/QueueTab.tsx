/**
 * Queue tab: numbered user queue + «Далее из «<context>»» — the next 5 tracks of the play context (dimmed), from
 * the engine's promise `PlayerState.upNext`: the real play order, the shuffle order too (double-click = play from there).
 *
 * The queue is virtualized (fixed 50 px rows inside the panel's scroll container `.np-body`): a queue of thousands
 * (Ctrl+A → «В очередь») mounts ~20 rows, and a change costs the same as with ten.
 *   mouse     drag = reorder (edge autoscroll) · double-click = play now · ✕ = remove · right-click = menu
 *   keyboard  ↑ ↓ Home End PgUp PgDn · Enter = play now · Delete = remove · Alt+↑/↓ = move
 *   drop      tracks dragged from a table / album land at the pointer (src/lib/dnd.ts target)
 * Motion: rows glide to their new slot and new rows slide in — computed from row indices (no layout reads),
 * for mounted rows only; bulk changes appear without motion.
 */
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useShallow } from 'zustand/react/shallow';
import { api } from '@/api';
import { UP_NEXT_QUEUE_MAX, type QueueGap, type QueueKey, type TrackId } from '@/api/types';
import { enqueue, openAlbum, openArtist, playNext, toggleLoved } from '@/actions';
import { runCommand } from '@/commands/registry';
import { Icon } from '@/components/Icon';
import { useT } from '@/i18n';
import { useDropTarget } from '@/lib/dnd';
import { artistTitle, formatTime } from '@/lib/format';
import { glide, motionOn } from '@/lib/motion';
import { getTrack, useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useUi } from '@/store/ui';
import { usePlayFail } from '@/features/transport/playerErrors';
import { clearQueue, insertIntoQueue, moveQueueItem, playQueueItem, removeQueueItem } from './queueActions';
import { canShuffleQueue, isNoopGap } from './reorder';
import { nextNote, upNextContext, upNextIndices } from './upNext';
import { useContextName } from './contextName';

// Kept for older importers (fullscreen now-playing); new code imports from './upNext'.
export { upNextIndices };

/** Row pitch in px — must match `.np-qrow{height}` in nowplaying.css. */
const QROW_H = 50;
/** More rows than this added/removed in one change → no motion (bulk enqueue, «Очистить»). */
const FLIP_MAX = 40;
const PAGE = 8;

const EMPTY_KEYS: QueueKey[] = [];
const queueGap = (keys: QueueKey[], gap: number): QueueGap =>
  gap <= 0 ? 'front' : gap >= keys.length ? 'end' : { before: keys[gap] };

/**
 * Queue motion for the mounted rows: a row that stays glides from its old slot (FLIP via the `translate`
 * property — rows are positioned with `transform`), a new row slides in. Old positions come from the previous
 * key order, so nothing is measured; rows that only scroll into view never animate (the effect runs on queue
 * changes, not on scroll).
 */
function useQueueFlip(list: React.RefObject<HTMLDivElement | null>, keys: QueueKey[]) {
  const prev = useRef<QueueKey[] | null>(null);
  useLayoutEffect(() => {
    const was = prev.current; prev.current = keys;
    const el = list.current;
    if (!was || !el || !motionOn() || Math.abs(was.length - keys.length) > FLIP_MAX) return;
    const rows = el.querySelectorAll<HTMLElement>('[data-qkey]');
    if (!rows.length) return;
    const old = new Map<QueueKey, number>();
    for (let i = 0; i < was.length; i++) old.set(was[i], i);
    const dur = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--dur-3')) || 200;
    const far = (el.parentElement?.parentElement?.clientHeight ?? 600) + QROW_H; // rows from far away slide in from the edge
    for (const r of rows) {
      const to = Number(r.dataset.qi), from = old.get(keys[to]);
      if (from === undefined) r.animate([{ opacity: 0, translate: '-8px 0' }, { opacity: 1, translate: '0 0' }], { duration: dur, easing: 'cubic-bezier(.22,1,.36,1)' });
      else if (from !== to) glide(r, 0, Math.max(-far, Math.min(far, (from - to) * QROW_H)), dur);
    }
  }, [list, keys]);
}

export function QueueTab({ queue }: { queue: TrackId[] }) {
  const t = useT();
  const keys = usePlayer(useShallow((s) => s.queueKeys ?? EMPTY_KEYS));
  const displayed = useRef(keys);
  useLayoutEffect(() => { displayed.current = keys; }, [keys]);
  const note = usePlayer(nextNote); // stop-after-current / repeat-one: what the end of this track really does
  const ctxName = useContextName();
  // The engine's promise (`upNext`, the real shuffle order too) minus the queue rows above.
  // One selector: [upNextIndex, trackId, upNextIndex, trackId, …].
  const next = usePlayer(useShallow((s) => upNextContext(s).flatMap((e) => [e.index, e.trackId])));
  const longQueue = queue.length > UP_NEXT_QUEUE_MAX;

  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lineRef = useRef<HTMLDivElement>(null);
  /** The panel body scrolls (queue + «Далее»), not the list itself. */
  const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => { setScrollEl(rootRef.current?.closest<HTMLElement>('.np-body') ?? null); }, []);

  const v = useVirtualizer({ count: queue.length, getScrollElement: () => scrollEl, estimateSize: () => QROW_H, overscan: 6 });
  useQueueFlip(listRef, keys);

  const [cursor, setCursor] = useState<QueueKey | null>(null);
  const curIdx = useMemo(() => cursor === null ? -1 : keys.indexOf(cursor), [cursor, keys]);
  const [dragFrom, setDragFrom] = useState<QueueKey | null>(null);

  /** Insertion gap (0..length) under a viewport y; one layout read. */
  const gapAtY = useCallback((y: number) => {
    const el = listRef.current; if (!el) return 0;
    return Math.max(0, Math.min(displayed.current.length, Math.round((y - el.getBoundingClientRect().top) / QROW_H)));
  }, []);
  const showLine = useCallback((gap: number | null) => {
    const line = lineRef.current; if (!line) return;
    line.style.display = gap == null ? 'none' : 'block';
    if (gap != null) line.style.transform = `translateY(${gap * QROW_H - 1}px)`;
  }, []);

  // ---- local pointer reorder (with edge autoscroll) ----
  const onRowDown = useCallback((e: React.PointerEvent, key: QueueKey) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    setCursor(key);
    const d = { y0: e.clientY, y: e.clientY, started: false, raf: 0 };
    let rows = displayed.current, from = rows.indexOf(key);
    const place = () => {
      if (rows !== displayed.current) { rows = displayed.current; from = rows.indexOf(key); }
      const gap = gapAtY(d.y);
      showLine(from < 0 || isNoopGap(from, gap) ? null : gap);
    };
    const autoscroll = () => {
      d.raf = 0;
      const sc = rootRef.current?.closest<HTMLElement>('.np-body'); if (!sc || !d.started) return;
      const r = sc.getBoundingClientRect(), EDGE = 36;
      const over = d.y < r.top + EDGE ? d.y - (r.top + EDGE) : d.y > r.bottom - EDGE ? d.y - (r.bottom - EDGE) : 0;
      if (!over) return;
      const before = sc.scrollTop;
      sc.scrollTop += Math.sign(over) * Math.min(20, 2 + Math.abs(over) / 3);
      if (sc.scrollTop !== before) { place(); d.raf = requestAnimationFrame(autoscroll); }
    };
    const onMove = (ev: PointerEvent) => {
      d.y = ev.clientY;
      if (!d.started) { if (Math.abs(d.y - d.y0) < 4) return; d.started = true; setDragFrom(key); }
      place();
      if (!d.raf) d.raf = requestAnimationFrame(autoscroll);
    };
    const onEnd = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onEnd); window.removeEventListener('pointercancel', onEnd);
      cancelAnimationFrame(d.raf);
      const moved = d.started; d.started = false;
      showLine(null); setDragFrom(null);
      if (ev.type !== 'pointerup' || !moved) return;
      const latest = displayed.current, index = latest.indexOf(key), gap = gapAtY(ev.clientY);
      if (index >= 0 && !isNoopGap(index, gap)) void moveQueueItem(key, queueGap(latest, gap));
    };
    window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onEnd); window.addEventListener('pointercancel', onEnd);
  }, [gapAtY, showLine]);

  // ---- drop target: tracks dragged from a table / album page land at the pointer ----
  useDropTarget(rootRef, {
    accepts: (p) => p.kind === 'tracks',
    onOver: (_p, pt) => showLine(gapAtY(pt.y)),
    onLeave: () => showLine(null),
    onDrop: (p, pt) => { showLine(null); if (p.kind === 'tracks') void insertIntoQueue(p.trackIds, queueGap(displayed.current, gapAtY(pt.y))); },
  });

  // ---- keyboard (the list is one tab stop) ----
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget) return; // the ✕ buttons keep their own keys
    const n = keys.length; if (!n) return;
    const i = Math.max(0, curIdx);
    const go = (to: number) => { const t = Math.max(0, Math.min(n - 1, to)); setCursor(keys[t]); v.scrollToIndex(t, { align: 'auto' }); };
    const k = e.key;
    let used = true;
    if (e.altKey && !e.ctrlKey && (k === 'ArrowUp' || k === 'ArrowDown')) {
      const to = i + (k === 'ArrowDown' ? 1 : -1);
      if (curIdx >= 0 && to >= 0 && to < n) {
        void moveQueueItem(keys[i], to > i ? { after: keys[to] } : { before: keys[to] });
        v.scrollToIndex(to, { align: 'auto' });
      }
    } else if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) used = false; // volume, seek ±30 s … stay global
    else if (k === 'ArrowDown') go(curIdx < 0 ? 0 : i + 1);
    else if (k === 'ArrowUp') go(curIdx < 0 ? n - 1 : i - 1);
    else if (k === 'Home') go(0);
    else if (k === 'End') go(n - 1);
    else if (k === 'PageDown') go(i + PAGE);
    else if (k === 'PageUp') go(i - PAGE);
    else if (k === 'Enter') { if (curIdx >= 0) void playQueueItem(keys[i]); }
    else if (k === 'Delete' || k === 'Backspace') {
      if (curIdx >= 0) { void removeQueueItem(keys[i]); setCursor(keys[i + 1] ?? keys[i - 1] ?? null); }
    }
    else used = false;
    if (used) { e.preventDefault(); e.stopPropagation(); }
  };

  // ---- context menu (right-click a row; Menu key / Shift+F10 → the cursor row) ----
  const onContextMenu = (e: React.MouseEvent) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-qrow]');
    const i = row ? Number(row.dataset.qi) : e.target === e.currentTarget ? curIdx : -1;
    const id = queue[i], key = keys[i];
    if (id == null || key == null) return;
    e.preventDefault();
    setCursor(key);
    const trk = getTrack(id);
    // Keyboard-opened menus have no pointer position: anchor them to the row.
    const at = e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : (() => { const r = listRef.current!.getBoundingClientRect(); return { x: Math.round(r.left + 40), y: Math.round(r.top + i * QROW_H + QROW_H - 6) }; })();
    const local = !!trk && trk.id >= 0;
    useUi.setState({ menu: {
      kind: 'custom', ...at, title: trk ? artistTitle(trk) : t('player.queue.title'),
      items: [
        { label: t('player.queue.playNow'), hint: 'Enter', run: () => void playQueueItem(key) },
        ...(i > 0 ? [{ label: t('player.queue.toFront'), run: () => void moveQueueItem(key, 'front') }] : []),
        { label: t('player.queue.remove'), hint: 'Del', tone: 'accent', run: () => void removeQueueItem(key) },
        ...(trk ? [
          { t: 'sep' as const },
          ...(local ? [{ addToPlaylist: [trk.id] }] : []),
          ...(trk.albumId > 0 ? [{ label: t('player.queue.goAlbum'), run: () => openAlbum(trk.albumId) }] : []),
          ...(local && trk.artist.trim() ? [{ label: t('playlist.menu.goToArtist'), run: () => { openArtist(trk.artist); } }] : []),
          ...(local ? [{ label: trk.loved ? t('overlays.menu.unlove') : t('overlays.menu.love'), mark: trk.loved ? '♥' : undefined, run: () => void toggleLoved(trk.id) }] : []),
          { label: t('player.queue.properties'), run: () => useUi.setState({ detailsTrackId: trk.id, overlay: 'details' }) },
          ...(local && trk.path ? [{ label: t('overlays.menu.reveal'), run: () => void api.revealInExplorer(trk.path) }] : []),
        ] : []),
        { t: 'sep' },
        { label: t('player.queue.saveAsPlaylist'), run: () => runCommand('queue.saveAsPlaylist') },
        ...(canShuffleQueue(queue) ? [{ label: t('player.queue.shuffle'), run: () => runCommand('queue.shuffle') }] : []),
        { label: t('player.queue.clear'), tone: 'accent', run: () => void clearQueue() },
      ],
    } });
  };

  const digits = String(queue.length).length;
  return (
    <div ref={rootRef} className="np-queue">
      <div
        ref={listRef} className="np-qlist" role="listbox" aria-label={t('player.queue.title')} tabIndex={queue.length ? 0 : -1}
        aria-activedescendant={curIdx >= 0 ? `q-${keys[curIdx]}` : undefined}
        style={{ height: queue.length * QROW_H, ['--qno' as string]: `${Math.max(22, digits * 7 + 4)}px` }}
        onKeyDown={onKeyDown} onContextMenu={onContextMenu}
      >
        {v.getVirtualItems().map((it) => (
          <QueueRow key={keys[it.index]} rowKey={keys[it.index]} index={it.index} top={it.start} trackId={queue[it.index]}
            dragging={dragFrom === keys[it.index]} cur={curIdx === it.index} onDown={onRowDown} />
        ))}
        <div ref={lineRef} className="np-qline" />
      </div>
      {!queue.length && <div className="np-empty">{t('player.queue.empty')}</div>}
      {ctxName != null && (
        <>
          <div className="label np-next-label ellipsis">{ctxName ? t('player.queue.nextFrom', { name: ctxName }) : t('player.mini.next')}</div>
          {note && <div className="np-next-note">{t(note === 'stopAfter' ? 'player.queue.stopAfter' : 'player.queue.repeatOne')}</div>}
          {next.length ? (
            Array.from({ length: next.length / 2 }, (_, k) => <UpNextRow key={`${next[2 * k]}:${next[2 * k + 1]}`} index={next[2 * k]} trackId={next[2 * k + 1]} />)
          ) : longQueue ? (
            <div className="np-next-note">{t('player.queue.queueFirst')}</div>
          ) : !note ? (
            <div className="np-next-note">{t('player.queue.lastTrack')}</div>
          ) : null}
        </>
      )}
    </div>
  );
}

const QueueRow = memo(function QueueRow({ rowKey, index, top, trackId, dragging, cur, onDown }: {
  rowKey: QueueKey; index: number; top: number; trackId: TrackId; dragging: boolean; cur: boolean; onDown: (e: React.PointerEvent, key: QueueKey) => void;
}) {
  const t = useT();
  const trk = useLibrary((s) => s.tracks.get(trackId));
  return (
    <div
      data-qrow data-qkey={`${trackId}#${rowKey}`} data-qi={index} id={`q-${rowKey}`} role="option" aria-selected={cur}
      className={`np-qrow${dragging ? ' dragging' : ''}${cur ? ' cur' : ''}`}
      style={{ transform: `translateY(${top}px)` }}
      onPointerDown={(e) => onDown(e, rowKey)}
      onDoubleClick={(e) => { if (!(e.target as HTMLElement).closest('button')) void playQueueItem(rowKey); }}
      title={t('player.queue.rowTip')}
    >
      <span className="np-qno mono">{index + 1}</span>
      <div className="np-qtext">
        <div className="np-qtitle ellipsis"><Unplayable id={trackId} missing={trk?.missing} />{trk ? trk.title || artistTitle(trk) : '—'}</div>
        <div className="np-qartist ellipsis">{trk?.artist ?? ''}</div>
      </div>
      <span className="np-qdur mono">{trk ? formatTime(trk.duration) : ''}</span>
      <button className="np-qx" tabIndex={-1} title={t('player.queue.remove')} aria-label={t('player.queue.remove')} onClick={(e) => {
        // Slide the row out (--dur-2), then remove; the rows below glide up (useQueueFlip).
        const row = e.currentTarget.closest<HTMLElement>('[data-qrow]');
        const ms = motionOn() ? parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--dur-2')) || 0 : 0;
        if (!row || !ms) { void removeQueueItem(rowKey); return; }
        row.style.pointerEvents = 'none';
        const anim = row.animate([{ opacity: 1, translate: '0 0' }, { opacity: 0, translate: '16px 0' }], { duration: ms, easing: 'cubic-bezier(.65,0,.35,1)', fill: 'forwards' });
        anim.finished.then(async () => {
          await removeQueueItem(rowKey);
          anim.cancel(); row.style.pointerEvents = '';
        }, () => { /* cancelled */ });
      }}><Icon name="close" size={13} style={{ strokeWidth: 2.4 }} /></button>
    </div>
  );
});

/**
 * A row of «Далее». Double-click jumps the play order there (`playUpNext`): the tracks before it count as skipped,
 * the queue and the shuffle order stay, «назад» walks back over the passed tracks.
 */
const UpNextRow = memo(function UpNextRow({ trackId, index }: { trackId: TrackId; index: number }) {
  const t = useT();
  const trk = useLibrary((s) => s.tracks.get(trackId));
  const play = () => void api.playUpNext(index, trackId);
  const onMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const local = !!trk && trk.id >= 0;
    useUi.setState({ menu: {
      kind: 'custom', x: e.clientX, y: e.clientY, title: trk ? artistTitle(trk) : t('player.mini.next'),
      items: [
        { label: t('player.queue.playNow'), run: play },
        { label: t('overlays.menu.playNext'), run: () => void playNext([trackId]) },
        { label: t('overlays.menu.enqueue'), run: () => void enqueue([trackId]) },
        ...(local ? [{ addToPlaylist: [trackId] }] : []),
        ...(trk ? [
          { t: 'sep' as const },
          ...(trk.albumId > 0 ? [{ label: t('player.queue.goAlbum'), run: () => openAlbum(trk.albumId) }] : []),
          ...(local && trk.artist.trim() ? [{ label: t('playlist.menu.goToArtist'), run: () => { openArtist(trk.artist); } }] : []),
          ...(local ? [{ label: trk.loved ? t('overlays.menu.unlove') : t('overlays.menu.love'), mark: trk.loved ? '♥' : undefined, run: () => void toggleLoved(trk.id) }] : []),
          { label: t('player.queue.properties'), run: () => useUi.setState({ detailsTrackId: trk.id, overlay: 'details' }) },
          ...(local && trk.path ? [{ label: t('overlays.menu.reveal'), run: () => void api.revealInExplorer(trk.path) }] : []),
        ] : []),
      ],
    } });
  };
  return (
    <div className="np-nrow" data-upnext={index} onDoubleClick={play} onContextMenu={onMenu} title={t('player.queue.upNextTip')}>
      <div className="ellipsis"><Unplayable id={trackId} missing={trk?.missing} />{trk ? artistTitle(trk) : '—'}</div>
      <span className="mono">{trk ? formatTime(trk.duration) : ''}</span>
    </div>
  );
});

/** ⚠ before a track that cannot play — file missing at the last scan or failed in this session (same mark as the table). */
const Unplayable = memo(function Unplayable({ id, missing }: { id: TrackId; missing: boolean | undefined }) {
  const t = useT();
  const failed = usePlayFail((s) => s.ids[id]);
  const why = failed ?? (missing ? t('player.errors.fileNotFound') : undefined);
  if (!why) return null;
  return <span className="np-warn" title={why} aria-label={why}><Icon name="warning" size={12} /></span>;
});
