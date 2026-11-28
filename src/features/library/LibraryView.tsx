/**
 * Main → Библиотека (DESIGN_BRIEF §3.5): artists column (virtualized, hidden when main < 640px),
 * album grid virtualized by rows, album page with the shared track-list behaviour
 * (selection / menus / drag / keyboard from features/playlist/trackList.ts).
 * Navigation state: useUi().library = { artist, albumId }.
 */
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Album, AlbumId } from '@/api/types';
import { enqueue, playTracks } from '@/actions';
import { Cover } from '@/components/Cover';
import { Icon } from '@/components/Icon';
import { beginTrackDrag, useMiddleAutoscroll } from '@/lib/dnd';
import { plural, tracksWord } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { useUi } from '@/store/ui';
import { listMeta, metaLine } from '@/features/playlist/data';
import { AlbumRow } from '@/features/playlist/rows';
import { useTrackList } from '@/features/playlist/trackList';
import '@/features/playlist/playlist.css';
import './library.css';

const setLib = (library: { artist: string | null; albumId: AlbumId | null }) => useUi.setState({ library });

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
  const { artist, albumId } = useUi((s) => s.library);
  const album = useLibrary((s) => (albumId != null ? s.albums.get(albumId) : undefined));
  return (
    <div className="lib" ref={rootRef}>
      {w >= 640 && <ArtistsColumn active={artist} />}
      {album ? <AlbumPage key={album.id} album={album} artist={artist} /> : <AlbumGrid key={artist ?? ''} artist={artist} />}
    </div>
  );
}

// ───────────────────────────── artists ─────────────────────────────

