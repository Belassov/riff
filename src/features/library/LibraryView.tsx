/**
 * Main → Библиотека (DESIGN_BRIEF §3.5): artists column (virtualized, hidden when main < 640px),
 * album grid virtualized by rows (with an album filter, Ctrl+F), album page with the shared
 * track-list behaviour (selection / menus / drag / keyboard from features/playlist/trackList.ts).
 * Navigation state: useUi().library = { artist, albumId } (persisted as settings.libraryNav in main.tsx).
 * Grid scroll is remembered per artist in settings.scroll['lib:<artist>'] (back from an album lands where you were).
 * Empty library (first run / scanning) → LibraryEmpty.
 *
 * Album grid keyboard (the grid is ONE tab stop; cards are not): ←/→/↑/↓, Home/End, PageUp/PageDown move a
 * cursor card, Enter opens it, letters / digits jump to the next album (or artist, in «Все альбомы») starting
 * with what was typed, Backspace (library.back) returns from the album page and the cursor is back on that
 * album. ↑/↓ pressed with nothing focused, or ↓ in the filter field, enter the grid. While the grid has focus
 * its keys win over the single-letter / arrow hotkeys (M, S, R, seek); Esc leaves the grid.
 */
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Album, AlbumId } from '@/api/types';
import { enqueue, playTracks, startIndex, togglePlay } from '@/actions';
import { Cover } from '@/components/Cover';
import { Icon } from '@/components/Icon';
import { beginTrackDrag, useMiddleAutoscroll } from '@/lib/dnd';
import { tracksWord } from '@/lib/format';
import { t, useT } from '@/i18n';
import { matchesTokens, normalize, queryTokens } from '@/lib/search';
import { useRowHeight } from '@/lib/theme';
import { flipFrom } from '@/lib/motion';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { useUi, type MenuItem } from '@/store/ui';
import { listMeta, metaLine } from '@/features/playlist/data';
import { AlbumRow } from '@/features/playlist/rows';
import { flashRow, markRevealHandled, revealPending, useTrackList } from '@/features/playlist/trackList';
import { LibraryEmpty, useLibraryIsEmpty } from './LibraryEmpty';
import { ALBUM_SORTS, CARD_TARGET, setAlbumSort, sortAlbums, sortLabel } from './albumSort';
import { enqueueArtist, playArtist, playShuffled } from './libActions';
import { FoldersView, GenresView, ModeSwitch } from './BrowseModes';
import '@/features/playlist/playlist.css';
import './library.css';

const setLib = (library: { artist: string | null; albumId: AlbumId | null }) => useUi.setState({ library });
/** useUi().filter key of the album-grid filter (shared across artists, kept for the session). */
export const LIB_FILTER = 'lib:albums';

