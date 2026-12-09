/**
 * Command palette (Ctrl+K) — DESIGN_BRIEF §3.8. Fuzzy search over tracks/albums/artists/playlists/commands
 * via pre-built indexes (src/lib/searchIndex.ts). Enter = open/jump, Shift+Enter = play, Ctrl+Enter = queue.
 */
import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { Track, TrackId } from '@/api/types';
import * as A from '@/actions';
import { Cover } from '@/components/Cover';
import { Icon, type IconName } from '@/components/Icon';
import { commandGroupLabel, commandTitle, getCommand, keysFor, prettyCombo, runCommand, type Command } from '@/commands/registry';
import { t as tr, useT, type Key } from '@/i18n';
import { formatBadge, formatTime, tracksWord } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { resolvePlaylistIds, usePlaylists } from '@/store/playlists';
import { matchesTokens, queryTokens } from '@/lib/search';
import { normalize } from '@/lib/searchIndex';
import { matchRanges } from '@/lib/searchHighlight';
import { useAudio } from '@/store/audio';
import { useEq } from '@/store/eq';
import { useHeadphones } from '@/store/headphones';
import { useSettings } from '@/store/settings';
import { closeOverlay, useUi } from '@/store/ui';
import { useSleep } from '@/features/transport/sleep';
import { commandIndex, genreIndex, libraryIndexes, playlistIndex, subCommandIndex } from './searchData';
import { getPicker, pickerIndex, type PalettePicker } from './palettePickers';
import { loadSpotifyPalette } from '@/features/spotify/activation';
import type { SpotifyPaletteResults } from '@/features/spotify/palette';
import { isSmartRule } from '@/features/smart/evaluate';
import { OverlayFrame } from './shared';

const SpotifyPaletteSource = lazy(loadSpotifyPalette);

type Mods = { shift: boolean; ctrl: boolean };

interface Item {
  key: string;
  primary: string;
  secondary: string;
  right: string;
  thumb: { kind: 'cover'; coverKey: string | null; artist: string; album: string } | { kind: 'icon'; icon: IconName } | { kind: 'glyph'; text: string };
  run: (m: Mods) => void;
}
type GroupId = 'recent' | 'commands' | 'tracks' | 'albums' | 'artists' | 'genres' | 'playlists' | 'spotify';
interface Group { id: GroupId; items: Item[] }
const GROUP_LABEL = {
  recent: 'overlays.palette.group.recent', commands: 'overlays.palette.group.commands', tracks: 'overlays.palette.group.tracks', albums: 'overlays.palette.group.albums',
  artists: 'overlays.palette.group.artists', genres: 'overlays.palette.group.genres', playlists: 'overlays.palette.group.playlists', spotify: 'overlays.palette.group.spotify',
} satisfies Record<GroupId, Key>;

const GROUP_ICON: Record<Command['group'], IconName> = {
  playback: 'play', navigation: 'search', playlist: 'music', view: 'layout', sound: 'eq', library: 'folder', app: 'settings',
};
/** Commands whose own icon is clearer than their group's (the header and transport use the same glyphs). */
const COMMAND_ICON: Record<string, IconName> = {
  'nav.goToPlaying': 'target', 'view.mini': 'mini', 'view.layout': 'layout', 'view.eq': 'eq', 'view.settings': 'settings', 'view.hotkeys': 'keyboard',
  'view.library': 'folder', 'view.playlists': 'music', 'player.togglePlay': 'play', 'player.next': 'next', 'player.prev': 'prev', 'player.shuffle': 'shuffle',
  'player.repeat': 'repeat', 'player.mute': 'volMute', 'player.volUp': 'volHigh', 'player.volDown': 'volLow', 'player.stopAfter': 'timer', 'playlist.undo': 'undo',
};
/** Commands shown with an empty query (brief §3.8). */
// (styles are one step away in «Оформление» — three of eight of them used to take three rows here)
const DEFAULT_COMMANDS = ['nav.goToPlaying', 'view.eq', 'view.mini', 'view.layout', 'view.toggleMode', 'view.library', 'view.settings', 'view.hotkeys'];

const close = () => closeOverlay();
const TRACKS_SHOWN = 6;
/** Track hits looked at before the six rows are picked (artist-exact queries reorder inside it). */
const TRACK_POOL = 120;

