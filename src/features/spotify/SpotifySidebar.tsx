/**
 * Sidebar of the «Spotify» view (replaces the playlists sidebar while the view is open):
 * search field, «Любимые треки», «Альбомы», then the user's Spotify playlists.
 * Click → open, double-click → play. Looks exactly like the local playlists sidebar.
 */
import { memo, useEffect, useState } from 'react';
import { useT } from '@/i18n';
import { Cover } from '@/components/Cover';
import { FailureNotice } from '@/components/FailureNotice';
import { Icon, type IconName } from '@/components/Icon';
import { coverSlot, initials, tracksWord } from '@/lib/format';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { loadPlaylists, runSearch, spSourceId, useSpotify } from '@/store/spotify';
import { Bars } from '@/features/playlist/rows';
import { openSpotifyList, playSpotifyList } from './actions';
import { isPageKey } from './navigation';
import './spotify.css';

export function SpotifySidebar() {
  const t = useT();
  const loggedIn = useSpotify((s) => !!s.status?.loggedIn);
  const playlists = useSpotify((s) => s.playlists);
  const loading = useSpotify((s) => s.playlistsLoading);
  const failed = useSpotify((s) => s.playlistsFailed);
  const active = useSettings((s) => s.spotifyList);
  const searchQuery = useSpotify((s) => s.search.query);
  const hasSearch = !!searchQuery;
  const userName = useSpotify((s) => s.status?.user?.name) ?? t('spotify.sidebar.settings');
  const [q, setQ] = useState(() => useSpotify.getState().search.query);
  useEffect(() => {
    const s = useSpotify.getState();
    if (loggedIn && !s.playlists.length && !s.playlistsLoading && !s.playlistsFailed) void loadPlaylists();
  }, [loggedIn]);

  const keyOf = (target: EventTarget | null) => (target instanceof Element ? (target.closest('[data-sp]') as HTMLElement | null)?.dataset.sp : undefined);
  return (
    <div className="sb sp-sb">
      <div className="sb-head">
        <span className="label">Spotify</span>
        {loggedIn && (
          <button className="sb-add" title={t('spotify.sidebar.refresh')} onClick={() => void loadPlaylists(true)} disabled={loading}>
            <Icon name="refresh" size={14} />
          </button>
        )}
      </div>
      {!loggedIn ? (
        <div className="sp-sb-off">{t('spotify.sidebar.off')}</div>
      ) : (
        <>
          <label className="field sp-sb-search">
            <Icon name="search" size={14} />
            <input value={q} placeholder={t('spotify.cmd.search')} spellCheck={false} data-sp-search
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && q.trim()) { e.preventDefault(); void runSearch(q); openSpotifyList('search'); }
                else if (e.key === 'Escape' && q) { e.preventDefault(); setQ(''); }
              }} />
          </label>
          <div className="sb-list"
            onClick={(e) => { const k = keyOf(e.target); if (k) openSpotifyList(k); }}
            onDoubleClick={(e) => { const k = keyOf(e.target); if (k && !isPageKey(k)) void playSpotifyList(k); }}>
            <FixedItem k="saved" icon="heartFill" name={t('spotify.list.saved')} meta={t('spotify.sidebar.library')} on={active === 'saved'} />
            <FixedItem k="albums" icon="music" name={t('spotify.sidebar.albums')} meta={t('spotify.sidebar.savedAlbums')} on={active === 'albums' || active.startsWith('album:')} />
            {hasSearch && <FixedItem k="search" icon="search" name={t('spotify.sidebar.search')} meta={searchQuery} on={active === 'search' || active.startsWith('artist:')} />}
            <FixedItem k="account" icon="settings" name={t('spotify.sidebar.account')} meta={userName} on={active === 'account'} />
            <div className="label sp-sb-label">{t('spotify.sidebar.playlists')}{loading && !playlists.length ? t('spotify.sidebar.loadingSuffix') : ''}</div>
            {failed && <FailureNotice className="sp-error sp-sb-error" text={t('common.failure.load', { topic: t('spotify.failureTopics.playlists') })} retry={() => void loadPlaylists(true)} />}
            {playlists.map((p) => <PlaylistItem key={p.id} id={p.id} on={active === `playlist:${p.id}`} />)}
          </div>
        </>
      )}
    </div>
  );
}

function usePlayingFrom(key: string) {
  return usePlayer((s) => (s.context?.sourceId === spSourceId(key) && s.status !== 'stopped' ? (s.status === 'playing' ? 2 : 1) : 0));
}

const FixedItem = memo(function FixedItem({ k, icon, name, meta, on }: { k: string; icon: IconName; name: string; meta: string; on: boolean }) {
  const playing = usePlayingFrom(k);
  return (
    <button className={on ? 'sb-item on' : 'sb-item'} data-sp={k} title={name}>
      <span className="sb-thumb sp-thumb-icon"><Icon name={icon} size={16} /></span>
      <span className="sb-text"><span className="sb-name ellipsis">{name}</span><span className="sb-meta">{meta}</span></span>
      {playing ? <Bars paused={playing === 1} /> : null}
    </button>
  );
});

const PlaylistItem = memo(function PlaylistItem({ id, on }: { id: string; on: boolean }) {
  useT(); // the track count is text: re-render on a language switch
  const p = useSpotify((s) => s.playlists.find((x) => x.id === id));
  const playing = usePlayingFrom(`playlist:${id}`);
  if (!p) return null;
  const slot = coverSlot(p.name);
  return (
    <button className={on ? 'sb-item on' : 'sb-item'} data-sp={`playlist:${id}`} title={p.description ? `${p.name} — ${p.description}` : p.name}>
      {p.coverKey
        ? <Cover className="sb-thumb" coverKey={p.coverKey} size={34} album={p.name} />
        : <span className="sb-thumb sb-ph display" style={{ background: `var(--cv${slot})`, color: `var(--cv${slot}i)` }}>{initials(p.name)}</span>}
      <span className="sb-text">
        <span className="sb-name ellipsis">{p.name}</span>
        <span className="sb-meta">{tracksWord(p.total)}{p.own ? '' : ` · ${p.owner}`}</span>
      </span>
      {playing ? <Bars paused={playing === 1} /> : null}
    </button>
  );
});
