/**
 * Context menus (250 px, DESIGN_BRIEF §3.4) for `useUi().menu`: kinds 'tracks' | 'playlist' | 'album'.
 * Opens at the cursor and flips to stay inside the window. Keyboard: ↑↓ Home End, Enter/Space, → opens a submenu,
 * ← / Esc closes it; Esc (app.escape) closes the menu. Closes on outside pointerdown, wheel/scroll, blur, resize.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { api } from '@/api';
import type { MenuRequest } from '@/store/ui';
import type { Playlist, TrackId } from '@/api/types';
import * as A from '@/actions';
import { Icon } from '@/components/Icon';
import { EQ_PRESETS } from '@/lib/eq';
import { tracksWord } from '@/lib/format';
import { getTrack, useLibrary } from '@/store/library';
import { resolvePlaylistIds, usePlaylists } from '@/store/playlists';
import { askInput, openAlbumEq, toast, useUi } from '@/store/ui';

export interface Entry {
  t: 'item' | 'sep' | 'label';
  label?: string;
  hint?: string;
  /** ✓ or other right-side mark (accent coloured). */
  mark?: string;
  tone?: 'accent' | 'muted';
  run?: () => void;
  sub?: Entry[];
  /** Part of the scrolling block (playlist targets, max 240 px). */
  scroll?: boolean;
  disabled?: boolean;
}

const W = 250;
const closeMenu = () => useUi.setState({ menu: null });

function playlistTargets(ids: TrackId[], scroll: boolean): Entry[] {
  const normals = usePlaylists.getState().list.filter((p) => p.kind === 'normal');
  return normals.map((p) => {
    const have = new Set(p.trackIds);
    const all = ids.length > 0 && ids.every((id) => have.has(id));
    return { t: 'item', label: p.name, scroll, tone: all ? 'muted' : undefined, mark: all ? '✓' : undefined, run: () => void A.addToPlaylist(p.id, ids) } as Entry;
  });
}

async function setLovedAll(ids: TrackId[], loved: boolean) {
  for (const id of ids) await api.setLoved(id, loved);
  toast(loved ? (ids.length === 1 ? 'Добавлено в любимые' : `${tracksWord(ids.length)} → любимые`) : 'Убрано из любимых');
}

function playSelection(req: MenuRequest, ids: TrackId[]) {
  const from = req.fromPlaylistId ? usePlaylists.getState().byId(req.fromPlaylistId) : undefined;
  if (from && ids.length === 1) {
    const list = resolvePlaylistIds(from);
    const at = req.fromIndices?.[0] ?? list.indexOf(ids[0]);
    return A.playTracks(list, at >= 0 ? at : 0, from.id, from.name);
  }
  if (from) return A.playTracks(ids, 0, from.id, from.name);
  if (ids.length === 1) {
    const t = getTrack(ids[0]); const al = t ? useLibrary.getState().albums.get(t.albumId) : undefined;
    if (al) return A.playTracks(al.trackIds, Math.max(0, al.trackIds.indexOf(ids[0])), `album:${al.id}`, al.title);
  }
  return A.playTracks(ids, 0, 'selection', 'Выбранные треки');
}