function playlistFor(trackId: TrackId) {
  const { activePlaylistId } = useUi.getState();
  const pls = usePlaylists.getState();
  const active = pls.byId(activePlaylistId);
  if (active && resolvePlaylistIds(active).includes(trackId)) return active;
  return pls.byId('all') ?? pls.list.find((p) => p.kind === 'auto' && p.rule === 'all');
}

function trackItem(id: TrackId, edition?: string): Item | null {
  const t = useLibrary.getState().tracks.get(id); if (!t) return null;
  return {
    key: `t${id}`, primary: t.title, secondary: `${t.artist} — ${t.album}${edition ? ` · ${edition}` : ''}`, right: formatTime(t.duration),
    thumb: { kind: 'cover', coverKey: t.coverKey, artist: t.artist, album: t.album },
    run: ({ shift, ctrl }) => {
      close();
      if (ctrl) { void A.enqueue([id]); return; }
      const pl = playlistFor(id);
      if (shift) {
        if (pl) { const ids = resolvePlaylistIds(pl); void A.playTracks(ids, ids.indexOf(id), pl.id, pl.name); }
        else { const a = useLibrary.getState().albums.get(t.albumId); if (a) void A.playTracks(a.trackIds, a.trackIds.indexOf(id), `album:${a.id}`, a.title); }
        return;
      }
      A.revealTrack(id, pl?.id);
    },
  };
}

const folderOf = (path: string) => path.split(/[\\/]/).slice(-2, -1)[0] ?? '';

/**
 * Hits of an exact artist query read best by popularity, then in album / track order (the raw order is "shorter title
 * first", i.e. arbitrary). Other hits keep their score order after them.
 */
function orderForArtist(hits: Array<{ item: Track }>, nq: string): Track[] {
  const own: Track[] = [], rest: Track[] = [];
  for (const h of hits) (normalize(h.item.artist) === nq ? own : rest).push(h.item);
  if (!own.length) return rest;
  own.sort((a, b) => b.playCount - a.playCount || (a.year ?? 0) - (b.year ?? 0) || a.album.localeCompare(b.album) || (a.discNo ?? 0) - (b.discNo ?? 0) || (a.trackNo ?? 0) - (b.trackNo ?? 0));
  return [...own, ...rest];
}

/** Several editions of one recording show identical lines → add what tells them apart (format, year, folder). */
function editionHints(ts: Track[], groupKey: (track: Track) => string): Map<TrackId, string> {
  const out = new Map<TrackId, string>(), groups = new Map<string, Track[]>();
  for (const t of ts) { const k = groupKey(t); const g = groups.get(k); if (g) g.push(t); else groups.set(k, [t]); }
  const pieces: Array<(t: Track) => string> = [(t) => formatBadge(t), (t) => (t.year ? String(t.year) : ''), (t) => folderOf(t.path)];
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const pick = pieces.find((p) => g.every((t) => p(t)) && new Set(g.map(p)).size === g.length);
    if (pick) {
      for (const t of g) out.set(t.id, pick(t));
      continue;
    }
    // Two editions can share both format and the leaf directory (e.g. "Disc 1").
    const folders = g.map((t) => t.path.split(/[\\/]/).slice(0, -1));
    for (const [i, track] of g.entries()) {
      const parts = folders[i];
      let depth = 1;
      while (depth <= parts.length && folders.some((other, j) => i !== j && other.slice(-depth).join('\\') === parts.slice(-depth).join('\\'))) depth++;
      out.set(track.id, depth > parts.length ? track.path : parts.slice(-depth).join('\\'));
    }
  }
  return out;
}

function commandItem(c: Command): Item {
  const k = keysFor(c)[0];
  return {
    key: `c:${c.id}`, primary: commandTitle(c), secondary: commandGroupLabel(c.group), right: k ? prettyCombo(k) : '',
    thumb: { kind: 'icon', icon: c.id === 'view.toggleMode' ? (document.documentElement.dataset.mode === 'light' ? 'moon' : 'sun') : COMMAND_ICON[c.id] ?? GROUP_ICON[c.group] ?? 'settings' },
    run: () => { close(); runCommand(c.id); },
  };
}

function pickerItem(p: PalettePicker, enterPicker: (p: PalettePicker) => void): Item {
  return {
    key: `pk:${p.id}`,
    primary: p.title(),
    secondary: commandGroupLabel(p.group),
    right: '›',
    thumb: { kind: 'icon', icon: p.icon },
    run: () => enterPicker(p),
  };
}