const ARTIST_H = 32;
const ArtistsColumn = memo(function ArtistsColumn({ active }: { active: string | null }) {
  const artists = useLibrary((s) => s.artists);
  const total = useLibrary((s) => s.albumList.length);
  const ref = useRef<HTMLDivElement>(null);
  const v = useVirtualizer({ count: artists.length + 1, getScrollElement: () => ref.current, estimateSize: () => ARTIST_H, overscan: 10, paddingStart: 14 + 22, paddingEnd: 14 });
  useMiddleAutoscroll(ref);
  return (
    <div className="lib-artists" ref={ref}
      onClick={(e) => {
        const b = (e.target as Element).closest('[data-artist]') as HTMLElement | null; if (!b) return;
        const name = b.dataset.artist === '\u0000' ? null : b.dataset.artist!;
        setLib({ artist: name, albumId: null });
      }}>
      <div className="label lib-artists-l">Исполнители</div>
      <div style={{ height: v.getTotalSize(), position: 'relative' }}>
        {v.getVirtualItems().map((it) => {
          const a = it.index === 0 ? null : artists[it.index - 1];
          const name = a?.name ?? null;
          return (
            <button key={it.key} className={name === active ? 'lib-artist on' : 'lib-artist'} data-artist={name ?? '\u0000'}
              style={{ transform: `translateY(${it.start}px)` }} title={name ?? 'Все исполнители'}>
              <span className="ellipsis">{name ?? 'Все исполнители'}</span>
              <span className="lib-artist-n">{a ? a.albumIds.length : total}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
});

// ───────────────────────────── album grid ─────────────────────────────

const MIN_CARD = 164, COL_GAP = 18, ROW_GAP = 22, TEXT_H = 8 + 36;

function AlbumGrid({ artist }: { artist: string | null }) {
  const albumList = useLibrary((s) => s.albumList);
  const artists = useLibrary((s) => s.artists);
  const albums = useMemo(() => {
    if (!artist) return albumList;
    const ids = artists.find((a) => a.name === artist)?.albumIds ?? [];
    const m = useLibrary.getState().albums;
    return ids.map((id) => m.get(id)!).filter(Boolean);
  }, [albumList, artists, artist]);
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

  const cols = Math.max(1, Math.floor((cw + COL_GAP) / (MIN_CARD + COL_GAP)));
  const cardW = cw ? (cw - COL_GAP * (cols - 1)) / cols : MIN_CARD;
  const rowH = Math.round(cardW + TEXT_H);
  const rows = Math.ceil(albums.length / cols);
  const coverSize = Math.ceil(cardW / 40) * 40;

  const v = useVirtualizer({
    count: rows, getScrollElement: () => scrollRef.current, estimateSize: () => rowH, gap: ROW_GAP, overscan: 3, scrollMargin: headH,
  });
  useLayoutEffect(() => { v.measure(); }, [rowH, cols, v]);
  useMiddleAutoscroll(scrollRef);

  const albumOf = (t: EventTarget | null) => {
    const el = t instanceof Element ? (t.closest('[data-aid]') as HTMLElement | null) : null;
    return el ? useLibrary.getState().albums.get(Number(el.dataset.aid)) : undefined;
  };

  return (
    <div className="lib-main" ref={scrollRef} data-dnd-scroll
      onClick={(e) => { const a = albumOf(e.target); if (a) setLib({ artist, albumId: a.id }); }}
      onContextMenu={(e) => { const a = albumOf(e.target); if (!a) return; e.preventDefault(); useUi.setState({ menu: { kind: 'album', albumId: a.id, x: e.clientX, y: e.clientY } }); }}
      onPointerDown={(e) => { const a = albumOf(e.target); if (a) beginTrackDrag(e, { trackIds: a.trackIds }, { label: `${a.title} · ${tracksWord(a.trackIds.length)}` }); }}>
      <div ref={headRef} className="lib-head">
        <div className="label">Библиотека</div>
        <h1 className="h1 lib-h1">{artist ?? 'Все альбомы'}</h1>
        <div className="lib-meta">{albums.length} {plural(albums.length, ['альбом', 'альбома', 'альбомов'])} · {tracksWord(trackCount)}</div>
      </div>
      {albums.length === 0 ? (
        <div className="tt-empty"><div className="tt-empty-t">Библиотека пуста</div><div className="tt-empty-s">Добавьте папку с музыкой в настройках.</div></div>
      ) : (
        <div className="lib-grid" style={{ height: v.getTotalSize() }}>
          {v.getVirtualItems().map((it) => (
            <div key={it.key} className="lib-grid-row"
              style={{ transform: `translateY(${it.start - headH}px)`, gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, height: rowH }}>
              {albums.slice(it.index * cols, it.index * cols + cols).map((a) => <AlbumCard key={a.id} album={a} size={coverSize} />)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const AlbumCard = memo(function AlbumCard({ album: a, size }: { album: Album; size: number }) {
  return (
    <button className="lib-card" data-aid={a.id} title={`${a.artist} — ${a.title}`}>
      <Cover coverKey={a.coverKey} size={size} artist={a.artist} album={a.title} year={a.year} fluid />
      <span className="lib-card-t ellipsis">{a.title}</span>
      <span className="lib-card-s ellipsis">{a.artist}{a.year ? ` · ${a.year}` : ''}</span>
    </button>
  );
});

// ───────────────────────────── album page ─────────────────────────────

function AlbumPage({ album: a, artist }: { album: Album; artist: string | null }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const version = useLibrary((s) => s.version);
  const meta = useMemo(() => metaLine(listMeta(a.trackIds)), [a.trackIds, version]);
  const base = a.trackIds;
  const order = useMemo(() => base.map((_, i) => i), [base]);
  const sourceId = `album:${a.id}`;
  const { sel, handlers } = useTrackList({
    base, order, sourceId, sourceName: a.title,
    containerRef: listRef,
    scrollToIndex: (i) => listRef.current?.querySelector(`[data-i="${i}"]`)?.scrollIntoView({ block: 'nearest' }),
    pageSize: () => Math.floor((scrollRef.current?.clientHeight ?? 400) / 38),
  });
  useMiddleAutoscroll(scrollRef);

  const menuUnder = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    useUi.setState({ menu: { kind: 'album', albumId: a.id, x: Math.round(r.left), y: Math.round(r.bottom + 4) } });
  };

  return (
    <div className="lib-main" ref={scrollRef} data-dnd-scroll>
      <button className="btn btn-sm lib-back" onClick={() => setLib({ artist, albumId: null })} title="Назад (Backspace)">
        <Icon name="chevronLeft" size={15} />Все альбомы
      </button>
      <div className="alb-head">
        <div className="alb-cover"
          onPointerDown={(e) => beginTrackDrag(e, { trackIds: a.trackIds }, { label: `${a.title} · ${tracksWord(a.trackIds.length)}` })}>
          <Cover coverKey={a.coverKey} size={168} artist={a.artist} album={a.title} year={a.year} />
        </div>
        <div className="alb-info">
          <div className="label">Альбом{a.year ? ` · ${a.year}` : ''}</div>
          <h1 className="h1">{a.title}</h1>
          <div className="lib-meta">
            <button className="alb-artist" onClick={() => setLib({ artist: a.artist, albumId: null })}>{a.artist}</button> · {meta}
          </div>
          <div className="alb-actions">
            <button className="btn btn-primary" onClick={() => void playTracks(a.trackIds, 0, sourceId, a.title)}><Icon name="playSmall" size={14} />Слушать</button>
            <button className="btn" onClick={() => void enqueue(a.trackIds)}>В очередь</button>
            <button className="btn" onClick={menuUnder}>В плейлист…</button>
          </div>
        </div>
      </div>
      <div className="alb-list" ref={listRef} tabIndex={0}
        onPointerDown={handlers.onPointerDown} onMouseDown={handlers.onMouseDown} onClick={handlers.onClick}
        onDoubleClick={handlers.onDoubleClick} onContextMenu={handlers.onContextMenu}>
        {base.map((id, i) => <AlbumRow key={i} i={i} k={i} id={id} sel={sel} />)}
      </div>
    </div>
  );
}