/** Element content width via ResizeObserver. `quant` rounds to reduce re-renders. */
function useWidth(ref: React.RefObject<HTMLElement | null>, quant = 1): number {
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    const apply = (x: number) => setW(Math.floor(x / quant) * quant);
    const cs = getComputedStyle(el);
    apply(el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
    const ro = new ResizeObserver(([e]) => apply(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, quant]);
  return w;
}

export function LibraryView() {
  const rootRef = useRef<HTMLDivElement>(null);
  const w = useWidth(rootRef, 8);
  const { mode = 'albums', artist, albumId, genre = null, folder = null } = useUi((s) => s.library);
  const album = useLibrary((s) => (albumId != null ? s.albums.get(albumId) : undefined));
  const empty = useLibraryIsEmpty();
  return (
    <div className="lib" ref={rootRef}>
      {empty ? <LibraryEmpty /> : mode === 'genres' ? (
        <GenresView genre={genre} />
      ) : mode === 'folders' ? (
        <FoldersView folder={folder} />
      ) : (
        <>
          {w >= 640 && <ArtistsColumn active={artist} />}
          {album ? <AlbumPage key={album.id} album={album} artist={artist} /> : <AlbumGrid key={artist ?? '\u0000'} artist={artist} artistMenu={w > 0 && w < 640} />}
        </>
      )}
    </div>
  );
}

// ───────────────────────────── artists ─────────────────────────────

type ArtistSort = 'name' | 'albums' | 'plays';
const ARTIST_H = 32;
const ArtistsColumn = memo(function ArtistsColumn({ active }: { active: string | null }) {
  const t = useT();
  const rawArtists = useLibrary((s) => s.artists);
  const total = useLibrary((s) => s.albumList.length);
  const [filter, setFilter] = useState('');
  const [sortBy, setSortBy] = useState<ArtistSort>('name');
  const statsVersion = useLibrary((s) => (sortBy === 'plays' ? s.statsVersion : 0));
  const ref = useRef<HTMLDivElement>(null);

  const artists = useMemo(() => {
    const toks = queryTokens(filter);
    const filtered = toks.length ? rawArtists.filter((a) => matchesTokens(normalize(a.name), toks)) : rawArtists;
    if (sortBy === 'name') return filtered;
    const { albums, tracks } = useLibrary.getState();
    if (sortBy === 'albums') return [...filtered].sort((a, b) => b.albumIds.length - a.albumIds.length || a.name.localeCompare(b.name));
    const playsOf = (a: typeof rawArtists[number]) => {
      let n = 0;
      for (const aid of a.albumIds) {
        const al = albums.get(aid); if (!al) continue;
        for (const tid of al.trackIds) n += tracks.get(tid)?.playCount ?? 0;
      }
      return n;
    };
    const score = new Map(filtered.map((a) => [a, playsOf(a)]));
    return [...filtered].sort((a, b) => (score.get(b)! - score.get(a)!) || a.name.localeCompare(b.name));
  }, [rawArtists, filter, sortBy, statsVersion]);

  const showAll = !filter.trim();
  const count = artists.length + (showAll ? 1 : 0);
  const v = useVirtualizer({ count, getScrollElement: () => ref.current, estimateSize: () => ARTIST_H, overscan: 10, paddingStart: 6, paddingEnd: 14 });
  useMiddleAutoscroll(ref);
  const activeIdx = active == null ? (showAll ? 0 : -1) : artists.findIndex((a) => a.name === active) + (showAll ? 1 : 0);
  // Keep the active artist visible when it is chosen from elsewhere (album page link, go-to-playing, palette).
  useEffect(() => {
    if (activeIdx >= 0) v.scrollToIndex(activeIdx, { align: 'auto' });
  }, [activeIdx, v]);
  const pickAt = (idx: number) => {
    if (!count) return;
    const clamped = Math.max(0, Math.min(count - 1, idx));
    const name = showAll && clamped === 0 ? null : artists[clamped - (showAll ? 1 : 0)].name;
    setLib({ artist: name, albumId: null });
    v.scrollToIndex(clamped, { align: 'auto' });
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || (e.target as Element).closest('input')) return;
    const page = Math.max(1, Math.floor((ref.current?.clientHeight ?? 400) / ARTIST_H));
    const cur = Math.max(0, activeIdx);
    let next = -1;
    if (e.key === 'ArrowDown') next = cur + 1;
    else if (e.key === 'ArrowUp') next = cur - 1;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = count - 1;
    else if (e.key === 'PageDown') next = cur + page;
    else if (e.key === 'PageUp') next = cur - page;
    else return;
    e.preventDefault(); e.stopPropagation();
    pickAt(next);
  };
  const nextSort = (): ArtistSort => (sortBy === 'name' ? 'albums' : sortBy === 'albums' ? 'plays' : 'name');
  const sortTitle = sortBy === 'name' ? t('library.artistsSort.name') : sortBy === 'albums' ? t('library.artistsSort.albums') : t('library.artistsSort.plays');
  return (
    <div className="lib-artists-wrap">
      <div className="lib-ar-top">
        <div className="lib-ar-head">
          <div className="label">{t('library.artists')}</div>
          <button type="button" className="lib-ar-sort mono" title={t('library.artistsSort.tip', { by: sortTitle })} onClick={() => setSortBy(nextSort())}>
            {sortTitle}
          </button>
        </div>
        {rawArtists.length > 10 && (
          <label className="field lib-ar-filter">
            <Icon name="filter" size={12} />
            <input value={filter} placeholder={t('library.artistsFilter')} spellCheck={false}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && filter) { e.preventDefault(); e.stopPropagation(); setFilter(''); }
                else if (e.key === 'Enter' && artists[0]) { e.preventDefault(); setLib({ artist: artists[0].name, albumId: null }); }
              }} />
            {filter && <button type="button" className="pl-filter-x" title={t('library.clear')} onClick={() => setFilter('')}><Icon name="close" size={11} /></button>}
          </label>
        )}
      </div>
      <div className="lib-artists" ref={ref} tabIndex={0} role="listbox" aria-label={t('library.artists')}
        aria-activedescendant={activeIdx >= 0 ? `lib-ar-${activeIdx}` : undefined} onKeyDown={onKeyDown}
        onClick={(e) => {
          const b = (e.target as Element).closest('[data-artist]') as HTMLElement | null; if (!b) return;
          const name = b.dataset.artist === '\u0000' ? null : b.dataset.artist!;
          setLib({ artist: name, albumId: null });
        }}
        onContextMenu={(e) => {
          const b = (e.target as Element).closest('[data-artist]') as HTMLElement | null;
          if (!b || b.dataset.artist === '\u0000') return;
          e.preventDefault(); useUi.setState({ menu: { kind: 'artist', artist: b.dataset.artist!, x: e.clientX, y: e.clientY } });
        }}>
        <div style={{ height: v.getTotalSize(), position: 'relative' }}>
          {v.getVirtualItems().map((it) => {
            const a = showAll && it.index === 0 ? null : artists[it.index - (showAll ? 1 : 0)];
            const name = a?.name ?? null;
            const on = name === active;
            return (
              <button key={it.key} id={`lib-ar-${it.index}`} role="option" aria-selected={on} tabIndex={-1}
                className={on ? 'lib-artist on' : 'lib-artist'} data-artist={name ?? '\u0000'}
                style={{ transform: `translateY(${it.start}px)` }} title={name == null ? t('library.allArtists') : artistLabel(name)}>
                <span className={name === '' ? 'ellipsis lib-artist-none' : 'ellipsis'}>{name == null ? t('library.allArtists') : artistLabel(name)}</span>
                <span className="lib-artist-n">{a ? a.albumIds.length : total}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
});

/** Files without an artist tag share one nameless artist: it still needs a label to click. */
const artistLabel = (name: string) => name || t('library.noArtist');

// ───────────────────────────── album grid ─────────────────────────────

const COL_GAP = 18, ROW_GAP = 22, TEXT_H = 8 + 36;

/** Album opened from the grid last — the cursor returns to it when the grid is shown again. */
let lastOpened: AlbumId | null = null;
const TYPE_JUMP_MS = 800;

const albumHay = new WeakMap<Album, string>();
const hayOf = (a: Album) => { let h = albumHay.get(a); if (h === undefined) { h = [normalize(a.artist), normalize(a.title), a.year ?? ''].join('\u0001'); albumHay.set(a, h); } return h; };

/** Artist picker for narrow windows (the artists column is hidden below 640 px): a scrolling menu, type a letter to jump. */
function openArtistMenu(anchor: Element, active: string | null) {
  const { artists, albumList } = useLibrary.getState();
  const r = anchor.getBoundingClientRect();
  const items: MenuItem[] = [
    { label: t('library.allArtists'), hint: String(albumList.length), mark: active == null ? '✓' : undefined, run: () => setLib({ artist: null, albumId: null }) },
    { t: 'sep' },
    ...artists.map((a): MenuItem => ({ label: a.name, hint: String(a.albumIds.length), mark: a.name === active ? '✓' : undefined, scroll: true, run: () => setLib({ artist: a.name, albumId: null }) })),
  ];
  useUi.setState({ menu: { kind: 'custom', x: Math.round(r.left), y: Math.round(r.bottom + 4), title: t('library.artists'), items } });
}

/** «Сортировка: …» next to the album filter (also palette «Сортировка альбомов: …»). */
function openSortMenu(anchor: Element, forArtist: boolean) {
  const raw = useSettings.getState().albumSort;
  const cur = forArtist && raw === 'artist' ? 'year' : raw;
  const r = anchor.getBoundingClientRect();
  const list = forArtist ? ALBUM_SORTS.filter(([k]) => k !== 'artist') : ALBUM_SORTS;
  const items: MenuItem[] = list.map(([k, l]) => ({ label: t(l), mark: k === cur ? '✓' : undefined, run: () => setAlbumSort(k) }));
  useUi.setState({ menu: { kind: 'custom', x: Math.round(r.left), y: Math.round(r.bottom + 4), title: t('library.sort.label'), items } });
}

function openFromStartMenu(e: React.MouseEvent, onPlay: () => void) {
  e.preventDefault();
  useUi.setState({ menu: { kind: 'custom', x: e.clientX, y: e.clientY, items: [{ label: t('playlist.header.fromStart'), run: onPlay }] } });
}

/** Artist page «⋯» (play next, artist radio, add to playlist — overlays/ContextMenu.tsx `artistEntries`). */
function openArtistMore(anchor: Element, artist: string) {
  const r = anchor.getBoundingClientRect();
  useUi.setState({ menu: { kind: 'artist', artist, x: Math.round(r.left), y: Math.round(r.bottom + 4) } });
}

function AlbumGrid({ artist, artistMenu }: { artist: string | null; artistMenu: boolean }) {
  const t = useT();
  const albumList = useLibrary((s) => s.albumList);
  const artists = useLibrary((s) => s.artists);
  const scrollKey = `lib:${artist ?? ''}`;
  const filterKey = artist == null ? LIB_FILTER : `lib:artist:${artist}`;
  const [text, setText] = useState(() => useUi.getState().filter[filterKey] ?? '');
  useEffect(() => { useUi.setState((s) => ({ filter: { ...s.filter, [filterKey]: text } })); }, [filterKey, text]);
  const artistMine = usePlayer((s) => (artist != null && s.trackId != null && s.context?.sourceId === `artist:${artist}` ? (s.status === 'playing' ? 2 : 1) : 0));
  const sort = useSettings((s) => s.albumSort);
  const sortDir = useSettings((s) => s.albumSortDir);
  const cardSize = useSettings((s) => s.albumCardSize);
  // «Часто слушаю» follows the play counts; every other order only the library itself.
  const statsVersion = useLibrary((s) => (sort === 'plays' ? s.statsVersion : 0));
  const scoped = useMemo(() => {
    let list = albumList;
    if (artist != null) {
      const ids = artists.find((a) => a.name === artist)?.albumIds ?? [];
      const m = useLibrary.getState().albums;
      list = ids.map((id) => m.get(id)!).filter(Boolean);
    }
    const tracks = useLibrary.getState().tracks;
    return sortAlbums(list, artist != null && sort === 'artist' ? 'year' : sort, (id) => tracks.get(id), sortDir === -1);
  }, [albumList, artists, artist, sort, sortDir, statsVersion]);
  const compactArtist = artist != null && scoped.length <= 1;
  const query = compactArtist ? '' : text;
  const albums = useMemo(() => {
    const toks = queryTokens(query);
    return toks.length ? scoped.filter((a) => matchesTokens(hayOf(a), toks)) : scoped;
  }, [scoped, query]);
  const trackCount = useMemo(() => albums.reduce((n, a) => n + a.trackIds.length, 0), [albums]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const cw = useWidth(scrollRef);
  const [headH, setHeadH] = useState(0);
  useLayoutEffect(() => {
    const el = headRef.current; if (!el) return;
    const ro = new ResizeObserver(() => setHeadH(el.offsetTop + el.offsetHeight));
    ro.observe(el); setHeadH(el.offsetTop + el.offsetHeight);
    return () => ro.disconnect();
  }, []);

  // ---- keyboard cursor (index into `albums`; shown only while the grid has focus) ----
  const [curRaw, setCur] = useState(() => (lastOpened != null ? albums.findIndex((a) => a.id === lastOpened) : -1));
  const cur = curRaw < albums.length ? curRaw : -1;
  const typed = useRef({ buf: '', at: 0 });

  // The regular grid fits as many cards as come closest to the chosen size. A single large album in a
  // narrow grid uses the spare column for its caption.
  const target = CARD_TARGET[cardSize] ?? CARD_TARGET.m;
  const singleRow = compactArtist && cardSize === 'l' && cw > 0 && cw <= 560;
  const cols = singleRow ? 1 : Math.max(1, Math.round((cw + COL_GAP) / (target + COL_GAP)));
  const cellW = cw ? (cw - COL_GAP * (cols - 1)) / cols : target;
  const cardW = singleRow ? Math.min(target, (cellW - COL_GAP) / 2) : cellW;
  const textH = cardSize === 'l' ? TEXT_H : TEXT_H + 18;
  const rowH = Math.round(cardW) + (singleRow ? 0 : textH);
  const rows = Math.ceil(albums.length / cols);

  const v = useVirtualizer({
    count: rows, getScrollElement: () => scrollRef.current, estimateSize: () => rowH, gap: ROW_GAP, overscan: 3, scrollMargin: headH,
    initialOffset: () => useSettings.getState().scroll[scrollKey] ?? 0,
  });
  useLayoutEffect(() => { v.measure(); }, [rowH, cols, v]);
  useMiddleAutoscroll(scrollRef);

  // ---- scroll memory per artist (restored once the grid has its real width / row height) ----
  const restored = useRef(false);
  useLayoutEffect(() => {
    const el = scrollRef.current; if (!el || restored.current || !cw) return;
    restored.current = true;
    const saved = useSettings.getState().scroll[scrollKey];
    if (saved) el.scrollTop = saved;
  }, [cw, scrollKey]);
  useEffect(() => {
    const el = scrollRef.current; if (!el) return;
    let t: ReturnType<typeof setTimeout> | undefined; let top = el.scrollTop;
    const save = () => {
      t = undefined; if (useUi.getState().filter[filterKey]) return; // filtered offsets mean nothing later
      const s = useSettings.getState(); const y = Math.round(top);
      if ((s.scroll[scrollKey] ?? 0) !== y) s.set({ scroll: { ...s.scroll, [scrollKey]: y } });
    };
    const onScroll = () => { top = el.scrollTop; clearTimeout(t); t = setTimeout(save, 180); };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => { el.removeEventListener('scroll', onScroll); if (t) { clearTimeout(t); save(); } };
  }, [scrollKey, filterKey]);
  // New filter text → start from the top of the results.
  const firstText = useRef(text);
  useEffect(() => { if (text !== firstText.current) { firstText.current = text; setCur(-1); if (scrollRef.current) scrollRef.current.scrollTop = 0; } }, [text]);
  // New order → from the top too.
  const firstSort = useRef(sort);
  useEffect(() => { if (sort !== firstSort.current) { firstSort.current = sort; setCur(-1); if (scrollRef.current) scrollRef.current.scrollTop = 0; } }, [sort]);

  const open = (a: Album) => {
    const art = scrollRef.current?.querySelector(`[data-aid="${a.id}"] .cover`);
    cardOrigin = art ? { id: a.id, rect: art.getBoundingClientRect(), at: performance.now() } : null;
    lastOpened = a.id;
    setLib({ artist, albumId: a.id });
  };
  const moveCur = (i: number) => { setCur(i); v.scrollToIndex(Math.floor(i / cols), { align: 'auto' }); };
  /** Enter the grid from elsewhere (body ↑/↓, ↓ in the filter): focus it and show the cursor. */
  const enterGrid = () => { scrollRef.current?.focus({ preventScroll: true }); if (albums.length) moveCur(cur >= 0 ? cur : 0); };

  // Back from an album page: keyboard stays in the grid, on the album that was open.
  useEffect(() => {
    if (lastOpened == null) return;
    const a = document.activeElement;
    if (curRaw >= 0 && (!a || a === document.body)) scrollRef.current?.focus({ preventScroll: true });
    lastOpened = null;
  }, []); // mount only
  // ↑ / ↓ with nothing focused → into the grid (←/→ keep seeking until the grid has focus).
  const enterRef = useRef(enterGrid); enterRef.current = enterGrid;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
      const a = document.activeElement, u = useUi.getState();
      if ((a && a !== document.body) || u.overlay || u.menu || u.modal) return;
      e.preventDefault(); enterRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const onGridKey = (e: React.KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || (e.target as Element).closest('input')) return;
    const n = albums.length; if (!n) return;
    const c = Math.max(0, cur), page = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? 600) / (rowH + ROW_GAP))) * cols;
    let next = -1;
    switch (e.key) {
      case 'ArrowRight': next = cur < 0 ? 0 : Math.min(n - 1, cur + 1); break;
      case 'ArrowLeft': next = cur < 0 ? 0 : Math.max(0, cur - 1); break;
      // Down from the row above a shorter last row lands on the last card.
      case 'ArrowDown': next = cur < 0 ? 0 : cur + cols < n ? cur + cols : Math.floor(cur / cols) < Math.floor((n - 1) / cols) ? n - 1 : cur; break;
      case 'ArrowUp': next = cur < 0 ? 0 : cur - cols >= 0 ? cur - cols : cur; break;
      case 'Home': next = 0; break;
      case 'End': next = n - 1; break;
      case 'PageDown': next = Math.min(n - 1, c + page); break;
      case 'PageUp': next = Math.max(0, c - page); break;
      case 'Enter': if (cur >= 0 && !(e.target as Element).closest('.btn')) { e.preventDefault(); open(albums[cur]); } return;
      default: {
        // Type-to-jump: letters / digits (a space only inside a word being typed, so Space still plays / pauses).
        const t = typed.current, now = performance.now(), live = now - t.at < TYPE_JUMP_MS && t.buf !== '';
        if (e.key.length !== 1 || !(/[\p{L}\p{N}]/u.test(e.key) || (e.key === ' ' && live))) return;
        t.buf = live ? t.buf + e.key : e.key; t.at = now;
        const q = normalize(t.buf); if (!q) return;
        // The same letter again («ааа») cycles through the albums starting with it.
        const same = [...q].every((ch) => ch === q[0]), needle = same ? q[0] : q;
        const start = same ? cur + 1 : c;
        for (let s = 0; s < n; s++) {
          const i = (start + s + n) % n, [ar, ti] = hayOf(albums[i]).split('\u0001');
          if (ti.startsWith(needle) || (artist == null && ar.startsWith(needle))) { next = i; break; }
        }
        e.preventDefault(); // even without a match: a letter typed into the grid is not a hotkey
        if (next < 0) return;
      }
    }
    e.preventDefault();
    if (next !== cur) moveCur(next);
  };

  const albumOf = (t: EventTarget | null) => {
    const el = t instanceof Element ? (t.closest('[data-aid]') as HTMLElement | null) : null;
    return el ? useLibrary.getState().albums.get(Number(el.dataset.aid)) : undefined;
  };

  return (
    <div className="lib-main lib-gridwrap" ref={scrollRef} data-dnd-scroll tabIndex={0} onKeyDown={onGridKey}
      onClick={(e) => { const a = albumOf(e.target); if (a) open(a); }}
      onContextMenu={(e) => {
        let a = albumOf(e.target), x = e.clientX, y = e.clientY;
        // Menu key / Shift+F10 (no row under the event): the album under the keyboard cursor.
        if (!a && e.target === e.currentTarget && cur >= 0) {
          a = albums[cur];
          const r = scrollRef.current?.querySelector(`[data-aid="${a.id}"]`)?.getBoundingClientRect();
          if (r) { x = Math.round(r.left + 24); y = Math.round(r.top + 24); }
        }
        if (!a) return;
        e.preventDefault(); useUi.setState({ menu: { kind: 'album', albumId: a.id, x, y } });
      }}
      onPointerDown={(e) => { const a = albumOf(e.target); if (a) beginTrackDrag(e, { trackIds: a.trackIds }, { label: `${a.title} · ${tracksWord(a.trackIds.length)}` }); }}>
      <div ref={headRef} className={artist != null ? 'lib-head has-actions' : 'lib-head'}>
        <div className="lib-head-l">
          {artist != null ? (
            <div className="lib-top-bar">
              <button className="btn btn-sm lib-back" title={t('library.album.back')} onClick={() => setLib({ artist: null, albumId: null })}>
                <Icon name="chevronLeft" size={15} />{t('library.allAlbums')}
              </button>
              <ModeSwitch active="albums" />
            </div>
          ) : (
            <div className="lib-top-bar">
              <ModeSwitch active="albums" />
              {artistMenu && (
                <button className="label lib-artist-pick" aria-haspopup="menu" title={t('library.pickArtist')} onClick={(e) => { e.stopPropagation(); openArtistMenu(e.currentTarget, artist); }}>{t('library.artists')}<Icon name="chevronDown" size={12} /></button>
              )}
            </div>
          )}
          <h1 className="h1 lib-h1">{artist == null ? t('library.allAlbums') : artistLabel(artist)}</h1>
          <div className="lib-meta">
            {query
              ? t('library.metaFiltered', { n: albums.length, total: scoped.length, albums: t('common.count.albums', { n: albums.length }), tracks: tracksWord(trackCount) })
              : t('library.meta', { albums: t('common.count.albums', { n: albums.length }), tracks: tracksWord(trackCount) })}
          </div>
        </div>
        {/* artist page: one row under the title — actions on the left, sort + filter on the right */}
        {artist != null && (
          <div className="alb-actions lib-artist-actions">
            <button className="btn btn-primary pl-play" onClick={artistMine ? () => void togglePlay() : () => void playArtist(artist)}
              data-state={artistMine === 2 ? 'playing' : artistMine === 1 ? 'paused' : undefined}
              title={artistMine === 2 ? t('playlist.header.playingTitle') : artistMine === 1 ? t('playlist.header.pausedTitle') : t('common.action.listen')}
              onContextMenu={artistMine ? (e) => openFromStartMenu(e, () => void playArtist(artist)) : undefined}>
              <Icon name={artistMine === 2 ? 'pause' : 'playSmall'} size={14} />
              {artistMine === 2 ? t('playlist.header.pause') : artistMine === 1 ? t('playlist.header.resume') : t('common.action.listen')}
            </button>
            <button className="btn" onClick={() => void playArtist(artist, true)}><Icon name="shuffle" size={15} />{t('overlays.menu.shuffle')}</button>
            <button className="btn" onClick={() => void enqueueArtist(artist)}>{t('library.album.toQueue')}</button>
            <button className="btn alb-more" onClick={(e) => openArtistMore(e.currentTarget, artist)} title={t('library.artistPage.moreTitle')} aria-label={t('library.album.more')} aria-haspopup="menu"><Icon name="more" size={16} /></button>
          </div>
        )}
        {!compactArtist && <div className="lib-tools">
          {query.trim() && albums.length > 0 && (
            <button className="btn btn-sm btn-primary" title={t('library.playFoundTip')}
              onClick={() => { const ids = albums.flatMap((a) => a.trackIds); void playTracks(ids, 0, `lib:filter:${query}`, query); }}
              onContextMenu={(e) => {
                e.preventDefault();
                const ids = albums.flatMap((a) => a.trackIds);
                useUi.setState({ menu: { kind: 'custom', x: e.clientX, y: e.clientY, items: [
                  { label: t('overlays.menu.shuffle'), run: () => void playShuffled(ids, `lib:filter:${query}`, query) },
                  { label: t('library.album.toQueue'), run: () => void enqueue(ids) },
                ] } });
              }}>
              <Icon name="playSmall" size={12} />{t('library.playFound')}
            </button>
          )}
          <div className="lib-sort-grp">
            <button className="btn btn-sm lib-sort" aria-haspopup="menu" title={t('library.sort.label')} onClick={(e) => openSortMenu(e.currentTarget, artist != null)}>
              <span className="ellipsis">{t('library.sort.button', { by: sortLabel(artist != null && sort === 'artist' ? 'year' : sort) })}</span><Icon name="chevronDown" size={12} />
            </button>
            <button type="button" className="btn btn-sm lib-sort-dir mono" title={t('library.sort.flipDir')}
              aria-label={t('library.sort.flipDir')}
              onClick={() => useSettings.getState().set({ albumSortDir: sortDir === 1 ? -1 : 1 })}>
              {sortDir === 1 ? '↓' : '↑'}
            </button>
          </div>
          <label className="field lib-filter">
            <Icon name="filter" size={14} />
            <input value={text} placeholder={t('library.filterPlaceholder')} spellCheck={false} data-lib-filter
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && text) { e.preventDefault(); e.stopPropagation(); setText(''); }
                else if (e.key === 'Enter' && albums[0]) { e.preventDefault(); open(albums[0]); }
                else if (e.key === 'ArrowDown' && albums.length) { e.preventDefault(); enterGrid(); }
              }} />
            {text && <button className="pl-filter-x" title={t('library.clear')} onClick={() => setText('')}><Icon name="close" size={13} /></button>}
          </label>
        </div>}
      </div>
      {albums.length === 0 ? (
        <div className="tt-empty">
          <div className="tt-empty-t">{t('library.notFound')}</div>
          <div className="tt-empty-s">{t('library.notFoundText', { text })}</div>
          <button className="btn btn-sm tt-empty-b" onClick={() => setText('')}>{t('library.resetFilter')}</button>
        </div>
      ) : (
        <div className="lib-grid" data-size={cardSize} data-single-row={singleRow || undefined}
          style={{ height: v.getTotalSize(), ...(singleRow && { '--single-cover-w': `${cardW}px` }) }}>
          {v.getVirtualItems().map((it) => (
            <div key={it.key} className="lib-grid-row"
              style={{ transform: `translateY(${it.start - headH}px)`, gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, height: rowH }}>
              {albums.slice(it.index * cols, it.index * cols + cols).map((a, j) => <AlbumCard key={a.id} album={a} size={cardW} cur={it.index * cols + j === cur} />)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const AlbumCard = memo(function AlbumCard({ album: a, size, cur }: { album: Album; size: number; cur: boolean }) {
  return (
    <button className={cur ? 'lib-card cur' : 'lib-card'} data-aid={a.id} title={`${a.artist} — ${a.title}`} tabIndex={-1}>
      <span className="lib-card-art"><Cover coverKey={a.coverKey} size={size} artist={a.artist} album={a.title} year={a.year} fluid /></span>
      <span className="lib-card-t ellipsis">{a.title}</span>
      <span className="lib-card-s ellipsis">{a.artist}{a.year ? ` · ${a.year}` : ''}</span>
    </button>
  );
});

// ───────────────────────────── album page ─────────────────────────────

/** Where the clicked grid cover was — the album page cover grows from there (shared-element feel). */
let cardOrigin: { id: AlbumId; rect: DOMRect; at: number } | null = null;

function AlbumPage({ album: a, artist }: { album: Album; artist: string | null }) {
  const t = useT();
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const version = useLibrary((s) => s.version);
  const rowH = useRowHeight();
  const meta = useMemo(() => metaLine(listMeta(a.trackIds)), [a.trackIds, version, t]);
  const base = a.trackIds;
  const order = useMemo(() => base.map((_, i) => i), [base]);
  const sourceId = `album:${a.id}`;
  const mine = usePlayer((s) => (s.trackId != null && s.context?.sourceId === sourceId ? (s.status === 'playing' ? 2 : 1) : 0));
  const playAlbum = () => void playTracks(a.trackIds, startIndex(a.trackIds.length), sourceId, a.title);
  // Multi-disc albums: a «Диск N» divider where the disc number changes (track numbers restart there).
  const discs = useMemo(() => {
    const tr = useLibrary.getState().tracks;
    const d = base.map((id) => tr.get(id)?.discNo || 1);
    return new Set(d).size > 1 ? d : null;
  }, [base, version]);
  const { sel, controller, handlers } = useTrackList({
    base, order, sourceId, sourceName: a.title,
    containerRef: listRef,
    scrollToIndex: (i) => listRef.current?.querySelector(`[data-i="${i}"]`)?.scrollIntoView({ block: 'nearest' }),
    pageSize: () => Math.floor((scrollRef.current?.clientHeight ?? 400) / rowH),
  });
  useMiddleAutoscroll(scrollRef);

  const coverRef = useRef<HTMLDivElement>(null);
  const coverSize = useWidth(coverRef);
  useLayoutEffect(() => {
    const o = cardOrigin; cardOrigin = null;
    if (o && o.id === a.id && performance.now() - o.at < 600) flipFrom(coverRef.current, o.rect);
  }, [a.id]);

  // Reveal (go-to-playing from an album / search context): select, centre and flash the row.
  const reveal = useUi((s) => s.reveal);
  useEffect(() => {
    if (!revealPending(reveal)) return;
    const i = base.indexOf(reveal.trackId); if (i < 0) return;
    markRevealHandled(reveal);
    controller.selectIndex(i);
    listRef.current?.querySelector(`[data-i="${i}"]`)?.scrollIntoView({ block: 'center' });
    flashRow(listRef.current, i);
    listRef.current?.focus({ preventScroll: true });
  }, [reveal, base, controller]);

  const menuUnder = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    useUi.setState({ menu: { kind: 'album', albumId: a.id, x: Math.round(r.left), y: Math.round(r.bottom + 4) } });
  };

  return (
    <div className="lib-main" ref={scrollRef} data-dnd-scroll>
      <button className="btn btn-sm lib-back" onClick={() => setLib({ artist, albumId: null })} title={t('library.album.back')}>
        <Icon name="chevronLeft" size={15} /><span className="ellipsis">{artist == null ? t('library.allAlbums') : artistLabel(artist)}</span>
      </button>
      <div className="alb-head">
        <div className="alb-cover" ref={coverRef}
          onPointerDown={(e) => beginTrackDrag(e, { trackIds: a.trackIds }, { label: `${a.title} · ${tracksWord(a.trackIds.length)}` })}>
          <Cover coverKey={a.coverKey} size={coverSize || 168} artist={a.artist} album={a.title} year={a.year} fluid />
        </div>
        <div className="alb-info">
          <div className="label">{a.year ? t('library.album.labelYear', { year: String(a.year) }) : t('library.album.label')}</div>
          <h1 className="h1 alb-title" data-long={a.title.length >= 42 || undefined} title={a.title}>{a.title}</h1>
          <div className="lib-meta alb-meta">
            <button className="alb-artist" onClick={() => setLib({ artist: a.artist, albumId: null })}>{artistLabel(a.artist)}</button> · {meta}
          </div>
          <div className="alb-actions">
            <button className="btn btn-primary pl-play" onClick={mine ? () => void togglePlay() : playAlbum}
              data-state={mine === 2 ? 'playing' : mine === 1 ? 'paused' : undefined}
              title={mine === 2 ? t('playlist.header.playingTitle') : mine === 1 ? t('playlist.header.pausedTitle') : t('common.action.listen')}
              onContextMenu={mine ? (e) => openFromStartMenu(e, playAlbum) : undefined}>
              <Icon name={mine === 2 ? 'pause' : 'playSmall'} size={14} />
              {mine === 2 ? t('playlist.header.pause') : mine === 1 ? t('playlist.header.resume') : t('common.action.listen')}
            </button>
            <button className="btn" onClick={() => void playShuffled(a.trackIds, sourceId, a.title)}><Icon name="shuffle" size={15} />{t('overlays.menu.shuffle')}</button>
            <button className="btn" onClick={() => void enqueue(a.trackIds)}>{t('library.album.toQueue')}</button>
            <button className="btn alb-more" onClick={menuUnder} title={t('library.album.moreTitle')} aria-label={t('library.album.more')} aria-haspopup="menu"><Icon name="more" size={16} /></button>
          </div>
        </div>
      </div>
      <div className="alb-list" ref={listRef} tabIndex={0} role="grid" aria-label={t('library.album.gridLabel', { title: a.title })} aria-rowcount={base.length} aria-multiselectable
        onPointerDown={handlers.onPointerDown} onMouseDown={handlers.onMouseDown} onClick={handlers.onClick}
        onDoubleClick={handlers.onDoubleClick} onContextMenu={handlers.onContextMenu} onKeyDown={handlers.onKeyDown}>
        {base.map((id, i) => (
          <Fragment key={i}>
            {discs && (i === 0 || discs[i] !== discs[i - 1]) && <div className="label alb-disc" role="presentation">{t('library.album.disc', { n: String(discs[i]) })}</div>}
            <AlbumRow i={i} k={i} id={id} sel={sel} />
          </Fragment>
        ))}
      </div>
    </div>
  );
}