function buildPickerItems(picker: PalettePicker, query: string): Item[] {
  const toks = queryTokens(query);
  const opts = picker.options();
  const filtered = toks.length
    ? opts.filter((o) => matchesTokens(normalize(`${o.label} ${o.secondary ?? ''}`), toks))
    : opts;
  return filtered.map((o) => ({
    key: `opt:${o.key}`,
    primary: o.label,
    secondary: o.secondary ?? '',
    right: o.active ? '✓' : '',
    thumb: { kind: 'icon', icon: picker.icon },
    run: () => { if (!o.keepOpen) close(); void o.run(); },
  }));
}

function buildGroups(query: string, spotifyItems: Item[], enterPicker: (p: PalettePicker) => void): Group[] {
  const lib = useLibrary.getState();
  const q = query.trim();
  if (!q) {
    const recent: Array<{ id: TrackId; at: number }> = [];
    for (const t of lib.tracks.values()) {
      if (!t.lastPlayed) continue;
      if (recent.length < 4 || t.lastPlayed > recent[recent.length - 1].at) {
        recent.push({ id: t.id, at: t.lastPlayed }); recent.sort((a, b) => b.at - a.at); if (recent.length > 4) recent.pop();
      }
    }
    const cmds = DEFAULT_COMMANDS.map(getCommand).filter((c): c is Command => !!c && !c.hidden && (c.enabled?.() ?? true));
    if (useSettings.getState().view === 'library') { const i = cmds.findIndex((c) => c.id === 'view.library'); if (i >= 0) cmds.splice(i, 1, getCommand('view.playlists') ?? cmds[i]); }
    return [
      { id: 'recent' as const, items: recent.map((r) => trackItem(r.id)).filter((x): x is Item => !!x) },
      { id: 'commands' as const, items: cmds.map(commandItem) },
    ].filter((g) => g.items.length);
  }
  const ix = libraryIndexes();
  // One hit more than shown tells us there is more: the last row then opens «Все треки» filtered by the query.
  const nq = normalize(q);
  const trackHits = ix.tracks.search(q, TRACK_POOL);
  const artistHits = ix.artists.search(q, 3);
  // An exact artist query reads best by popularity / album order; the reorder looks at the whole pool, six rows are drawn.
  const ordered = artistHits[0] && normalize(artistHits[0].item.name) === nq ? orderForArtist(trackHits, nq) : trackHits.map((h) => h.item);
  const shown = ordered.slice(0, TRACKS_SHOWN);
  const hints = editionHints(shown, (t) => JSON.stringify([normalize(t.title), normalize(t.artist), normalize(t.album)]));
  const tracks = shown.map((tk) => trackItem(tk.id, hints.get(tk.id))).filter((x): x is Item => !!x);
  const all = usePlaylists.getState().byId('all') ?? usePlaylists.getState().list.find((p) => p.kind === 'auto' && p.rule === 'all');
  if (ordered.length > TRACKS_SHOWN && all) {
    tracks.push({
      key: 't:all', primary: tr('overlays.palette.allTracks', { q }), secondary: tr('overlays.palette.opensFiltered', { name: all.name }), right: '',
      thumb: { kind: 'icon', icon: 'search' },
      run: () => { close(); useUi.setState((s) => ({ filter: { ...s.filter, [all.id]: q } })); A.openPlaylist(all.id); },
    });
  }
  const albumHits = ix.albums.search(q, 4), genreHits = genreIndex().search(q, 2), playlistHits = playlistIndex().search(q, 4);
  const leads = albumHits.map(({ item }) => lib.tracks.get(item.trackIds[0])).filter((track): track is Track => !!track);
  const albumHints = editionHints(leads, (track) => {
    const album = lib.albums.get(track.albumId)!;
    return JSON.stringify([normalize(album.title), normalize(album.artist), album.year]);
  });
  const albums: Item[] = albumHits.map(({ item: a }) => ({
    key: `a${a.id}`, primary: a.title, secondary: [
      a.year ? tr('overlays.palette.albumYear', { artist: a.artist, year: String(a.year) }) : tr('overlays.palette.album', { artist: a.artist }),
      albumHints.get(a.trackIds[0]),
    ].filter(Boolean).join(' · '), right: tracksWord(a.trackIds.length),
    thumb: { kind: 'cover', coverKey: a.coverKey, artist: a.artist, album: a.title },
    run: ({ shift, ctrl }) => {
      close();
      if (ctrl) void A.enqueue(a.trackIds);
      else if (shift) void A.playTracks(a.trackIds, 0, `album:${a.id}`, a.title);
      else A.openAlbum(a.id);
    },
  }));
  const artists: Item[] = artistHits.map(({ item: ar }) => ({
    key: `r:${ar.name}`, primary: ar.name, secondary: tr('overlays.palette.artist'), right: tr('common.count.albums', { n: ar.albumIds.length }),
    thumb: { kind: 'glyph', text: ar.name.slice(0, 1) },
    run: ({ shift, ctrl }) => {
      close();
      const ids = ar.albumIds.flatMap((id) => useLibrary.getState().albums.get(id)?.trackIds ?? []);
      if (ctrl) void A.enqueue(ids);
      else if (shift) void A.playTracks(ids, 0, `artist:${ar.name}`, ar.name);
      else { useSettings.getState().set({ view: 'library' }); useUi.setState({ library: { artist: ar.name, albumId: null } }); }
    },
  }));
  const genres: Item[] = genreHits.map(({ item: g }) => ({
    key: `g:${g.name}`, primary: g.name, secondary: tr('overlays.palette.genre'), right: tracksWord(g.ids.length),
    thumb: { kind: 'glyph', text: g.name.slice(0, 1) },
    run: ({ shift, ctrl }) => {
      close();
      if (ctrl) void A.enqueue(g.ids);
      else if (shift) void A.playTracks(g.ids, 0, `genre:${g.name}`, g.name);
      else {
        useSettings.getState().set({ view: 'library' });
        useUi.setState({ library: { mode: 'genres', artist: null, albumId: null, genre: g.name } });
      }
    },
  }));
  const playlists: Item[] = playlistHits.map(({ item: p }) => ({
    key: `p:${p.id}`, primary: p.name, secondary: p.kind !== 'auto' ? tr('overlays.palette.playlist') : isSmartRule(p.rule) ? tr('overlays.palette.smartPlaylist') : tr('overlays.palette.autoPlaylist'), right: tracksWord(resolvePlaylistIds(p).length),
    thumb: { kind: 'cover', coverKey: null, artist: '', album: p.name },
    run: ({ shift, ctrl }) => {
      close();
      if (ctrl) void A.enqueue(resolvePlaylistIds(p));
      else if (shift) void A.playPlaylist(p.id);
      else A.openPlaylist(p.id);
    },
  }));
  // Near-ties keep the registry order (views and core actions are registered first): «экв» → «Эквалайзер и Авто-EQ»
  // (opens it) before «Эквалайзер вкл/выкл», which only won by being one letter shorter.
  // Two-step pickers merge into the same Commands list; specific leaf queries («Мини-плеер: карточка») also resolve directly.
  const tokens = nq.split(' ').length || 1;
  const cmdCandidates: Array<{ score: number; order: number; item: Item }> = [
    ...commandIndex().search(q, 5).filter((h) => h.item.enabled?.() ?? true)
      .map((h) => ({ score: h.score, order: h.index, item: commandItem(h.item) })),
    ...pickerIndex().search(q, 4).filter((h) => h.item.enabled?.() ?? true)
      .map((h) => ({ score: h.score, order: 1000 + h.index, item: pickerItem(h.item, enterPicker) })),
    ...subCommandIndex().search(q, 3).filter((h) => (h.item.enabled?.() ?? true) && (q.includes(':') || h.score / tokens >= 84))
      .map((h) => ({ score: h.score, order: 2000 + h.index, item: commandItem(h.item) })),
  ].sort((a, b) => Math.round(b.score / 2) - Math.round(a.score / 2) || a.order - b.order).slice(0, 6);
  const commands = cmdCandidates.map((h) => h.item);
  const groups = [
    { id: 'tracks' as const, items: tracks }, { id: 'albums' as const, items: albums }, { id: 'artists' as const, items: artists }, { id: 'genres' as const, items: genres },
    { id: 'playlists' as const, items: playlists }, { id: 'spotify' as const, items: spotifyItems }, { id: 'commands' as const, items: commands },
  ].filter((g) => g.items.length);
  // A whole artist/album/playlist name typed exactly («кино») → that group goes first; otherwise fixed order.
  const exact = groups.findIndex((g) => g.id !== 'tracks' && g.id !== 'commands' && normalize(g.items[0].primary) === nq);
  if (exact > 0) groups.unshift(...groups.splice(exact, 1));
  else if (exact < 0) {
    // A command whose title starts (or has a word starting) with the query beats weaker music hits — «экв» + Enter
    // must open the equalizer, not a track that only matched through the swapped keyboard layout or scattered letters.
    const top = (hits: Array<{ score: number }>) => (hits[0]?.score ?? 0) / tokens;
    const music = Math.max(top(trackHits), top(albumHits), top(artistHits), top(playlistHits));
    const ci = groups.findIndex((g) => g.id === 'commands');
    if (ci > 0 && top(cmdCandidates) >= 76 && top(cmdCandidates) > music + 8) groups.unshift(...groups.splice(ci, 1));
  }
  return groups;
}

