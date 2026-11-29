/**
 * Main → «Spotify» (M7). Same building blocks as the playlist view: header (label, H1, meta,
 * Слушать / Перемешать / filter), the shared virtualized TrackTable, chips under 760px.
 * Pages: a track list ('saved' | 'playlist:<id>' | 'album:<id>' | 'artist:<id>'), «Альбомы» grid,
 * search results, account. Logged out → connect screen.
 */
import { useT, type Key } from '@/i18n';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/api';
import { playTracks } from '@/actions';
import type { TrackId } from '@/api/types';
import { Cover } from '@/components/Cover';
import { FailureNotice } from '@/components/FailureNotice';
import { Icon } from '@/components/Icon';
import { useLayout } from '@/hooks/useLayout';
import { computeOrder, nextSort, NO_SORT, type SortKey, type SortState } from '@/lib/search';
import { useRowHeight } from '@/lib/theme';
import { getTrack, useLibrary } from '@/store/library';
import { useSettings } from '@/store/settings';
import { loadAlbums, loadList, loadPlaylists, spSourceId, useSpotify } from '@/store/spotify';
import { listMeta, metaLine } from '@/features/playlist/data';
import { TrackTable, type TableCols } from '@/features/playlist/TrackTable';
import { listTitle, nameList, openSpotifyList, playSpotifyList } from './actions';
import { SpotifyAccount, SpotifyConnect } from './SpotifyAccount';
import '@/features/playlist/playlist.css';
import './spotify.css';

const EMPTY: TrackId[] = [];

export function SpotifyView() {
  const t = useT();
  const status = useSpotify((s) => s.status);
  const key = useSettings((s) => s.spotifyList);
  if (!status) return <div className="pl-view sp-view"><div className="sp-center">{t('common.state.loading')}</div></div>;
  if (!status.loggedIn) return <SpotifyConnect />;
  if (key === 'account') return <SpotifyAccount />;
  if (key === 'albums') return <AlbumsPane />;
  if (key === 'search') return <SearchPane />;
  return <ListPane key={key} listKey={key} />;
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => { if (Object.is(v, value)) return; const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms, v]);
  return v;
}

