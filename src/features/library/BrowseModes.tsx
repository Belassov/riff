/**
 * Library browse modes beyond the default album grid: Genres and Folders (zero DB migration — built
 * on the fly from the in-memory `LibrarySnapshot` tracks + roots).
 */
import { Fragment, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Track, TrackId } from '@/api/types';
import { enqueue, playTracks, togglePlay } from '@/actions';
import { Cover } from '@/components/Cover';
import { Icon } from '@/components/Icon';
import { useT } from '@/i18n';
import { tracksWord } from '@/lib/format';
import { matchesTokens, normalize, queryTokens } from '@/lib/search';
import { useRowHeight } from '@/lib/theme';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useUi, type LibraryMode, type MenuItem } from '@/store/ui';
import { listMeta, metaLine } from '@/features/playlist/data';
import { AlbumRow } from '@/features/playlist/rows';
import { useTrackList } from '@/features/playlist/trackList';
import { playShuffled } from './libActions';

export function setLibraryMode(mode: LibraryMode) {
  useUi.setState((s) => ({
    library: mode === 'albums'
      ? { mode: 'albums', artist: s.library.artist, albumId: s.library.albumId }
      : mode === 'genres'
        ? { mode: 'genres', artist: null, albumId: null, genre: s.library.genre ?? null }
        : { mode: 'folders', artist: null, albumId: null, folder: s.library.folder ?? null },
  }));
}

export function ModeSwitch({ active }: { active: LibraryMode }) {
  const t = useT();
  const items: Array<[LibraryMode, string]> = [
    ['albums', t('library.modes.albums')],
    ['genres', t('library.modes.genres')],
    ['folders', t('library.modes.folders')],
  ];
  return (
    <div className="lib-modes" role="tablist" aria-label={t('library.title')}>
      {items.map(([m, label]) => (
        <button key={m} type="button" role="tab" aria-selected={active === m}
          className={active === m ? 'lib-mode on' : 'lib-mode'}
          onClick={() => setLibraryMode(m)}>
          {label}
        </button>
      ))}
    </div>
  );
}

// ───────────────────────────── shared track list ─────────────────────────────

function SimpleTrackList({ ids, sourceId, sourceName, scrollRef }: {
  ids: TrackId[]; sourceId: string; sourceName: string; scrollRef: React.RefObject<HTMLDivElement | null>;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const rowH = useRowHeight();
  const order = useMemo(() => ids.map((_, i) => i), [ids]);
  const v = useVirtualizer({
    count: ids.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowH,
    overscan: 12,
  });
  const list = useTrackList({
    base: ids, order, sourceId, sourceName, containerRef: listRef,
    scrollToIndex: (i) => v.scrollToIndex(i, { align: 'auto' }),
    pageSize: () => Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? 600) / rowH)),
  });
  if (!ids.length) return null;
  return (
    <div className="alb-list lib-flat-list" ref={listRef} tabIndex={0} role="grid" aria-multiselectable="true"
      onClick={list.handlers.onClick} onDoubleClick={list.handlers.onDoubleClick} onContextMenu={list.handlers.onContextMenu}
      onPointerDown={list.handlers.onPointerDown} onMouseDown={list.handlers.onMouseDown} onKeyDown={list.handlers.onKeyDown}>
      <div style={{ height: v.getTotalSize(), position: 'relative' }}>
        {v.getVirtualItems().map((it) => (
          <div key={it.key} style={{ position: 'absolute', top: 0, left: 0, right: 0, transform: `translateY(${it.start}px)` }}>
            <AlbumRow i={it.index} k={it.index} id={ids[it.index]} sel={list.sel} showArtist />
          </div>
        ))}
      </div>
    </div>
  );
}

// ───────────────────────────── genres ─────────────────────────────

interface GenreBucket { name: string; trackIds: TrackId[]; albumCount: number; coverKey: string | null; artist: string; album: string }

