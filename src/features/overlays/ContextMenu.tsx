/**
 * Context menus (250 px, DESIGN_BRIEF §3.4) for `useUi().menu`: kinds 'tracks' | 'playlist' | 'album'.
 * Opens at the cursor and flips to stay inside the window. Keyboard: ↑↓ Home End PgUp PgDn, Enter/Space, a letter jumps
 * to the next item starting with it, → opens a submenu, ← / Esc closes it; Esc (app.escape) closes the menu.
 * The panel takes focus as soon as it is placed, and keeps every plain key to itself (no play/pause, shuffle or
 * list navigation underneath while a menu is open). Closes on outside pointerdown, wheel/scroll, blur, resize.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { api } from '@/api';
import type { MenuItem, MenuRequest } from '@/store/ui';
import type { Playlist, TrackId } from '@/api/types';
import * as A from '@/actions';
import { Icon } from '@/components/Icon';
import { EQ_PRESETS } from '@/lib/eq';
import { lower, t, useT } from '@/i18n';
import { tracksWord } from '@/lib/format';
import { getTrack, useLibrary } from '@/store/library';
import { resolvePlaylistIds, usePlaylists } from '@/store/playlists';
import { openAlbumEq, toast, useUi } from '@/store/ui';
import { isSmartRule } from '@/features/smart/evaluate';
import { openSmartBuilder } from '@/features/smart/open';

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
  // No batch call in the contract yet: run the per-track calls 32 at a time instead of one by one (Ctrl+A → ♥).
  for (let i = 0; i < ids.length; i += 32) await Promise.all(ids.slice(i, i + 32).map((id) => api.setLoved(id, loved)));
  toast(loved ? (ids.length === 1 ? t('overlays.menu.lovedOne') : t('overlays.menu.lovedMany', { n: ids.length })) : t('overlays.menu.unloved'));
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
    const tk = getTrack(ids[0]); const al = tk ? useLibrary.getState().albums.get(tk.albumId) : undefined;
    if (al) return A.playTracks(al.trackIds, Math.max(0, al.trackIds.indexOf(ids[0])), `album:${al.id}`, al.title);
  }
  return A.playTracks(ids, 0, 'selection', t('overlays.menu.selection'));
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
      { t: 'item', label: t('common.action.play'), hint: 'Enter', run: () => void playSelection(req, ids) },
      { t: 'item', label: t('overlays.menu.playNext'), run: () => void A.playNext(ids) },
      { t: 'item', label: t('overlays.menu.enqueue'), hint: '+', run: () => void A.enqueue(ids) },
    ] };
  }
  const entries: Entry[] = [
    { t: 'item', label: t('common.action.play'), hint: 'Enter', run: () => void playSelection(req, ids) },
    { t: 'item', label: t('overlays.menu.playNext'), run: () => void A.playNext(ids) },
    { t: 'item', label: t('overlays.menu.enqueue'), hint: '+', run: () => void A.enqueue(ids) },
    // «Радио по треку»: a mix of similar tracks starting with this one (features/listening)
    ...(ids.length === 1 ? [{ t: 'item', label: t('overlays.menu.radio'), run: () => void import('@/features/listening/actions').then((m) => m.playRadio(ids[0])) } as Entry] : []),
    { t: 'label', label: t('overlays.menu.addToPlaylist') },
    ...playlistTargets(ids, true),
    { t: 'item', label: t('overlays.menu.newPlaylist'), run: () => void A.createPlaylist(ids) },
  ];
  if (from && from.kind === 'normal' && req.fromIndices?.length) {
    entries.push({ t: 'item', label: t('overlays.menu.removeFrom', { name: from.name }), tone: 'accent', hint: 'Del', run: () => void A.removeFromPlaylist(from.id, req.fromIndices!) });
  }
  entries.push({ t: 'sep' });
  if (first) entries.push({ t: 'item', label: t('overlays.menu.goToAlbum'), run: () => A.openAlbum(first.albumId) });
  entries.push({ t: 'item', label: allLoved ? t('overlays.menu.unlove') : t('overlays.menu.love'), mark: allLoved ? '♥' : undefined, run: () => void setLovedAll(ids, !allLoved) });
  if (first) {
    entries.push({ t: 'item', label: t('overlays.menu.props'), run: () => useUi.setState({ detailsTrackId: first.id, overlay: 'details' }) });
    entries.push({ t: 'item', label: t('overlays.menu.reveal'), run: () => void api.revealInExplorer(first.path) });
  }
  return { title, entries };
}

async function exportPlaylist(p: Playlist) {
  // Native «Сохранить как» dialog. The backend refuses a target inside a library folder (Riff never writes into
  // music folders) and anything that is not .m3u8 / .m3u — the reason comes back as the error text.
  const safe = p.name.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'playlist';
  const path = await api.pickSavePath(`${safe}.m3u8`);
  if (!path) return;
  // smart playlists (user rules and the built-in ones): the contents are computed in the UI → pass what the playlist shows
  const ids = p.kind === 'normal' ? undefined : resolvePlaylistIds(p);
  try { const written = await api.exportPlaylist(p.id, path, ids); toast(t('overlays.menu.exported', { name: p.name, path: written })); } catch (e) { toast(t('overlays.menu.exportFailed', { err: String(e) })); }
}

async function bindEq(p: Playlist, preset: string | null) {
  await api.setPlaylistEqPreset(p.id, preset);
  await usePlaylists.getState().load();
  toast(preset ? t('eq.toast.bound', { preset, name: p.name }) : t('eq.toast.unbound', { name: p.name }));
}

function playlistEntries(req: MenuRequest): { title: string; entries: Entry[] } | null {
  const p = req.playlistId ? usePlaylists.getState().byId(req.playlistId) : undefined;
  if (!p) return null;
  const n = resolvePlaylistIds(p).length;
  const entries: Entry[] = [
    { t: 'item', label: t('common.action.listen'), run: () => void A.playPlaylist(p.id), disabled: !n },
    { t: 'item', label: t('overlays.menu.shuffle'), run: () => void A.playPlaylist(p.id, true), disabled: !n },
    { t: 'item', label: t('overlays.menu.playNext'), run: () => void A.playNext(resolvePlaylistIds(p)), disabled: !n },
    { t: 'item', label: t('overlays.menu.enqueue'), run: () => void A.enqueue(resolvePlaylistIds(p)), disabled: !n },
  ];
  if (p.kind === 'normal') {
    entries.push(
      { t: 'item', label: t('common.action.rename'), hint: 'F2', run: () => void A.renamePlaylist(p.id) },
      {
        t: 'item', label: t('overlays.menu.eqPreset'), hint: p.eqPreset, sub: [
          { t: 'item', label: t('overlays.menu.noPreset'), mark: !p.eqPreset ? '✓' : undefined, run: () => void bindEq(p, null) },
          { t: 'sep' },
          ...Object.keys(EQ_PRESETS).map((k) => ({ t: 'item', label: k, mark: p.eqPreset === k ? '✓' : undefined, run: () => void bindEq(p, k) }) as Entry),
        ],
      },
      { t: 'item', label: t('overlays.menu.export'), run: () => void exportPlaylist(p) },
      { t: 'sep' },
      { t: 'item', label: t('common.action.delete'), tone: 'accent', run: () => void A.deletePlaylist(p.id) },
    );
  } else if (isSmartRule(p.rule)) {
    // user-defined smart playlist (rule builder): editable rules, otherwise like a normal one
    entries.push(
      { t: 'item', label: t('overlays.menu.editRules'), run: () => openSmartBuilder(p.id) },
      { t: 'item', label: t('common.action.rename'), hint: 'F2', run: () => void A.renamePlaylist(p.id) },
      { t: 'item', label: t('overlays.menu.export'), run: () => void exportPlaylist(p) },
      { t: 'sep' },
      { t: 'item', label: t('common.action.delete'), tone: 'accent', run: () => void A.deletePlaylist(p.id) },
    );
  } else {
    // built-in smart playlists («Все треки», «Любимые» …): nothing to edit, but they export like any other
    entries.push({ t: 'item', label: t('overlays.menu.export'), run: () => void exportPlaylist(p) });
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
      { t: 'item', label: t('common.action.listen'), run: () => void A.playTracks(ids, 0, `album:${a.id}`, a.title) },
      { t: 'item', label: t('overlays.menu.playNext'), run: () => void A.playNext(ids) },
      { t: 'item', label: t('overlays.menu.enqueue'), hint: '+', run: () => void A.enqueue(ids) },
      { t: 'item', label: t('overlays.menu.addToPlaylist'), sub: [...playlistTargets(ids, false), { t: 'sep' }, { t: 'item', label: t('overlays.menu.newPlaylist'), run: () => void A.createPlaylist(ids) }] },
      { t: 'sep' },
      { t: 'item', label: t('overlays.menu.albumAutoEq'), run: () => openAlbumEq(a.id) },
      { t: 'item', label: t('overlays.menu.firstTrackProps'), run: () => useUi.setState({ detailsTrackId: ids[0], overlay: 'details' }), disabled: !ids.length },
    ],
  };
}

/** 'custom' menus: plain `{ label, run }` objects are items; submenus map recursively. */
const toEntry = (it: MenuItem): Entry => ({ ...it, t: it.t ?? 'item', sub: it.sub?.map(toEntry) });