function useWidthFlags(ref: React.RefObject<HTMLElement | null>) {
  const [f, setF] = useState({ album: true, year: true });
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    const apply = (w: number) => setF((o) => (o.album === w >= 720 && o.year === w >= 560 ? o : { album: w >= 720, year: w >= 560 }));
    apply(el.clientWidth);
    const ro = new ResizeObserver(([e]) => apply(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return f;
}

const KIND_LABEL = { saved: 'spotify.kind.saved', playlist: 'spotify.kind.playlist', album: 'spotify.kind.album', artist: 'spotify.kind.artist', search: 'spotify.list.search' } satisfies Record<string, Key>;

/** Table + filter/sort state shared by list and search pages. */
function useTable(key: string, ids: TrackId[], rootRef: React.RefObject<HTMLElement | null>) {
  const version = useLibrary((s) => s.version);
  const [text, setText] = useState('');
  const query = useDebounced(text, 80);
  const [sort, setSort] = useState<SortState>(NO_SORT);
  const order = useMemo(() => computeOrder(ids, query, sort, getTrack), [ids, query, sort, version]);
  const wf = useWidthFlags(rootRef);
  const colSettings = useSettings((s) => s.columns);
  const rowH = useRowHeight();
  const cols: TableCols = useMemo(() => ({ no: colSettings.no, album: colSettings.album && wf.album, year: colSettings.year && wf.year }), [colSettings, wf]);
  const sortRef = useRef(sort); sortRef.current = sort;
  const onSort = useCallback((k: SortKey) => setSort(nextSort(sortRef.current, k)), []);
  const clearFilter = useCallback(() => setText(''), []);
  const visible = () => order.map((k) => ids[k]);
  const play = (shuffle: boolean) => {
    const v = visible(); if (!v.length) return;
    const go = () => playTracksFrom(v, shuffle ? Math.floor(Math.random() * v.length) : 0, key);
    if (shuffle) void api.setShuffle(true).then(go); else go();
  };
  const table = (
    <TrackTable playlistId={spSourceId(key)} playlistName={listTitle(key)} normal={false} ids={ids} order={order}
      sort={sort} onSort={onSort} cols={cols} rowH={rowH} query={query} onClearFilter={clearFilter} onOpenLibrary={() => openSpotifyList('saved')} />
  );
  return { text, setText, query, order, table, play };
}

function playTracksFrom(ids: TrackId[], index: number, key: string) {
  void playTracks(ids, index, spSourceId(key), listTitle(key));
}

function ListPane({ listKey }: { listKey: string }) {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const st = useSpotify((s) => s.lists[listKey]);
  const ids = st?.ids ?? EMPTY;
  useEffect(() => { if (!useSpotify.getState().lists[listKey]) void loadList(listKey); }, [listKey]);
  const tb = useTable(listKey, ids, rootRef);
  const kind = listKey.split(':')[0];
  const title = useSpotify(() => listTitle(listKey));
  const sub = useSpotify((s) => s.titles[listKey]?.sub);
  return (
    <div className="pl-view sp-view" ref={rootRef}>
      <Header label={kind in KIND_LABEL ? t(KIND_LABEL[kind as keyof typeof KIND_LABEL]) : 'Spotify'} title={title} ids={ids} shown={tb.query ? tb.order.length : -1} sub={sub}
        onPlay={() => tb.play(false)} onShuffle={() => tb.play(true)} filter={tb.text} setFilter={tb.setText}
        onRefresh={() => void loadList(listKey, true)} busy={!!st?.loading || !!st?.refreshing} />
      <SpotifyChipsGate active={listKey} />
      {!ids.length ? (
        <div className="tt-empty sp-empty">
          {st?.loading || !st ? <div className="tt-empty-t">{t('common.state.loading')}</div> : st.error ? (
            <>
              <div className="tt-empty-t">{t('spotify.view.loadFailed')}</div>
              <div className="tt-empty-s">{st.error}</div>
              <button className="btn btn-sm tt-empty-b" onClick={() => void loadList(listKey, true)}>{t('common.action.retry')}</button>
            </>
          ) : <div className="tt-empty-t">{t('spotify.view.empty')}</div>}
        </div>
      ) : tb.table}
    </div>
  );
}

interface HeaderProps {
  label: string; title: string; sub?: string; ids: TrackId[]; shown: number; busy?: boolean;
  onPlay: () => void; onShuffle: () => void; onRefresh?: () => void;
  filter: string; setFilter: (s: string) => void;
}

function Header({ label, title, sub, ids, shown, busy, onPlay, onShuffle, onRefresh, filter, setFilter }: HeaderProps) {
  const t = useT();
  const version = useLibrary((s) => s.version);
  const meta = useMemo(() => metaLine(listMeta(ids)), [ids, version, t]);
  return (
    <div className="pl-head">
      <div className="pl-head-l">
        <div className="label">{label}</div>
        <h1 className="h1 pl-h1">{title}</h1>
        <div className="pl-meta">{sub ? `${sub} · ` : ''}{shown >= 0 ? <span className="pl-found">{t('spotify.view.found', { shown, total: ids.length })} · </span> : null}{meta}</div>
      </div>
      <div className="pl-actions">
        <button className="btn btn-primary" onClick={onPlay} disabled={!ids.length}><Icon name="playSmall" size={14} />{t('common.action.listen')}</button>
        <button className="btn pl-shuffle" onClick={onShuffle} disabled={!ids.length} title={t('spotify.view.shufflePlay')}><Icon name="shuffle" size={15} />{t('spotify.view.shuffle')}</button>
        {onRefresh && (
          <button className={`btn pl-goto ${busy ? 'sp-busy' : ''}`} onClick={onRefresh} title={t('spotify.view.refresh')} aria-label={t('spotify.view.refresh')}><Icon name="undo" size={14} /></button>
        )}
        <label className="field pl-filter">
          <Icon name="filter" size={14} />
          <input value={filter} placeholder={t('spotify.view.filter')} spellCheck={false} data-pl-filter
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && filter) { e.preventDefault(); setFilter(''); }
              else if (e.key === 'Enter' || e.key === 'ArrowDown') { e.preventDefault(); (document.querySelector('.tt-scroll') as HTMLElement | null)?.focus(); }
            }} />
          {filter && <button className="pl-filter-x" title={t('common.action.reset')} onClick={() => setFilter('')}><Icon name="close" size={13} /></button>}
        </label>
      </div>
    </div>
  );
}

/** Chips under 760px (the Spotify sidebar is hidden there). */
function SpotifyChipsGate({ active }: { active: string }) {
  const { showChips } = useLayout();
  return showChips ? <SpotifyChips active={active} /> : null;
}

const SpotifyChips = memo(function SpotifyChips({ active }: { active: string }) {
  const t = useT();
  const list = useSpotify((s) => s.playlists);
  const failed = useSpotify((s) => s.playlistsFailed);
  const chip = (k: string, name: string) => <button key={k} className={active === k ? 'pl-chip on' : 'pl-chip'} onClick={() => openSpotifyList(k)}>{name}</button>;
  return (
    <>
      <div className="pl-chips">
        {chip('saved', t('spotify.list.saved'))}{chip('albums', t('spotify.sidebar.albums'))}
        {list.map((p) => chip(`playlist:${p.id}`, p.name))}
      </div>
      {failed && <FailureNotice className="sp-error sp-catalog-error" text={t('common.failure.load', { topic: t('spotify.failureTopics.playlists') })} retry={() => void loadPlaylists(true)} />}
    </>
  );
});

// ---------------------------------------------------------------- albums grid

