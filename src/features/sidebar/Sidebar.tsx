/**
 * Sidebar «Плейлисты» (DESIGN_BRIEF §3.2): list of playlists with mosaic / initials thumb, meta,
 * playing indicator. Click → open, double-click → play it, F2 / menu → rename, right-click → playlist
 * menu. Keyboard (sidebar focused, see commands.ts): ↑/↓ → open prev/next, Enter → focus the track
 * table, Delete → delete. Normal playlists are drop targets for dragged tracks; tracks dropped on the empty
 * space below the list or on «+» make a new playlist of them (name asked, like «Новый плейлист…»);
 * playlists themselves can be dragged to reorder («Все треки» stays first).
 */
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { Playlist, PlaylistId, TrackId } from '@/api/types';
import { addToPlaylist, createPlaylist, openPlaylist, playPlaylist } from '@/actions';
import { runCommand } from '@/commands/registry';
import { Cover } from '@/components/Cover';
import { Icon } from '@/components/Icon';
import { useT } from '@/i18n';
import { beginDrag, useDropTarget } from '@/lib/dnd';
import { coverSlot, initials, tracksGen, tracksWord } from '@/lib/format';
import { normalize } from '@/lib/searchIndex';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { savePlaylistOrder, usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';
import { firstAlbums, usePlaylistIds } from '@/features/playlist/data';
import { moveIndices } from '@/features/playlist/selection';
import { Bars } from '@/features/playlist/rows';
import { isSmartRule } from '@/features/smart/evaluate';
import { createSmartFromTemplate } from '@/features/smart/quick';
import { importPlaylists } from './playlistActions';
import './sidebar.css';

const FIXED_FIRST = 'all';
const groupOf = (p: Playlist) => (p.kind === 'normal' ? 2 : isSmartRule(p.rule) ? 1 : 0);

export function Sidebar() {
  const t = useT();
  // First run (empty library): the built-in smart playlists would be a column of «0 треков» — they appear with the music.
  const libraryEmpty = useLibrary((s) => s.loaded && s.tracks.size === 0);
  const allList = usePlaylists(useShallow((s) => s.list.filter((p) => !libraryEmpty || p.kind === 'normal')));
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterText, setFilterText] = useState('');
  const filterRef = useRef<HTMLInputElement>(null);
  const showSearch = allList.length > 12 || filterOpen;
  useEffect(() => { if (filterOpen) filterRef.current?.focus(); }, [filterOpen]);
  const visible = useMemo(() => {
    const q = normalize(filterText.trim());
    return q ? allList.filter((p) => normalize(p.name).includes(q)) : allList;
  }, [allList, filterText]);
  const ids = useMemo(() => visible.map((p) => p.id), [visible]);
  const listRef = useRef<HTMLDivElement>(null);
  const lineRef = useRef<HTMLDivElement>(null);
  const insert = useRef(-1);

  const indRef = useRef<HTMLDivElement>(null);
  const activeId = useUi((s) => s.activePlaylistId);
  const inPlaylists = useSettings((s) => s.view === 'playlist');

  // Active accent fill = one indicator that glides between items (FLIP-free: one transform per change).
  useLayoutEffect(() => {
    const ind = indRef.current, list = listRef.current; if (!ind || !list) return;
    const el = inPlaylists ? list.querySelector<HTMLElement>(`[data-pid="${CSS.escape(activeId)}"]`) : null;
    if (!el) { ind.style.opacity = '0'; return; }
    const top = list.scrollTop;
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const appear = ind.style.opacity !== '1' || top !== list.scrollTop;
    if (appear) ind.style.transition = 'none'; // first placement / coming back from the library: no glide
    ind.style.transform = `translateY(${el.offsetTop}px)`; ind.style.height = `${el.offsetHeight}px`; ind.style.opacity = '1';
    if (appear) { void ind.offsetWidth; ind.style.transition = ''; }
  }, [activeId, inPlaylists, ids]);

  // A reorder that arrives from the backend moves the focused item's element in the DOM, and the browser drops the
  // focus on such a move (Alt+↑ ↑ ↓ lost its third key under load): put the keyboard back on the same playlist.
  const focusedPid = useRef<string | null>(null);
  useLayoutEffect(() => {
    const list = listRef.current, pid = focusedPid.current;
    if (!list || !pid) return;
    const a = document.activeElement;
    if (a && a !== document.body && list.contains(a)) return;
    if (a && a !== document.body) { focusedPid.current = null; return; } // the user went elsewhere
    list.querySelector<HTMLElement>(`[data-pid="${CSS.escape(pid)}"]`)?.focus({ preventScroll: true });
  }, [ids]);

  const items = () => [...(listRef.current?.querySelectorAll<HTMLElement>('[data-pid]') ?? [])];
  const hideLine = () => { if (lineRef.current) lineRef.current.style.display = 'none'; insert.current = -1; };

  // Reorder playlists by dragging them inside the list.
  useDropTarget(listRef, {
    accepts: (d) => d.kind === 'playlist',
    onOver: (_d, pt) => {
      const els = items(); if (!els.length) return;
      let idx = els.length;
      for (let i = 0; i < els.length; i++) { const r = els[i].getBoundingClientRect(); if (pt.y < r.top + r.height / 2) { idx = i; break; } }
      if (els[0]?.dataset.pid === FIXED_FIRST) idx = Math.max(1, idx);
      insert.current = idx;
      const line = lineRef.current!;
      const top = idx < els.length ? els[idx].offsetTop - 2 : els[els.length - 1].offsetTop + els[els.length - 1].offsetHeight;
      line.style.display = 'block'; line.style.transform = `translateY(${top}px)`;
    },
    onLeave: hideLine,
    onDrop: (d) => {
      const at = insert.current; hideLine();
      if (d.kind !== 'playlist' || at < 0) return;
      const list = usePlaylists.getState().list;
      const from = list.findIndex((p) => p.id === d.playlistId); if (from < 0) return;
      const next = moveIndices(list, [from], at).list;
      if (next.every((p, i) => p === list[i])) return;
      usePlaylists.setState({ list: next });
      void savePlaylistOrder(next.map((p) => p.id));
    },
  });

  // «+» takes dropped tracks too: a new playlist of them.
  const addRef = useRef<HTMLButtonElement>(null);
  useDropTarget(addRef, { accepts: (d) => d.kind === 'tracks', onDrop: (d) => { if (d.kind === 'tracks') void createPlaylist(d.trackIds); } });

  const pidOf = (t: EventTarget | null) => (t instanceof Element ? (t.closest('[data-pid]') as HTMLElement | null)?.dataset.pid : undefined);

  return (
    <div className="sb">
      <div className="sb-head">
        <span className="label">{t('sidebar.title')}</span>
        <div className="sb-head-acts">
          {showSearch && (
            <button className={`sb-search-btn ${filterOpen ? 'on' : ''}`} title={t('playlist.menu.filterPlaceholder')} aria-label={t('playlist.menu.filterPlaceholder')} aria-pressed={filterOpen}
              onClick={() => { if (filterOpen) { setFilterText(''); setFilterOpen(false); } else setFilterOpen(true); }}><Icon name="search" size={13} /></button>
          )}
          <button className="sb-add" ref={addRef} title={t('sidebar.addTitle')} aria-haspopup="menu"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              useUi.setState({ menu: { kind: 'custom', x: r.left, y: r.bottom + 4, title: t('sidebar.createMenu'), items: [
                { label: t('sidebar.newPlaylist'), hint: 'Ctrl N', run: () => void createPlaylist() },
                { label: t('sidebar.newSmart'), run: () => runCommand('playlist.newSmart') },
                { label: t('sidebar.importM3u'), run: () => void importPlaylists() },
                { t: 'sep' },
                { label: t('smart.tpl.recentName'), run: () => void createSmartFromTemplate('recent-played') },
              ] } });
            }}><Icon name="plus" size={14} /></button>
        </div>
      </div>
      {filterOpen && (
        <label className="field sb-filter">
          <Icon name="filter" size={13} />
          <input ref={filterRef} value={filterText} placeholder={t('playlist.menu.filterPlaceholder')} spellCheck={false}
            onChange={(e) => setFilterText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setFilterText(''); setFilterOpen(false); } }} />
          {filterText && <button type="button" className="pl-filter-x" title={t('playlist.header.clear')} onClick={() => setFilterText('')}><Icon name="close" size={12} /></button>}
        </label>
      )}
      <div className="sb-list" ref={listRef} data-dnd-scroll role="listbox" aria-label={t('sidebar.listAria')}
        onFocus={(e) => { focusedPid.current = pidOf(e.target) ?? null; }}
        // a DOM move blurs inside the same commit, before the next frame: only a blur that lasts means «gone elsewhere»
        onBlur={() => requestAnimationFrame(() => { if (!listRef.current?.contains(document.activeElement)) focusedPid.current = null; })}
        onPointerDown={(e) => {
          if (filterText.trim()) return;
          const id = pidOf(e.target); if (!id || id === FIXED_FIRST) return;
          const name = usePlaylists.getState().byId(id)?.name ?? '';
          beginDrag(e, { kind: 'playlist', playlistId: id }, { label: name });
        }}
        onClick={(e) => { const id = pidOf(e.target); if (id) openPlaylist(id); }}
        onDoubleClick={(e) => { const id = pidOf(e.target); if (id) void playPlaylist(id); }}
        onContextMenu={(e) => {
          const id = pidOf(e.target); if (!id) return;
          e.preventDefault();
          useUi.setState({ menu: { kind: 'playlist', playlistId: id, x: e.clientX, y: e.clientY } });
        }}>
        <div className="sb-ind" ref={indRef} aria-hidden />
        {visible.map((p, i) => (
          <Fragment key={p.id}>
            {i > 0 && !filterText.trim() && groupOf(p) !== groupOf(visible[i - 1]) && <div className="sb-sep" aria-hidden />}
            <SidebarItem id={p.id} />
          </Fragment>
        ))}
        {filterText.trim() && !visible.length && <div className="sb-empty">{t('playlist.menu.noPlaylistMatch')}</div>}
        {libraryEmpty && !ids.length && <div className="sb-empty">{t('sidebar.empty')}</div>}
        <NewFromDrop />
        <div className="sb-line" ref={lineRef} />
      </div>
      <SidebarFoot />
    </div>
  );
}