export function Palette() {
  const t = useT();
  const [q, setQ] = useState('');
  const [pickerId, setPickerId] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const version = useLibrary((s) => s.version);
  const plList = usePlaylists((s) => s.list);
  const spotifyOn = useSettings((s) => s.spotifyEnabled);
  const audioDevices = useAudio((s) => s.devices);
  const audioDeviceList = useAudio((s) => s.deviceList);
  const audioSettings = useAudio((s) => s.s);
  const hpSettings = useHeadphones((s) => s.s);
  const eqState = useEq((s) => s.eq);
  const customEq = useSettings((s) => s.customEqPresets);
  const sleepEnds = useSleep((s) => s.endsAt);
  const sleepAlbum = useSleep((s) => s.afterAlbum);
  const [spotifyResults, setSpotifyResults] = useState<SpotifyPaletteResults | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const keyNav = useRef(false);

  const picker = pickerId ? getPicker(pickerId) : undefined;

  const enterPicker = (p: PalettePicker) => {
    p.onOpen?.();
    setPickerId(p.id);
    setQ('');
    const opts = p.options();
    const curIdx = opts.findIndex((o) => o.active);
    setActive(curIdx >= 0 ? curIdx : 0);
    listRef.current?.scrollTo(0, 0);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const exitPicker = () => {
    setPickerId(null);
    setQ('');
    setActive(0);
    listRef.current?.scrollTo(0, 0);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const pickerItems = useMemo(
    () => (picker ? buildPickerItems(picker, q) : null),
    [picker, q, audioDevices, audioDeviceList, audioSettings, hpSettings, eqState, customEq, sleepEnds, sleepAlbum, t],
  );
  const groups = useMemo(
    () => (pickerItems ? [] : buildGroups(q, spotifyOn && spotifyResults?.query === q ? spotifyResults.items : [], enterPicker)),
    [pickerItems, q, version, plList, spotifyOn, spotifyResults, t],
  );
  const flat = useMemo(() => pickerItems ?? groups.flatMap((g) => g.items), [pickerItems, groups]);
  const sel = Math.min(active, Math.max(0, flat.length - 1));

  useEffect(() => {
    if (!keyNav.current) return;
    keyNav.current = false;
    listRef.current?.querySelector<HTMLElement>(`[data-i="${sel}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (picker && ((e.key === 'Backspace' && !q) || e.key === 'Escape')) {
      e.preventDefault(); e.stopPropagation();
      exitPicker();
      return;
    }
    const n = flat.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); e.stopPropagation();
      if (!n) return;
      keyNav.current = true;
      setActive((sel + (e.key === 'ArrowDown' ? 1 : -1) + n) % n);
    } else if (e.key === 'PageDown' || e.key === 'PageUp') {
      e.preventDefault(); e.stopPropagation(); if (!n) return; keyNav.current = true;
      setActive(e.key === 'PageDown' ? Math.min(n - 1, sel + 6) : Math.max(0, sel - 6));
    } else if ((e.key === 'Home' || e.key === 'End') && (e.ctrlKey || e.metaKey)) {
      // Plain Home / End move the caret in the query; with Ctrl they jump to the first / last result.
      e.preventDefault(); e.stopPropagation(); if (!n) return; keyNav.current = true;
      setActive(e.key === 'Home' ? 0 : n - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault(); e.stopPropagation();
      flat[sel]?.run({ shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey });
    }
  };

  let i = 0;
  return (
    <OverlayFrame align="top" width={640} className="pal" label={t('overlays.palette.label')}>
      {spotifyOn && !picker && <Suspense fallback={null}><SpotifyPaletteSource query={q} onResults={setSpotifyResults} /></Suspense>}
      <div className="pal-head">
        <Icon name={picker ? picker.icon : 'search'} size={18} style={{ color: 'var(--mu)' }} />
        {picker && (
          <button type="button" className="pal-pill" onClick={exitPicker} title={t('overlays.palette.pickerBack')}>
            <Icon name="chevronLeft" size={12} />
            <span>{picker.title()}</span>
          </button>
        )}
        <input
          ref={inputRef} data-autofocus className="pal-input" value={q} spellCheck={false} autoComplete="off"
          placeholder={picker ? t('overlays.palette.pickerPlaceholder') : t('overlays.palette.placeholder')}
          onChange={(e) => { setQ(e.target.value); setActive(0); listRef.current?.scrollTo(0, 0); }}
          onKeyDown={onKey}
          aria-controls="pal-list" aria-activedescendant={flat[sel] ? `pal-${sel}` : undefined}
        />
        <span className="kbd">Esc</span>
      </div>
      <div className="pal-list" id="pal-list" role="listbox" ref={listRef}>
        {pickerItems ? (
          pickerItems.map((it) => {
            const idx = i++;
            return <Row key={it.key} item={it} query={q} idx={idx} active={idx === sel} onHover={setActive} />;
          })
        ) : groups.map((g) => (
          <div key={g.id} role="group" aria-label={t(GROUP_LABEL[g.id])}>
            <div className="pal-group label">{t(GROUP_LABEL[g.id])}</div>
            {g.items.map((it) => {
              const idx = i++;
              return <Row key={it.key} item={it} query={q} idx={idx} active={idx === sel} onHover={setActive} />;
            })}
          </div>
        ))}
        {q.trim() && !flat.length && <div className="pal-empty">
          {t('overlays.palette.empty', { q: q.trim() })}
          {!picker && <div className="pal-empty-hint">{t('overlays.palette.emptyHint')}</div>}
        </div>}
      </div>
      <div className="pal-foot mono">
        {picker ? (
          <><span>{t('overlays.palette.footNav')}</span><span>{t('overlays.palette.footPick')}</span><span>{t('overlays.palette.footBack')}</span></>
        ) : (
          <><span>{t('overlays.palette.footNav')}</span><span>{t('overlays.palette.footOpen')}</span><span>{t('overlays.palette.footPlay')}</span><span>{t('overlays.palette.footQueue')}</span><span>{t('overlays.palette.footClose')}</span></>
        )}
      </div>
    </OverlayFrame>
  );
}

const Match = memo(function Match({ text, query }: { text: string; query: string }) {
  const ranges = matchRanges(text, query);
  if (!ranges.length) return text;
  let end = 0;
  const parts = [];
  for (const [from, to] of ranges) {
    parts.push(text.slice(end, from), <mark key={from}>{text.slice(from, to)}</mark>);
    end = to;
  }
  return <>{parts}{text.slice(end)}</>;
});

const Row = memo(function Row({ item, query, idx, active, onHover }: { item: Item; query: string; idx: number; active: boolean; onHover: (i: number) => void }) {
  const th = item.thumb;
  return (
    <div
      id={`pal-${idx}`} data-i={idx} role="option" aria-selected={active}
      className={`pal-row ${active ? 'on' : ''}`}
      onMouseMove={() => { if (!active) onHover(idx); }}
      onClick={(e) => item.run({ shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey })}
    >
      {th.kind === 'cover' ? <Cover coverKey={th.coverKey} size={30} artist={th.artist} album={th.album} className="pal-thumb" />
        : th.kind === 'icon' ? <span className="pal-thumb pal-glyph"><Icon name={th.icon} size={15} /></span>
          : <span className="pal-thumb pal-glyph display">{th.text}</span>}
      <div className="pal-text">
        <div className="pal-primary ellipsis" title={item.primary}><Match text={item.primary} query={query} /></div>
        <div className="pal-secondary ellipsis" title={item.secondary}><Match text={item.secondary} query={query} /></div>
      </div>
      {item.right && <span className="pal-right mono">{item.right}</span>}
    </div>
  );
});