export function ContextMenu() {
  useT(); // re-render on a language switch
  const req = useUi((s) => s.menu);
  // Re-evaluate on playlist/library changes while open (✓ marks, loved state).
  usePlaylists((s) => s.list); useLibrary((s) => s.version);
  if (!req) return null;
  const built = req.kind === 'custom' ? { title: req.title, entries: (req.items ?? []).map(toEntry) }
    : req.kind === 'tracks' ? trackEntries(req) : req.kind === 'playlist' ? playlistEntries(req) : albumEntries(req);
  if (!built) return null;
  return <MenuPanel key={`${req.kind}:${req.x}:${req.y}`} x={req.x} y={req.y} title={built.title} entries={built.entries} root />;
}

const isItem = (e: Entry) => e.t === 'item' && !e.disabled;
/** Scroll / wheel events this soon after a menu opened are the tail of the scroll that was under way. */
const SCROLL_GRACE_MS = 200;

/** Exported for reuse (e.g. a "⋯" button can render its own static menu). */
export function MenuPanel({ x, y, title, entries, root, onClose = closeMenu, anchor, autoFocus = true }: {
  x: number; y: number; title?: string; entries: Entry[]; root?: boolean; onClose?: () => void; autoFocus?: boolean;
  /** Submenus: the parent item rect, to flip left when there's no room on the right. */
  anchor?: DOMRect;
}) {
  const t = useT();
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
    // Does not fit below: flip above the pointer when there is room, otherwise just slide up along the edge
    // (a tall menu must not jump to the top of the window, away from the pointer).
    if (top + h > vh - M) top = !anchor && y - h >= M ? y - h : vh - M - h;
    const L = Math.max(M, Math.min(left, vw - w - M)), T = Math.max(M, top);
    // Grow from the corner nearest the cursor / parent item (flips with the menu).
    const ox = anchor ? (L < anchor.left ? 'right' : 'left') : (L + w / 2 < x ? 'right' : 'left');
    const oy = anchor ? 'top' : (T + h / 2 < y ? 'bottom' : 'top');
    setPos({ left: L, top: T, origin: `${oy} ${ox}` });
  }, [x, y, anchor]);
  // Focus once the panel is placed. The measuring pass hides it with `opacity:0`, never `visibility:hidden`:
  // focus() on a hidden element is a no-op, and with motion off (`transition-duration:1ms` on everything) the
  // element is still computed as hidden for a moment after the style is removed — the menu never got focus.
  const placed = pos !== null;
  useLayoutEffect(() => {
    if (!placed || !autoFocus) return;
    ref.current?.focus({ preventScroll: true });
    // Opened from the keyboard (submenu via → / Enter): start on the first item.
    if (anchor) setActive((a) => (a === -1 ? items[0] ?? -1 : a));
    // `items` / `anchor` are read once, on placement.
  }, [placed, autoFocus]);

  // Root only: outside interactions close the whole menu; focus returns where it was.
  useEffect(() => {
    if (!root) return;
    const prev = document.activeElement as HTMLElement | null;
    const inside = (t: EventTarget | null) => t instanceof Node && !!document.querySelector('.cm-layer')?.contains(t);
    const onDown = (e: PointerEvent) => { if (!inside(e.target)) onClose(); };
    // A menu opened while the list is still coasting (wheel inertia / smooth scrolling) must not flash and
    // close: scrolling that is merely finishing is ignored for a moment; a deliberate scroll after that closes.
    const openedAt = performance.now();
    const onScroll = (e: Event) => { if (performance.now() - openedAt < SCROLL_GRACE_MS) return; if (!inside(e.target)) onClose(); };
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
  const jump = (n: number | undefined) => {
    if (n === undefined) return;
    setActive(n); setSub(null);
    ref.current?.querySelector<HTMLElement>(`[data-i="${n}"]`)?.scrollIntoView({ block: 'nearest' });
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.target !== ref.current) return; // events from an open submenu are handled there
    const k = e.key;
    // Root Esc bubbles to the global app.escape command (closes the menu); Ctrl/Alt combos stay global (Ctrl+K …).
    if ((k === 'Escape' && root) || e.ctrlKey || e.metaKey || e.altKey) return;
    // Every other key belongs to the menu: nothing leaks to play/pause, shuffle or the list underneath.
    e.stopPropagation();
    if (k === 'ArrowDown' || k === 'ArrowUp') { e.preventDefault(); move(k === 'ArrowDown' ? 1 : -1); }
    else if (k === 'Home' || k === 'PageUp') { e.preventDefault(); jump(items[0]); }
    else if (k === 'End' || k === 'PageDown') { e.preventDefault(); jump(items[items.length - 1]); }
    else if (k === 'Enter' || k === ' ') { e.preventDefault(); if (active >= 0) choose(active, true); }
    else if (k === 'ArrowRight') { e.preventDefault(); if (active >= 0 && entries[active].sub) choose(active, true); }
    else if (k === 'ArrowLeft' || k === 'Escape') { e.preventDefault(); if (!root) onClose(); }
    else if (k === 'Tab') { e.preventDefault(); move(e.shiftKey ? -1 : 1); }
    else if (k.length === 1) {
      // Type-ahead: the next item whose label starts with the typed character.
      e.preventDefault();
      const ch = lower(k);
      const from = items.indexOf(active);
      for (let n = 1; n <= items.length; n++) {
        const i = items[(from + n + items.length) % items.length];
        if (lower(entries[i].label ?? '').startsWith(ch)) { jump(i); break; }
      }
    } else e.preventDefault(); // F-keys etc. do nothing while a menu is open
  };

  const style: CSSProperties = pos ? { left: pos.left, top: pos.top, width: W, transformOrigin: pos.origin } : { left: x, top: y, width: W, opacity: 0, pointerEvents: 'none', animation: 'none' };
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
    <div ref={ref} className={`cm surface ${anchor ? 'cm-sub' : ''} ${pos?.origin.endsWith('right') ? 'from-right' : ''}`} role="menu" aria-label={title ?? t('overlays.menu.aria')} tabIndex={-1} style={style} onKeyDown={onKey} onContextMenu={(e) => e.preventDefault()}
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
