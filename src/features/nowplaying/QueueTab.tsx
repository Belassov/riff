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
import { matchesTokens, normalize, queryTokens } from '@/lib/search';
import { moveIndices } from '@/features/playlist/selection';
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

  const [filterText, setFilterText] = useState('');
  const version = useLibrary((s) => s.version);
  const visible = useMemo(() => {
    const toks = queryTokens(filterText);
    if (!toks.length) return queue.map((_, idx) => idx);
    const tracks = useLibrary.getState().tracks;
    const out: number[] = [];
    for (let idx = 0; idx < queue.length; idx++) {
      const tk = tracks.get(queue[idx]);
      if (tk && matchesTokens(normalize(`${tk.artist} ${tk.title} ${tk.album}`), toks)) out.push(idx);
    }
    return out;
  }, [queue, filterText, version]);
  const filtering = !!filterText.trim();

  const v = useVirtualizer({ count: visible.length, getScrollElement: () => scrollEl, estimateSize: () => QROW_H, overscan: 6 });
  useQueueFlip(listRef, keys);

  const [cursor, setCursor] = useState<QueueKey | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<QueueKey>>(() => new Set());
  const anchorRef = useRef<QueueKey | null>(null);
  const curIdx = useMemo(() => (cursor === null ? -1 : visible.findIndex((oi) => keys[oi] === cursor)), [cursor, visible, keys]);
  const [dragFrom, setDragFrom] = useState<QueueKey | null>(null);

  // Drop stale keys when queue mutates underneath.
  const activeSel = useMemo(() => {
    if (!selected.size) return selected;
    const valid = new Set(keys);
    let kept = 0;
    for (const k of selected) if (valid.has(k)) kept++;
    if (kept === selected.size) return selected;
    const next = new Set<QueueKey>();
    for (const k of selected) if (valid.has(k)) next.add(k);
    return next;
  }, [selected, keys]);

  const selectRange = useCallback((fromKey: QueueKey, toKey: QueueKey, additive: boolean) => {
    const a = visible.findIndex((oi) => keys[oi] === fromKey);
    const b = visible.findIndex((oi) => keys[oi] === toKey);
    if (a < 0 || b < 0) return;
    const [lo, hi] = a <= b ? [a, b] : [b, a];
    const next = new Set<QueueKey>(additive ? activeSel : []);
    for (let j = lo; j <= hi; j++) next.add(keys[visible[j]]);
    setSelected(next);
  }, [visible, keys, activeSel]);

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

  // ---- local pointer reorder + multi-select (Ctrl / Shift) ----
  const onRowDown = useCallback((e: React.PointerEvent, key: QueueKey) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    if (e.shiftKey && anchorRef.current != null) {
      selectRange(anchorRef.current, key, e.ctrlKey || e.metaKey);
      setCursor(key);
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(activeSel);
      if (next.has(key)) next.delete(key); else next.add(key);
      setSelected(next);
      setCursor(key);
      anchorRef.current = key;
      return;
    }
    setCursor(key);
    anchorRef.current = key;
    if (!activeSel.has(key)) setSelected(new Set([key]));
    if (filtering) return;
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
      if (ev.type !== 'pointerup') return;
      if (!moved) { setSelected(new Set([key])); return; }
      const latest = displayed.current, index = latest.indexOf(key), gap = gapAtY(ev.clientY);
      if (index >= 0 && !isNoopGap(index, gap)) void moveQueueItem(key, queueGap(latest, gap));
    };
    window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onEnd); window.addEventListener('pointercancel', onEnd);
  }, [activeSel, filtering, gapAtY, selectRange, showLine]);

  // ---- drop target: tracks dragged from a table / album page land at the pointer ----
  useDropTarget(rootRef, {
    accepts: (p) => p.kind === 'tracks',
    onOver: (_p, pt) => showLine(gapAtY(pt.y)),
    onLeave: () => showLine(null),
    onDrop: (p, pt) => { showLine(null); if (p.kind === 'tracks') void insertIntoQueue(p.trackIds, queueGap(displayed.current, gapAtY(pt.y))); },
  });

  const removeKeys = useCallback((toRemove: ReadonlySet<QueueKey>) => {
    if (!toRemove.size) return;
    if (toRemove.size === 1) {
      const [only] = toRemove;
      const idx = keys.indexOf(only);
      void removeQueueItem(only);
      setCursor(keys[idx + 1] ?? keys[idx - 1] ?? null);
      setSelected(new Set());
      return;
    }
    const nextIds = queue.filter((_, idx) => !toRemove.has(keys[idx]));
    void api.setQueue(nextIds);
    setSelected(new Set());
    setCursor(null);
  }, [keys, queue]);

  // ---- keyboard (the list is one tab stop) ----
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget) return; // the ✕ buttons keep their own keys
    const n = visible.length; if (!n) return;
    const i = Math.max(0, curIdx);
    const go = (to: number, extend = false) => {
      const clamped = Math.max(0, Math.min(n - 1, to));
      const key = keys[visible[clamped]];
      if (extend && anchorRef.current != null) selectRange(anchorRef.current, key, false);
      else { setSelected(new Set([key])); anchorRef.current = key; }
      setCursor(key);
      v.scrollToIndex(clamped, { align: 'auto' });
    };
    const k = e.key;
    let used = true;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && k.toLowerCase() === 'a') {
      setSelected(new Set(visible.map((oi) => keys[oi])));
    } else if (k === 'Escape' && activeSel.size > 1) {
      setSelected(cursor != null ? new Set([cursor]) : new Set());
    } else if (e.altKey && !e.ctrlKey && !filtering && (k === 'ArrowUp' || k === 'ArrowDown')) {
      const selIdx = keys.map((rk, idx) => (activeSel.has(rk) ? idx : -1)).filter((idx) => idx >= 0);
      if (selIdx.length > 1) {
        const dir = k === 'ArrowDown' ? 1 : -1;
        const at = dir < 0 ? selIdx[0] - 1 : selIdx[selIdx.length - 1] + 2;
        if ((dir < 0 && selIdx[0] > 0) || (dir > 0 && selIdx[selIdx.length - 1] < keys.length - 1)) {
          const res = moveIndices(queue, selIdx, at);
          void api.setQueue(res.list);
        }
      } else {
        const oi = curIdx >= 0 ? visible[i] : -1;
        const to = oi + (k === 'ArrowDown' ? 1 : -1);
        if (oi >= 0 && to >= 0 && to < keys.length) {
          void moveQueueItem(keys[oi], to > oi ? { after: keys[to] } : { before: keys[to] });
          v.scrollToIndex(to, { align: 'auto' });
        }
      }
    } else if (e.ctrlKey || e.metaKey || e.altKey) used = false; // volume, seek ±30 s … stay global
    else if (k === 'ArrowDown') go(curIdx < 0 ? 0 : i + 1, e.shiftKey);
    else if (k === 'ArrowUp') go(curIdx < 0 ? n - 1 : i - 1, e.shiftKey);
    else if (k === 'Home') go(0, e.shiftKey);
    else if (k === 'End') go(n - 1, e.shiftKey);
    else if (k === 'PageDown') go(i + PAGE, e.shiftKey);
    else if (k === 'PageUp') go(i - PAGE, e.shiftKey);
    else if (k === 'Enter' && !e.shiftKey) { if (curIdx >= 0) void playQueueItem(keys[visible[i]]); }
    else if ((k === 'Delete' || k === 'Backspace') && !e.shiftKey) {
      if (activeSel.size > 0) removeKeys(activeSel);
      else if (curIdx >= 0) removeKeys(new Set([keys[visible[i]]]));
    }
    else used = false;
    if (used) { e.preventDefault(); e.stopPropagation(); }
  };

  // ---- context menu (right-click a row; Menu key / Shift+F10 → the cursor row) ----
  const onContextMenu = (e: React.MouseEvent) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-qrow]');
    const visI = row ? Number(row.dataset.vi) : e.target === e.currentTarget ? curIdx : -1;
    const origI = visI >= 0 ? visible[visI] : -1;
    const id = origI >= 0 ? queue[origI] : undefined, key = origI >= 0 ? keys[origI] : undefined;
    if (id == null || key == null) return;
    e.preventDefault();
    setCursor(key);
    const bulk = activeSel.has(key) && activeSel.size > 1 ? activeSel : null;
    if (!bulk) setSelected(new Set([key]));
    const at = e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : (() => { const r = listRef.current!.getBoundingClientRect(); return { x: Math.round(r.left + 40), y: Math.round(r.top + visI * QROW_H + QROW_H - 6) }; })();
    if (bulk) {
      const selOrigIdx = keys.map((rk, idx) => (bulk.has(rk) ? idx : -1)).filter((idx) => idx >= 0);
      const selTrackIds = selOrigIdx.map((idx) => queue[idx]);
      const localIds = selTrackIds.filter((tid) => tid >= 0);
      useUi.setState({ menu: {
        kind: 'custom', ...at, title: t('player.queue.selectedTitle', { n: bulk.size }),
        items: [
          { label: t('player.queue.toFront'), run: () => {
            const front = selTrackIds;
            const rest = queue.filter((_, idx) => !bulk.has(keys[idx]));
            void api.setQueue([...front, ...rest]);
          } },
          { label: t('player.queue.removeSelected', { n: bulk.size }), hint: 'Del', tone: 'accent', run: () => removeKeys(bulk) },
          ...(localIds.length ? [{ t: 'sep' as const }, { addToPlaylist: localIds }] : []),
          { t: 'sep' },
          { label: t('player.queue.saveAsPlaylist'), run: () => runCommand('queue.saveAsPlaylist') },
          ...(canShuffleQueue(queue) ? [{ label: t('player.queue.shuffle'), run: () => runCommand('queue.shuffle') }] : []),
          { label: t('player.queue.clear'), tone: 'accent', run: () => void clearQueue() },
        ],
      } });
      return;
    }
    const trk = getTrack(id);
    const local = !!trk && trk.id >= 0;
    useUi.setState({ menu: {
      kind: 'custom', ...at, title: trk ? artistTitle(trk) : t('player.queue.title'),
      items: [
        { label: t('player.queue.playNow'), hint: 'Enter', run: () => void playQueueItem(key) },
        ...(origI > 0 ? [{ label: t('player.queue.toFront'), run: () => void moveQueueItem(key, 'front') }] : []),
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
      {(queue.length > 20 || filtering) && (
        <div className="np-qfilter-wrap">
          <label className="field np-qfilter">
            <Icon name="filter" size={13} />
            <input value={filterText} placeholder={t('player.queue.filterPlaceholder')} spellCheck={false}
              onChange={(e) => setFilterText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape' && filterText) { e.preventDefault(); e.stopPropagation(); setFilterText(''); } }} />
            {filterText && <button type="button" className="pl-filter-x" title={t('playlist.header.clear')} onClick={() => setFilterText('')}><Icon name="close" size={12} /></button>}
          </label>
        </div>
      )}
      <div
        ref={listRef} className="np-qlist" role="listbox" aria-multiselectable="true" aria-label={t('player.queue.title')} tabIndex={visible.length ? 0 : -1}
        aria-activedescendant={curIdx >= 0 ? `q-${keys[visible[curIdx]]}` : undefined}
        style={{ height: visible.length * QROW_H, ['--qno' as string]: `${Math.max(22, digits * 7 + 4)}px` }}
        onKeyDown={onKeyDown} onContextMenu={onContextMenu}
      >
        {v.getVirtualItems().map((it) => {
          const origI = visible[it.index];
          const rk = keys[origI];
          return (
            <QueueRow key={rk} rowKey={rk} visIndex={it.index} index={origI} top={it.start} trackId={queue[origI]}
              dragging={dragFrom === rk} cur={curIdx === it.index} selected={activeSel.has(rk)} onDown={onRowDown} />
          );
        })}
        <div ref={lineRef} className="np-qline" />
      </div>
      {!queue.length && <div className="np-empty">{t('player.queue.empty')}</div>}
      {filtering && !visible.length && queue.length > 0 && <div className="np-empty">{t('playlist.table.notFound')}</div>}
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

const QueueRow = memo(function QueueRow({ rowKey, visIndex, index, top, trackId, dragging, cur, selected, onDown }: {
  rowKey: QueueKey; visIndex: number; index: number; top: number; trackId: TrackId; dragging: boolean; cur: boolean; selected: boolean; onDown: (e: React.PointerEvent, key: QueueKey) => void;
}) {
  const t = useT();
  const trk = useLibrary((s) => s.tracks.get(trackId));
  return (
    <div
      data-qrow data-qkey={`${trackId}#${rowKey}`} data-qi={index} data-vi={visIndex} id={`q-${rowKey}`} role="option" aria-selected={selected || cur}
      className={`np-qrow${dragging ? ' dragging' : ''}${selected ? ' sel' : ''}${cur ? ' cur' : ''}`}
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