function buildGenres(tracks: Map<TrackId, Track>, allIds: TrackId[]): GenreBucket[] {
  const map = new Map<string, { trackIds: TrackId[]; albums: Set<number>; coverKey: string | null; artist: string; album: string }>();
  for (const id of allIds) {
    const tk = tracks.get(id); if (!tk) continue;
    const g = tk.genre.trim();
    if (!g) continue;
    let b = map.get(g);
    if (!b) {
      b = { trackIds: [], albums: new Set(), coverKey: tk.coverKey, artist: tk.artist, album: tk.album };
      map.set(g, b);
    }
    b.trackIds.push(id);
    if (tk.albumId > 0) b.albums.add(tk.albumId);
    if (!b.coverKey && tk.coverKey) { b.coverKey = tk.coverKey; b.artist = tk.artist; b.album = tk.album; }
  }
  return [...map].map(([name, b]) => ({
    name, trackIds: b.trackIds, albumCount: b.albums.size, coverKey: b.coverKey, artist: b.artist, album: b.album,
  }));
}

export function GenresView({ genre }: { genre: string | null }) {
  const t = useT();
  const version = useLibrary((s) => s.version);
  const [text, setText] = useState('');
  const [sortBy, setSortBy] = useState<'count' | 'name'>('count');
  const scrollRef = useRef<HTMLDivElement>(null);

  const buckets = useMemo(() => {
    const { tracks, allIds } = useLibrary.getState();
    const list = buildGenres(tracks, allIds);
    list.sort(sortBy === 'count'
      ? (a, b) => b.trackIds.length - a.trackIds.length || a.name.localeCompare(b.name)
      : (a, b) => a.name.localeCompare(b.name));
    return list;
  }, [version, sortBy]);

  const active = useMemo(() => (genre ? buckets.find((b) => b.name === genre) ?? null : null), [buckets, genre]);
  const mine = usePlayer((s) => (active && s.trackId != null && s.context?.sourceId === `genre:${active.name}` ? (s.status === 'playing' ? 2 : 1) : 0));

  if (active) {
    const toks = queryTokens(text);
    const tracks = useLibrary.getState().tracks;
    const shownIds = toks.length
      ? active.trackIds.filter((id) => {
          const tk = tracks.get(id);
          return !!tk && matchesTokens(normalize(`${tk.artist} ${tk.title} ${tk.album}`), toks);
        })
      : active.trackIds;
    const meta = metaLine(listMeta(shownIds));
    return (
      <div className="lib-main" ref={scrollRef}>
        <div className="lib-head has-actions">
          <div className="lib-head-l">
            <div className="lib-top-bar">
              <button className="btn btn-sm lib-back" title={t('library.album.back')}
                onClick={() => useUi.setState({ library: { mode: 'genres', artist: null, albumId: null, genre: null } })}>
                <Icon name="chevronLeft" size={15} />{t('library.modes.genres')}
              </button>
              <ModeSwitch active="genres" />
            </div>
            <h1 className="h1 lib-h1">{active.name}</h1>
            <div className="lib-meta">{t('common.count.albums', { n: active.albumCount })} · {meta}</div>
          </div>
          <div className="alb-actions lib-artist-actions">
            <button className="btn btn-primary pl-play" onClick={mine ? () => void togglePlay() : () => void playTracks(shownIds, 0, `genre:${active.name}`, active.name)}>
              <Icon name={mine === 2 ? 'pause' : 'playSmall'} size={14} />
              {mine === 2 ? t('playlist.header.pause') : mine === 1 ? t('playlist.header.resume') : t('common.action.listen')}
            </button>
            <button className="btn" onClick={() => void playShuffled(shownIds, `genre:${active.name}`, active.name)}><Icon name="shuffle" size={15} />{t('overlays.menu.shuffle')}</button>
            <button className="btn" onClick={() => void enqueue(shownIds)}>{t('library.album.toQueue')}</button>
          </div>
          <div className="lib-tools">
            <label className="field lib-filter">
              <Icon name="filter" size={14} />
              <input value={text} placeholder={t('playlist.header.filterPlaceholder')} spellCheck={false} data-lib-filter
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Escape' && text) { e.preventDefault(); e.stopPropagation(); setText(''); } }} />
              {text && <button className="pl-filter-x" title={t('library.clear')} onClick={() => setText('')}><Icon name="close" size={13} /></button>}
            </label>
          </div>
        </div>
        <SimpleTrackList ids={shownIds} sourceId={`genre:${active.name}`} sourceName={active.name} scrollRef={scrollRef} />
      </div>
    );
  }

  const toks = queryTokens(text);
  const shown = toks.length ? buckets.filter((b) => matchesTokens(normalize(b.name), toks)) : buckets;

  return (
    <div className="lib-main" ref={scrollRef}>
      <div className="lib-head">
        <div className="lib-head-l">
          <ModeSwitch active="genres" />
          <h1 className="h1 lib-h1">{t('library.modes.genres')}</h1>
          <div className="lib-meta">{t('library.genres.count', { n: shown.length })}</div>
        </div>
        <div className="lib-tools">
          <button className="btn btn-sm" onClick={() => setSortBy((s) => (s === 'count' ? 'name' : 'count'))}>
            {sortBy === 'count' ? t('library.genres.sortTracks') : t('library.genres.sortName')}
          </button>
          <label className="field lib-filter">
            <Icon name="filter" size={14} />
            <input value={text} placeholder={t('library.genres.filterPlaceholder')} spellCheck={false} data-lib-filter
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape' && text) { e.preventDefault(); e.stopPropagation(); setText(''); } }} />
            {text && <button className="pl-filter-x" title={t('library.clear')} onClick={() => setText('')}><Icon name="close" size={13} /></button>}
          </label>
        </div>
      </div>
      {shown.length === 0 ? (
        <div className="tt-empty"><div className="tt-empty-t">{t('library.genres.empty')}</div></div>
      ) : (
        <div className="lib-genres">
          {shown.map((g) => (
            <button key={g.name} className="lib-genre-card"
              onClick={() => { setText(''); useUi.setState({ library: { mode: 'genres', artist: null, albumId: null, genre: g.name } }); }}
              onContextMenu={(e) => {
                e.preventDefault();
                const items: MenuItem[] = [
                  { label: t('common.action.listen'), run: () => void playTracks(g.trackIds, 0, `genre:${g.name}`, g.name) },
                  { label: t('overlays.menu.shuffle'), run: () => void playShuffled(g.trackIds, `genre:${g.name}`, g.name) },
                  { label: t('library.album.toQueue'), run: () => void enqueue(g.trackIds) },
                ];
                useUi.setState({ menu: { kind: 'custom', x: e.clientX, y: e.clientY, title: g.name, items } });
              }}>
              <Cover coverKey={g.coverKey} size={44} artist={g.artist} album={g.album} className="lib-genre-art" />
              <div className="lib-genre-info">
                <div className="lib-genre-name ellipsis">{g.name}</div>
                <div className="lib-genre-meta ellipsis">{t('common.count.albums', { n: g.albumCount })} · {tracksWord(g.trackIds.length)}</div>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ───────────────────────────── folders ─────────────────────────────

interface FolderNode {
  path: string;
  name: string;
  children: Map<string, FolderNode>;
  directTracks: TrackId[];
  allTracks: TrackId[];
}

const normPath = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '');
const dirOf = (filePath: string) => {
  const n = normPath(filePath);
  const i = n.lastIndexOf('\\');
  return i > 0 ? n.slice(0, i) : n;
};
const baseName = (p: string) => {
  const n = normPath(p);
  const i = n.lastIndexOf('\\');
  return i >= 0 ? n.slice(i + 1) || n : n;
};

function buildFolderTree(roots: string[], tracks: Map<TrackId, Track>, allIds: TrackId[]) {
  const normRoots = roots.map(normPath).filter(Boolean);
  const rootMap = new Map<string, FolderNode>();
  const ensureRoot = (r: string) => {
    const key = r.toLowerCase();
    let node = rootMap.get(key);
    if (!node) { node = { path: r, name: baseName(r), children: new Map(), directTracks: [], allTracks: [] }; rootMap.set(key, node); }
    return node;
  };
  for (const r of normRoots) ensureRoot(r);

  const byPath = new Map<string, FolderNode>();
  for (const node of rootMap.values()) byPath.set(node.path.toLowerCase(), node);

  for (const id of allIds) {
    const tk = tracks.get(id); if (!tk || !tk.path) continue;
    const d = dirOf(tk.path);
    const dl = d.toLowerCase();
    const matchedRoot = normRoots.find((r) => dl === r.toLowerCase() || dl.startsWith(r.toLowerCase() + '\\'));
    const rootPath = matchedRoot ?? d;
    let cur = ensureRoot(rootPath);
    byPath.set(cur.path.toLowerCase(), cur);
    cur.allTracks.push(id);
    if (dl.length > rootPath.length) {
      const rel = d.slice(rootPath.length + 1).split('\\').filter(Boolean);
      let acc = rootPath;
      for (const seg of rel) {
        acc = `${acc}\\${seg}`;
        const segKey = seg.toLowerCase();
        let child = cur.children.get(segKey);
        if (!child) {
          child = { path: acc, name: seg, children: new Map(), directTracks: [], allTracks: [] };
          cur.children.set(segKey, child);
          byPath.set(acc.toLowerCase(), child);
        }
        cur = child;
        cur.allTracks.push(id);
      }
    }
    cur.directTracks.push(id);
  }
  return { rootNodes: [...rootMap.values()], byPath };
}

/** Parent folder path inside the library roots (null when already at root level). */
export function parentFolder(folder: string | null, roots: string[]): string | null {
  if (!folder) return null;
  const nf = normPath(folder);
  if (roots.some((r) => normPath(r).toLowerCase() === nf.toLowerCase())) {
    return roots.length > 1 ? null : null;
  }
  const i = nf.lastIndexOf('\\');
  return i > 0 ? nf.slice(0, i) : null;
}

export function FoldersView({ folder }: { folder: string | null }) {
  const t = useT();
  const version = useLibrary((s) => s.version);
  const roots = useLibrary((s) => s.roots);
  const [text, setText] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);

  const tree = useMemo(() => {
    const { tracks, allIds } = useLibrary.getState();
    return buildFolderTree(roots, tracks, allIds);
  }, [roots, version]);

  const currentPath = folder ?? (tree.rootNodes.length === 1 ? tree.rootNodes[0].path : null);
  const node = currentPath ? tree.byPath.get(normPath(currentPath).toLowerCase()) ?? null : null;

  const openPath = (p: string | null) => {
    setText('');
    useUi.setState({ library: { mode: 'folders', artist: null, albumId: null, folder: p } });
  };

  const breadcrumbs = useMemo(() => {
    if (!node) return [] as Array<{ label: string; path: string }>;
    const matchedRoot = tree.rootNodes.find((r) => {
      const rl = r.path.toLowerCase(), nl = node.path.toLowerCase();
      return nl === rl || nl.startsWith(rl + '\\');
    });
    if (!matchedRoot) return [{ label: node.name, path: node.path }];
    const crumbs = [{ label: matchedRoot.name, path: matchedRoot.path }];
    if (node.path.length > matchedRoot.path.length) {
      let acc = matchedRoot.path;
      for (const seg of node.path.slice(matchedRoot.path.length + 1).split('\\').filter(Boolean)) {
        acc = `${acc}\\${seg}`;
        crumbs.push({ label: seg, path: acc });
      }
    }
    return crumbs;
  }, [node, tree.rootNodes]);

  const subFolders = useMemo(() => {
    const raw = node ? [...node.children.values()] : tree.rootNodes;
    const sorted = raw.sort((a, b) => a.name.localeCompare(b.name));
    const toks = queryTokens(text);
    return toks.length ? sorted.filter((f) => matchesTokens(normalize(f.name), toks)) : sorted;
  }, [node, tree.rootNodes, text]);

  const allTracks = node ? node.allTracks : useLibrary.getState().allIds;
  const directTracks = useMemo(() => {
    if (!node) return [] as TrackId[];
    const toks = queryTokens(text);
    if (!toks.length) return node.directTracks;
    const tracks = useLibrary.getState().tracks;
    return node.directTracks.filter((id) => {
      const tk = tracks.get(id);
      return !!tk && matchesTokens(normalize(`${tk.artist} ${tk.title} ${tk.album}`), toks);
    });
  }, [node, text]);

  const srcId = `folder:${node?.path ?? 'root'}`;
  const srcName = node?.name ?? t('library.modes.folders');
  const mine = usePlayer((s) => (s.trackId != null && s.context?.sourceId === srcId ? (s.status === 'playing' ? 2 : 1) : 0));

  return (
    <div className="lib-main" ref={scrollRef}>
      <div className="lib-head has-actions">
        <div className="lib-head-l">
          <div className="lib-top-bar">
            <ModeSwitch active="folders" />
          </div>
          <div className="lib-crumbs">
            {tree.rootNodes.length > 1 && (
              <button type="button" className={node ? 'lib-crumb' : 'lib-crumb on'} onClick={() => openPath(null)}>
                {t('library.modes.folders')}
              </button>
            )}
            {breadcrumbs.map((c, idx) => (
              <Fragment key={c.path}>
                {(idx > 0 || tree.rootNodes.length > 1) && <span className="lib-crumb-sep">/</span>}
                <button type="button" className={idx === breadcrumbs.length - 1 ? 'lib-crumb on' : 'lib-crumb'} onClick={() => openPath(c.path)}>
                  {c.label}
                </button>
              </Fragment>
            ))}
          </div>
          <h1 className="h1 lib-h1">{srcName}</h1>
          <div className="lib-meta">
            {subFolders.length > 0 && <>{t('common.count.folders', { n: subFolders.length })} · </>}
            {metaLine(listMeta(allTracks))}
          </div>
        </div>
        <div className="alb-actions lib-artist-actions">
          <button className="btn btn-primary pl-play" disabled={!allTracks.length}
            onClick={mine ? () => void togglePlay() : () => void playTracks(allTracks, 0, srcId, srcName)}>
            <Icon name={mine === 2 ? 'pause' : 'playSmall'} size={14} />
            {mine === 2 ? t('playlist.header.pause') : mine === 1 ? t('playlist.header.resume') : t('common.action.listen')}
          </button>
          <button className="btn" disabled={!allTracks.length} onClick={() => void playShuffled(allTracks, srcId, srcName)}>
            <Icon name="shuffle" size={15} />{t('overlays.menu.shuffle')}
          </button>
          <button className="btn" disabled={!allTracks.length} onClick={() => void enqueue(allTracks)}>
            {t('library.album.toQueue')}
          </button>
        </div>
        <div className="lib-tools">
          <label className="field lib-filter">
            <Icon name="filter" size={14} />
            <input value={text} placeholder={t('library.folders.filterPlaceholder')} spellCheck={false} data-lib-filter
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape' && text) { e.preventDefault(); e.stopPropagation(); setText(''); } }} />
            {text && <button className="pl-filter-x" title={t('library.clear')} onClick={() => setText('')}><Icon name="close" size={13} /></button>}
          </label>
        </div>
      </div>

      {subFolders.length > 0 && (
        <div className="lib-folders">
          {subFolders.map((f) => (
            <button key={f.path} className="lib-folder-row"
              onClick={() => openPath(f.path)}
              onContextMenu={(e) => {
                e.preventDefault();
                const items: MenuItem[] = [
                  { label: t('common.action.listen'), run: () => void playTracks(f.allTracks, 0, `folder:${f.path}`, f.name) },
                  { label: t('overlays.menu.shuffle'), run: () => void playShuffled(f.allTracks, `folder:${f.path}`, f.name) },
                  { label: t('library.album.toQueue'), run: () => void enqueue(f.allTracks) },
                ];
                useUi.setState({ menu: { kind: 'custom', x: e.clientX, y: e.clientY, title: f.name, items } });
              }}>
              <Icon name="folder" size={16} />
              <span className="lib-folder-name ellipsis">{f.name}</span>
              <span className="lib-folder-n mono">{tracksWord(f.allTracks.length)}</span>
            </button>
          ))}
        </div>
      )}

      <SimpleTrackList ids={directTracks} sourceId={srcId} sourceName={srcName} scrollRef={scrollRef} />
    </div>
  );
}