/**
 * The empty space below the last playlist (at least one item tall): dropping tracks there makes a new playlist
 * of them. While tracks hover it, it shows the ring and «Новый плейлист из N треков».
 */
const NewFromDrop = memo(function NewFromDrop() {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(0);
  useDropTarget(ref, {
    accepts: (d) => d.kind === 'tracks',
    onEnter: (d) => { if (d.kind === 'tracks') setOver(d.trackIds.length); },
    onLeave: () => setOver(0),
    onDrop: (d) => { setOver(0); if (d.kind === 'tracks') void createPlaylist(d.trackIds); },
  });
  return <div className="sb-drop" ref={ref} aria-hidden>{over > 0 && <span className="sb-drop-t"><Icon name="plus" size={13} />{t('sidebar.dropNew', { tracks: tracksGen(over) })}</span>}</div>;
});

/** Tiny footer link to the «Статистика» page (no header tab on purpose; also `view.stats` in the palette). */
const SidebarFoot = memo(function SidebarFoot() {
  const t = useT();
  const on = useSettings((s) => s.view === 'stats');
  // No history (switched off, or nothing to listen to yet) → nothing to show there: the link goes away
  // (the page stays in Ctrl+K and Настройки → Библиотека).
  const history = useSettings((s) => s.historyEnabled);
  const empty = useLibrary((s) => s.loaded && s.tracks.size === 0);
  if ((!history || empty) && !on) return null;
  return (
    <div className="sb-foot">
      <button className={on ? 'sb-foot-link on' : 'sb-foot-link'} title={t('sidebar.statsTitle')} onClick={() => runCommand('view.stats')}>{t('sidebar.stats')}</button>
    </div>
  );
});