function AlbumsPane() {
  const t = useT();
  const albums = useSpotify((s) => s.albums);
  const loading = useSpotify((s) => s.albumsLoading);
  const failed = useSpotify((s) => s.albumsFailed);
  useEffect(() => {
    const s = useSpotify.getState();
    if (!s.albums.length && !s.albumsLoading && !s.albumsFailed) void loadAlbums();
  }, []);
  return (
    <div className="pl-view sp-view">
      <div className="pl-head">
        <div className="pl-head-l">
          <div className="label">{t('spotify.kind.saved')}</div>
          <h1 className="h1 pl-h1">{t('spotify.sidebar.albums')}</h1>
          <div className="pl-meta">{albums.length ? t('common.count.albums', { n: albums.length }) : loading ? t('common.state.loading') : failed ? null : t('spotify.view.noAlbums')}</div>
        </div>
        <div className="pl-actions">
          <button className={`btn pl-goto ${loading ? 'sp-busy' : ''}`} onClick={() => void loadAlbums(true)} title={t('spotify.view.refresh')} aria-label={t('spotify.view.refresh')}><Icon name="undo" size={14} /></button>
        </div>
      </div>
      <SpotifyChipsGate active="albums" />
      {failed && <FailureNotice className="sp-error sp-catalog-error" text={t('common.failure.load', { topic: t('spotify.failureTopics.albums') })} retry={() => void loadAlbums(true)} />}
      <div className="sp-grid-scroll">
        <div className="sp-grid">
          {albums.map((a) => (
            <AlbumCard key={a.id} id={a.id} name={a.name} artist={a.artist} year={a.year} coverKey={a.coverKey} />
          ))}
        </div>
      </div>
    </div>
  );
}

const AlbumCard = memo(function AlbumCard({ id, name, artist, year, coverKey }: { id: string; name: string; artist: string; year: number | null; coverKey: string | null }) {
  const key = `album:${id}`;
  const open = () => { nameList(key, 'album', name, artist); openSpotifyList(key); };
  return (
    <button className="sp-card" onClick={open} onDoubleClick={() => { nameList(key, 'album', name, artist); void playSpotifyList(key); }} title={`${artist} — ${name}`}>
      <Cover coverKey={coverKey} size={180} fluid artist={artist} album={name} year={year} />
      <span className="sp-card-t ellipsis">{name}</span>
      <span className="sp-card-s ellipsis">{artist}{year ? ` · ${year}` : ''}</span>
    </button>
  );
});

// ---------------------------------------------------------------- search

function SearchPane() {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const s = useSpotify((x) => x.search);
  const ids = s.result?.trackIds ?? EMPTY;
  const tb = useTable('search', ids, rootRef);
  const r = s.result;
  return (
    <div className="pl-view sp-view" ref={rootRef}>
      <Header label={t('spotify.list.search')} title={s.query || t('spotify.sidebar.search')} ids={ids} shown={tb.query ? tb.order.length : -1}
        onPlay={() => tb.play(false)} onShuffle={() => tb.play(true)} filter={tb.text} setFilter={tb.setText} />
      {r && (r.artists.length + r.albums.length + r.playlists.length > 0) && (
        <div className="sp-strip">
          {r.artists.map((a) => <StripItem key={`ar${a.id}`} k={`artist:${a.id}`} kind="artist" name={a.name} sub={t('spotify.view.artist')} coverKey={a.coverKey} />)}
          {r.albums.map((a) => <StripItem key={`al${a.id}`} k={`album:${a.id}`} kind="album" name={a.name} sub={t('spotify.view.albumBy', { artist: a.artist })} artist={a.artist} coverKey={a.coverKey} />)}
          {r.playlists.map((p) => <StripItem key={`pl${p.id}`} k={`playlist:${p.id}`} kind="playlist" name={p.name} sub={t('spotify.view.playlistBy', { owner: p.owner })} coverKey={p.coverKey} />)}
        </div>
      )}
      {s.loading && !ids.length ? <div className="tt-empty sp-empty"><div className="tt-empty-t">{t('spotify.view.searching')}</div></div>
        : s.error ? <div className="tt-empty sp-empty"><div className="tt-empty-t">{t('spotify.view.searchFailed')}</div><div className="tt-empty-s">{s.error}</div></div>
          : !ids.length ? <div className="tt-empty sp-empty"><div className="tt-empty-t">{s.query ? t('spotify.view.nothingFound') : t('spotify.view.typeQuery')}</div></div>
            : tb.table}
    </div>
  );
}

function StripItem({ k, kind, name, sub, artist, coverKey }: { k: string; kind: 'album' | 'artist' | 'playlist'; name: string; sub: string; artist?: string; coverKey: string | null }) {
  const open = () => { nameList(k, kind, name, artist); openSpotifyList(k); };
  return (
    <button className={`sp-strip-item ${kind === 'artist' ? 'round' : ''}`} onClick={open} title={name}>
      <Cover coverKey={coverKey} size={40} album={name} artist={name} />
      <span className="sp-strip-text"><span className="sp-strip-t ellipsis">{name}</span><span className="sp-strip-s ellipsis">{sub}</span></span>
    </button>
  );
}