function trackEntries(req: MenuRequest): { title: string; entries: Entry[] } {
  const ids = req.trackIds ?? [];
  const tracks = ids.map(getTrack).filter((t): t is NonNullable<typeof t> => !!t);
  const first = tracks[0];
  const sameAlbum = tracks.every((t) => t.albumId === first?.albumId);
  const title = tracks.length === 1 ? `${first.artist} — ${first.title}` : `${tracksWord(tracks.length)}${sameAlbum && first ? ` · ${first.album}` : ''}`;
  const from = req.fromPlaylistId ? usePlaylists.getState().byId(req.fromPlaylistId) : undefined;
  const allLoved = tracks.length > 0 && tracks.every((t) => t.loved);
  if (ids.some((id) => id < 0)) {
    // Spotify tracks (negative ids): playback + queue only — no local file, tags or local playlists.
    return { title, entries: [
      { t: 'item', label: 'Играть', hint: 'Enter', run: () => void playSelection(req, ids) },
      { t: 'item', label: 'Играть следующим', run: () => void A.playNext(ids) },
      { t: 'item', label: 'В очередь', hint: '+', run: () => void A.enqueue(ids) },
    ] };
  }
  const entries: Entry[] = [
    { t: 'item', label: 'Играть', hint: 'Enter', run: () => void playSelection(req, ids) },
    { t: 'item', label: 'Играть следующим', run: () => void A.playNext(ids) },
    { t: 'item', label: 'В очередь', hint: '+', run: () => void A.enqueue(ids) },
    { t: 'label', label: 'Добавить в плейлист' },
    ...playlistTargets(ids, true),
    { t: 'item', label: 'Новый плейлист…', hint: '+', run: () => void A.createPlaylist(ids) },
  ];
  if (from && from.kind === 'normal' && req.fromIndices?.length) {
    entries.push({ t: 'item', label: `Убрать из «${from.name}»`, tone: 'accent', hint: 'Del', run: () => void A.removeFromPlaylist(from.id, req.fromIndices!) });
  }
  entries.push({ t: 'sep' });
  if (first) entries.push({ t: 'item', label: 'Перейти к альбому', run: () => A.openAlbum(first.albumId) });
  entries.push({ t: 'item', label: allLoved ? 'Убрать из любимых' : 'Любимое', mark: allLoved ? '♥' : undefined, run: () => void setLovedAll(ids, !allLoved) });
  if (first) {
    entries.push({ t: 'item', label: 'Свойства', run: () => useUi.setState({ detailsTrackId: first.id, overlay: 'details' }) });
    entries.push({ t: 'item', label: 'Показать в Проводнике', run: () => void api.revealInExplorer(first.path) });
  }
  return { title, entries };
}