const SidebarItem = memo(function SidebarItem({ id }: { id: PlaylistId }) {
  const t = useT();
  const p = usePlaylists((s) => s.list.find((x) => x.id === id));
  const ids = usePlaylistIds(p);
  const isActive = useUi((s) => s.activePlaylistId === id);
  // Only the active item listens to the view switch (others would all re-render on Плейлисты ↔ Библиотека).
  const active = useSettings((s) => isActive && s.view === 'playlist');
  const playing = usePlayer((s) => (s.context?.sourceId === id && s.status !== 'stopped' ? (s.status === 'playing' ? 2 : 1) : 0));
  const ref = useRef<HTMLButtonElement>(null);
  const normal = p?.kind === 'normal';
  useDropTarget(ref, {
    accepts: (d) => normal && d.kind === 'tracks',
    onDrop: (d) => { if (d.kind === 'tracks') void addToPlaylist(id, d.trackIds); },
  });
  if (!p) return null;
  return (
    <button ref={ref} className={active ? 'sb-item on' : 'sb-item'} data-pid={id} title={p.name} role="option" aria-selected={active}
      tabIndex={isActive ? 0 : -1}>
      <PlaylistThumb ids={ids} name={p.name} />
      <span className="sb-text">
        <span className="sb-name ellipsis">{p.name}</span>
        <span className="sb-meta">{normal || p.rule === 'all' ? tracksWord(ids.length) : t('sidebar.metaSmart', { tracks: tracksWord(ids.length) })}</span>
      </span>
      {playing ? <Bars paused={playing === 1} /> : null}
    </button>
  );
});

/** 34×34: 2×2 mosaic of the first 4 albums with covers, one cover, or the initials placeholder. */
const PlaylistThumb = memo(function PlaylistThumb({ ids, name }: { ids: TrackId[]; name: string }) {
  const version = useLibrary((s) => s.version);
  const covers = useMemo(() => firstAlbums(ids, 4).filter((a) => a.coverKey), [ids, version]);
  if (covers.length >= 4) {
    return (
      <span className="sb-thumb sb-mosaic">
        {covers.slice(0, 4).map((a) => <Cover key={a.id} coverKey={a.coverKey} size={17} album={a.title} artist={a.artist} />)}
      </span>
    );
  }
  if (covers.length) { const a = covers[0]; return <Cover className="sb-thumb" coverKey={a.coverKey} size={34} album={a.title} artist={a.artist} />; }
  const slot = coverSlot(name);
  return <span className="sb-thumb sb-ph display" style={{ background: `var(--cv${slot})`, color: `var(--cv${slot}i)` }}>{initials(name)}</span>;
});