async function exportPlaylist(p: Playlist) {
  // TODO(tauri): replace with the native save dialog (plugin-dialog) once wired in src-tauri.
  const safe = p.name.replace(/[\\/:*?"<>|]+/g, '_');
  const path = await askInput('Экспорт в .m3u8 — путь к файлу', `${useLibrary.getState().roots[0] ?? 'C:\\Music'}\\${safe}.m3u8`, 'Экспорт');
  if (!path?.trim()) return;
  try { await api.exportPlaylist(p.id, path.trim()); toast(`«${p.name}» → ${path.trim()}`); } catch (e) { toast(`Не удалось экспортировать: ${String(e)}`); }
}

async function bindEq(p: Playlist, preset: string | null) {
  await api.setPlaylistEqPreset(p.id, preset);
  await usePlaylists.getState().load();
  toast(preset ? `«${p.name}» → EQ ${preset}` : `EQ-пресет отвязан от «${p.name}»`);
}

function playlistEntries(req: MenuRequest): { title: string; entries: Entry[] } | null {
  const p = req.playlistId ? usePlaylists.getState().byId(req.playlistId) : undefined;
  if (!p) return null;
  const n = resolvePlaylistIds(p).length;
  const entries: Entry[] = [
    { t: 'item', label: 'Слушать', run: () => void A.playPlaylist(p.id), disabled: !n },
    { t: 'item', label: 'Перемешать', run: () => void A.playPlaylist(p.id, true), disabled: !n },
  ];
  if (p.kind === 'normal') {
    entries.push(
      { t: 'item', label: 'Переименовать', hint: 'F2', run: () => void A.renamePlaylist(p.id) },
      {
        t: 'item', label: 'Привязать EQ-пресет', hint: p.eqPreset, sub: [
          { t: 'item', label: 'Без пресета', mark: !p.eqPreset ? '✓' : undefined, run: () => void bindEq(p, null) },
          { t: 'sep' },
          ...Object.keys(EQ_PRESETS).map((k) => ({ t: 'item', label: k, mark: p.eqPreset === k ? '✓' : undefined, run: () => void bindEq(p, k) }) as Entry),
        ],
      },
      { t: 'item', label: 'Экспорт .m3u8…', run: () => void exportPlaylist(p) },
      { t: 'sep' },
      { t: 'item', label: 'Удалить', tone: 'accent', run: () => void A.deletePlaylist(p.id) },
    );
  }
  return { title: `${p.name} · ${tracksWord(n)}`, entries };
}

function albumEntries(req: MenuRequest): { title: string; entries: Entry[] } | null {
  const a = req.albumId !== undefined ? useLibrary.getState().albums.get(req.albumId) : undefined;
  if (!a) return null;
  const ids = a.trackIds;
  return {
    title: `${a.title} · ${a.artist}`,
    entries: [
      { t: 'item', label: 'Слушать', run: () => void A.playTracks(ids, 0, `album:${a.id}`, a.title) },
      { t: 'item', label: 'В очередь', hint: '+', run: () => void A.enqueue(ids) },
      { t: 'item', label: 'Играть следующим', run: () => void A.playNext(ids) },
      { t: 'item', label: 'Добавить в плейлист', sub: [...playlistTargets(ids, false), { t: 'sep' }, { t: 'item', label: 'Новый плейлист…', run: () => void A.createPlaylist(ids) }] },
      { t: 'sep' },
      { t: 'item', label: 'Авто-EQ альбома…', run: () => openAlbumEq(a.id) },
      { t: 'item', label: 'Свойства первого трека', run: () => useUi.setState({ detailsTrackId: ids[0], overlay: 'details' }), disabled: !ids.length },
    ],
  };
}

export function ContextMenu() {
  const req = useUi((s) => s.menu);
  // Re-evaluate on playlist/library changes while open (✓ marks, loved state).
  usePlaylists((s) => s.list); useLibrary((s) => s.version);
  if (!req) return null;
  const built = req.kind === 'tracks' ? trackEntries(req) : req.kind === 'playlist' ? playlistEntries(req) : albumEntries(req);
  if (!built) return null;
  return <MenuPanel key={`${req.kind}:${req.x}:${req.y}`} x={req.x} y={req.y} title={built.title} entries={built.entries} root />;
}

const isItem = (e: Entry) => e.t === 'item' && !e.disabled;

/** Exported for reuse (e.g. a "⋯" button can render its own static menu). */
export function MenuPanel({ x, y, title, entries, root, onClose = closeMenu, anchor, autoFocus = true }: {
  x: number; y: number; title?: string; entries: Entry[]; root?: boolean; onClose?: () => void; autoFocus?: boolean;
  /** Submenus: the parent item rect, to flip left when there's no room on the right. */
  anchor?: DOMRect;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; origin: string } | null>(null);
  const [active, setActive] = useState(-1);
  const [sub, setSub] = useState<{ i: number; rect: DOMRect; focus: boolean } | null>(null);
  const items = entries.map((e, i) => (isItem(e) ? i : -1)).filter((i) => i >= 0);

  useLayoutEffect(() => {
    const el = ref.current!; const w = el.offsetWidth, h = el.offsetHeight, M = 8;
    const vw = window.innerWidth, vh = window.innerHeight;
    let left = x, top = y;
    if (anchor) { left = anchor.right - 2; top = anchor.top - 7; if (left + w > vw - M) left = anchor.left - w + 2; }
    else if (left + w > vw - M) left = Math.max(M, x - w);
    if (top + h > vh - M) top = anchor ? vh - M - h : Math.max(M, y - h);
    const L = Math.max(M, Math.min(left, vw - w - M)), T = Math.max(M, top);
    // Grow from the corner nearest the cursor / parent item (flips with the menu).
    const ox = anchor ? (L < anchor.left ? 'right' : 'left') : (L + w / 2 < x ? 'right' : 'left');
    const oy = anchor ? 'top' : (T + h / 2 < y ? 'bottom' : 'top');
    setPos({ left: L, top: T, origin: `${oy} ${ox}` });
    if (autoFocus) el.focus({ preventScroll: true });
  }, [x, y, anchor, autoFocus]);

  // Root only: outside interactions close the whole menu; focus returns where it was.
  useEffect(() => {
    if (!root) return;
    const prev = document.activeElement as HTMLElement | null;
    const inside = (t: EventTarget | null) => t instanceof Node && !!document.querySelector('.cm-layer')?.contains(t);
    const onDown = (e: PointerEvent) => { if (!inside(e.target)) onClose(); };
    const onScroll = (e: Event) => { if (!inside(e.target)) onClose(); };
    const onBlur = () => onClose();
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('wheel', onScroll, { capture: true, passive: true });
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('blur', onBlur);
    window.addEventListener('resize', onBlur);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('wheel', onScroll, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('resize', onBlur);
      // Restore focus only if nothing else took it (an action may have opened a modal).
      if (prev?.isConnected && (!document.activeElement || document.activeElement === document.body)) prev.focus({ preventScroll: true });
    };
  }, [root, onClose]);

  const choose = (i: number, viaKey: boolean) => {
    const e = entries[i]; if (!e || !isItem(e)) return;
    if (e.sub) { const el = ref.current?.querySelector<HTMLElement>(`[data-i="${i}"]`); if (el) setSub({ i, rect: el.getBoundingClientRect(), focus: viaKey }); return; }
    closeMenu();
    e.run?.();
  };
  const move = (d: number) => {
    if (!items.length) return;
    const cur = items.indexOf(active);
    const next = items[cur === -1 ? (d > 0 ? 0 : items.length - 1) : (cur + d + items.length) % items.length];
    setActive(next); setSub(null);
    ref.current?.querySelector<HTMLElement>(`[data-i="${next}"]`)?.scrollIntoView({ block: 'nearest' });
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.target !== ref.current) return; // events from an open submenu are handled there
    const k = e.key;
    if (k === 'ArrowDown' || k === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); move(k === 'ArrowDown' ? 1 : -1); }
    else if (k === 'Home' || k === 'End') { e.preventDefault(); e.stopPropagation(); const n = k === 'Home' ? items[0] : items[items.length - 1]; if (n !== undefined) setActive(n); }
    else if (k === 'Enter' || k === ' ') { e.preventDefault(); e.stopPropagation(); if (active >= 0) choose(active, true); }
    else if (k === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); if (active >= 0 && entries[active].sub) choose(active, true); }
    else if ((k === 'ArrowLeft' || k === 'Escape') && !root) { e.preventDefault(); e.stopPropagation(); onClose(); }
    else if (k === 'Tab') { e.preventDefault(); move(e.shiftKey ? -1 : 1); }
    // Root Esc bubbles to the global app.escape command (closes the menu).
  };

  const style: CSSProperties = pos ? { left: pos.left, top: pos.top, width: W, transformOrigin: pos.origin } : { left: x, top: y, width: W, visibility: 'hidden', animation: 'none' };
  // Group consecutive scroll entries into one scrolling block.
  const blocks: Array<{ scroll: boolean; idx: number[] }> = [];
  entries.forEach((e, i) => { const s = !!e.scroll; const last = blocks[blocks.length - 1]; if (last && last.scroll === s && s) last.idx.push(i); else blocks.push({ scroll: s, idx: [i] }); });

  const renderEntry = (i: number) => {
    const e = entries[i];
    if (e.t === 'sep') return <div key={i} className="cm-sep" role="separator" />;
    if (e.t === 'label') return <div key={i} className="cm-label label">{e.label}</div>;
    return (
      <button
        key={i} data-i={i} type="button" role="menuitem" tabIndex={-1} disabled={e.disabled}
        aria-haspopup={e.sub ? 'menu' : undefined} aria-expanded={e.sub ? sub?.i === i : undefined}
        className={`cm-item ${active === i ? 'on' : ''} ${e.tone ?? ''}`}
        onMouseEnter={(ev) => { setActive(i); if (e.sub && !e.disabled) setSub({ i, rect: ev.currentTarget.getBoundingClientRect(), focus: false }); else setSub(null); }}
        onClick={() => choose(i, false)}
      >
        <span className="ellipsis">{e.label}</span>
        {e.mark ? <span className="cm-mark mono">{e.mark}</span> : e.hint ? <span className="cm-hint mono">{e.hint}</span> : null}
        {e.sub && <Icon name="chevronRight" size={13} style={{ color: 'var(--mu)', marginLeft: e.hint || e.mark ? -4 : 0 }} />}
      </button>
    );
  };

  const panel = (
    <div ref={ref} className={`cm surface ${anchor ? 'cm-sub' : ''} ${pos?.origin.endsWith('right') ? 'from-right' : ''}`} role="menu" aria-label={title ?? 'Меню'} tabIndex={-1} style={style} onKeyDown={onKey} onContextMenu={(e) => e.preventDefault()}
      onMouseLeave={() => { if (!sub) setActive(-1); }}>
      {title && <div className="cm-title ellipsis">{title}</div>}
      {blocks.map((b) => (b.scroll
        ? <div key={`s${b.idx[0]}`} className="cm-scroll">{b.idx.map(renderEntry)}</div>
        : b.idx.map(renderEntry)))}
      {sub && entries[sub.i]?.sub && (
        // Rendered inside the parent panel (hovering into it doesn't count as leaving), positioned fixed.
        <MenuPanel key={sub.i} x={sub.rect.right} y={sub.rect.top} anchor={sub.rect} entries={entries[sub.i].sub!} autoFocus={sub.focus}
          onClose={() => { setSub(null); ref.current?.focus({ preventScroll: true }); }} />
      )}
    </div>
  );
  return root ? <div className="cm-layer">{panel}</div> : panel;
}
