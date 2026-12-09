/**
 * «Дубликаты» (overlay 'duplicates'): groups of tracks that are the same recording — computed by the
 * backend (`api.findDuplicates`: normalized artist + title, duration within 2 s; optionally the same
 * album) — with format / bitrate / size / path so it is obvious which copy is better (best first).
 * Actions: «Показать в Проводнике» per copy, «Убрать худшие из плейлистов» per group or for all
 * (playlist membership only, undoable). Files are never deleted or modified.
 * The group list is virtualized (group height is known: head + rows).
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { api } from '@/api';
import type { DuplicateGroup, Track, TrackId } from '@/api/types';
import { Icon } from '@/components/Icon';
import { CloseButton, OverlayFrame, Switch } from '@/features/overlays/shared';
import { fmtNum, t, useT } from '@/i18n';
import { formatBadge, formatTime } from '@/lib/format';
import { latestRequest } from '@/lib/latestRequest';
import { matchesTokens, normalize, queryTokens } from '@/lib/search';
import { useLibrary } from '@/store/library';
import { usePlaylists } from '@/store/playlists';
import { usePlayer } from '@/store/player';
import { planSwap, playlistUsage, swapWorseInPlaylists } from './actions';
import './duplicates.css';

const HEAD_H = 40, ROW_H = 44, GAP = 10;
/** Remembered while the app runs. */
let sameAlbumPref = false;
type DupSort = 'default' | 'waste' | 'copies';

const fixed = (v: number, d: number) => fmtNum(v, { minimumFractionDigits: d, maximumFractionDigits: d });
export const formatSize = (bytes: number) => (bytes <= 0 ? '' : bytes >= 1 << 30 ? t('dupes.size.gb', { v: fixed(bytes / (1 << 30), 2) }) : t('common.unit.mb', { v: fixed(bytes / (1 << 20), bytes >= 100 << 20 ? 0 : 1) }));

export function DuplicatesModal() {
  const t = useT();
  const [sameAlbum, setSameAlbum] = useState(sameAlbumPref);
  const [filterText, setFilterText] = useState('');
  const [onlyUsed, setOnlyUsed] = useState(false);
  const [onlyDiffFmt, setOnlyDiffFmt] = useState(false);
  const [sortBy, setSortBy] = useState<DupSort>('default');
  const [result, setResult] = useState<{ groups: DuplicateGroup[]; current: () => boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const version = useLibrary((s) => s.version);
  const playlists = usePlaylists((s) => s.list);
  const scrollRef = useRef<HTMLDivElement>(null);
  const request = useMemo(latestRequest, []);

  useLayoutEffect(() => {
    const latest = request.start();
    const current = () => latest() && version === useLibrary.getState().version;
    setLoading(true);
    setError(null);
    void api.findDuplicates(sameAlbum).then((groups) => {
      if (current()) { setResult({ groups, current }); setLoading(false); }
    }, (e) => {
      if (current()) { setError(String(e)); setLoading(false); }
    });
    return () => request.invalidate();
  }, [sameAlbum, version, attempt, request]);

  const failed = error !== null;
  const groups = failed ? null : result?.groups ?? null;
  const stale = loading && groups !== null;
  const canUse = !loading && !failed && !!result;

  const usage = useMemo(() => playlistUsage(playlists), [playlists]);
  const shownGroups = useMemo(() => {
    if (!groups) return null;
    const tracksMap = useLibrary.getState().tracks;
    const toks = queryTokens(filterText);
    let list = groups.filter((g) => {
      if (onlyUsed && !g.tracks.slice(1).some((x) => (usage.get(x.id) ?? 0) > 0)) return false;
      if (onlyDiffFmt) {
        const b0 = tracksMap.get(g.tracks[0]?.id ?? -1);
        const f0 = b0 ? formatBadge(b0) : '';
        if (g.tracks.every((x) => { const tk = tracksMap.get(x.id); return !tk || formatBadge(tk) === f0; })) return false;
      }
      if (toks.length) {
        const hay = g.tracks.map((x) => {
          const tk = tracksMap.get(x.id);
          return tk ? `${tk.artist} ${tk.title} ${tk.album} ${tk.path}` : '';
        }).join(' ');
        if (!matchesTokens(normalize(hay), toks)) return false;
      }
      return true;
    });
    if (sortBy === 'waste') {
      const waste = (g: DuplicateGroup) => g.tracks.slice(1).reduce((s, x) => s + x.fileSize, 0);
      list = [...list].sort((a, b) => waste(b) - waste(a));
    } else if (sortBy === 'copies') {
      list = [...list].sort((a, b) => b.tracks.length - a.tracks.length);
    }
    return list;
  }, [groups, filterText, onlyUsed, onlyDiffFmt, sortBy, usage, version]);

  const pending = useMemo(() => (shownGroups ? planSwap(shownGroups, playlists).reduce((a, p) => a + p.replaced, 0) : 0), [shownGroups, playlists]);
  const summary = useMemo(() => {
    let copies = 0, bytes = 0;
    for (const g of shownGroups ?? []) for (const t of g.tracks.slice(1)) { copies++; bytes += t.fileSize; }
    return { copies, bytes };
  }, [shownGroups]);

  const v = useVirtualizer({
    count: shownGroups?.length ?? 0, getScrollElement: () => scrollRef.current, overscan: 6, gap: GAP, paddingStart: 14, paddingEnd: 16,
    estimateSize: (i) => HEAD_H + (shownGroups?.[i]?.tracks.length ?? 2) * ROW_H,
  });
  useEffect(() => { v.measure(); scrollRef.current?.scrollTo({ top: 0 }); }, [shownGroups, v]);

  const count = shownGroups?.length ?? 0;
  const totalCount = groups?.length ?? 0;
  const nextSort = (): DupSort => (sortBy === 'default' ? 'waste' : sortBy === 'waste' ? 'copies' : 'default');
  const sortLabel = sortBy === 'default' ? t('dupes.sort.default') : sortBy === 'waste' ? t('dupes.sort.waste') : t('dupes.sort.copies');
  return (
    <OverlayFrame align="center" width={860} className="dup" label={t('dupes.title')}>
      <div className="ov-head">
        <div className="ov-title display">{t('dupes.title')}</div>
        <label className="dup-opt" title={t('dupes.sameAlbumHint')}>
          <Switch on={sameAlbum} onChange={(on) => { request.invalidate(); sameAlbumPref = on; setSameAlbum(on); }} label={t('dupes.sameAlbum')} />
          <span>{t('dupes.sameAlbum')}</span>
        </label>
        <div className="ov-head-actions">
          <button className="btn btn-sm" disabled={!canUse || !pending} title={t('dupes.swapAllHint')}
            onClick={() => shownGroups && result && void swapWorseInPlaylists(shownGroups, true, result.current)}>{t('dupes.swapAll')}</button>
          <CloseButton />
        </div>
      </div>
      {totalCount > 0 && (
        <div className="dup-bar">
          <label className="field dup-search">
            <Icon name="filter" size={13} />
            <input value={filterText} placeholder={t('dupes.filterPlaceholder')} spellCheck={false}
              onChange={(e) => setFilterText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape' && filterText) { e.preventDefault(); e.stopPropagation(); setFilterText(''); } }} />
            {filterText && <button type="button" className="pl-filter-x" title={t('library.clear')} onClick={() => setFilterText('')}><Icon name="close" size={12} /></button>}
          </label>
          <button type="button" className={onlyUsed ? 'btn btn-sm dup-chip on' : 'btn btn-sm dup-chip'} aria-pressed={onlyUsed}
            onClick={() => setOnlyUsed((x) => !x)}>{t('dupes.filterInPlaylists')}</button>
          <button type="button" className={onlyDiffFmt ? 'btn btn-sm dup-chip on' : 'btn btn-sm dup-chip'} aria-pressed={onlyDiffFmt}
            onClick={() => setOnlyDiffFmt((x) => !x)}>{t('dupes.filterDiffFormat')}</button>
          <button type="button" className="btn btn-sm dup-sort" onClick={() => setSortBy(nextSort())}>{sortLabel}</button>
        </div>
      )}
      {stale && <div className="dup-stale-note" role="status">{t('dupes.stale')}</div>}
      <div className="dup-body" ref={scrollRef}>
        {failed ? <div className="dup-empty" role="alert">{t('dupes.failed')} <span className="mono">{error}</span><button className="btn btn-sm" onClick={() => setAttempt((n) => n + 1)}>{t('common.action.retry')}</button></div>
          : !shownGroups || !result ? <div className="dup-empty">{t('dupes.searching')}</div>
          : !count ? stale ? null : (
            <div className="dup-empty">
              <div className="dup-empty-t display">{totalCount ? t('playlist.table.notFound') : t('dupes.none')}</div>
              <div>{totalCount ? t('dupes.noneFiltered') : sameAlbum ? t('dupes.noneAlbum') : t('dupes.noneLibrary')}</div>
            </div>
          ) : (
            <div className={stale ? 'dup-stale' : undefined} style={{ height: v.getTotalSize(), position: 'relative' }}>
              {v.getVirtualItems().map((it) => <Group key={it.key} group={shownGroups[it.index]} top={it.start} usage={usage} enabled={canUse} current={result.current} />)}
            </div>
          )}
      </div>
      <div className="ov-foot">
        <span>{groups ? `${t('dupes.groups', { n: count })} · ${t('dupes.extraCopies', { n: summary.copies })}${summary.bytes ? ` · ${formatSize(summary.bytes)}` : ''}` : ' '}</span>
        <span>{t('dupes.footNote')}</span>
      </div>
    </OverlayFrame>
  );
}

const Group = memo(function Group({ group, top, usage, enabled, current }: { group: DuplicateGroup; top: number; usage: Map<TrackId, number>; enabled: boolean; current: () => boolean }) {
  const t = useT();
  const version = useLibrary((s) => s.version);
  const playingId = usePlayer((s) => (s.status === 'playing' ? s.trackId : null));
  const tracks = useMemo(() => { const m = useLibrary.getState().tracks; return group.tracks.map((x) => ({ t: m.get(x.id), size: x.fileSize })).filter((x): x is { t: Track; size: number } => !!x.t); }, [group, version]);
  const worseUsed = tracks.slice(1).some((x) => (usage.get(x.t.id) ?? 0) > 0);
  const first = tracks[0]?.t;
  // Why the first copy wins (the backend ranks by quality, then size): nothing when the copies are identical in both.
  const badges = tracks.map((x) => formatBadge(x.t));
  const sameBadge = badges.every((b) => b === badges[0]);
  const why = !sameBadge ? t('dupes.why.quality') : tracks.length > 1 && tracks[0].size > tracks[1].size ? t('dupes.why.size') : null;
  if (!first) return null;
  const preview = (tk: Track) => {
    if (usePlayer.getState().trackId === tk.id && usePlayer.getState().status === 'playing') { void api.pause(); return; }
    void api.playContext({ sourceId: `dup:${tk.id}`, sourceName: tk.title, trackIds: [tk.id], index: 0 });
  };
  return (
    <div className={sameBadge ? 'dup-group dup-same' : 'dup-group'} style={{ transform: `translateY(${top}px)` }}>
      <div className="dup-group-head">
        <span className="ellipsis dup-group-title">{first.artist} — {first.title}</span>
        {sameBadge && <span className="badge dup-badge">{badges[0]}</span>}
        <span className="mono dup-group-n">{t('dupes.copies', { n: tracks.length })}</span>
        {/* only where there is something to do: a worse copy of this recording sits in a playlist */}
        {worseUsed && (
          <button className="btn btn-sm dup-swap" title={t('dupes.swapGroupHint')} disabled={!enabled}
            onClick={() => void swapWorseInPlaylists([group], false, current)}>{t('dupes.swapGroup')}</button>
        )}
      </div>
      {tracks.map(({ t: tk, size }, i) => {
        const used = usage.get(tk.id) ?? 0;
        const isPlaying = playingId === tk.id;
        return (
          <div key={tk.id} className={i === 0 ? 'dup-row best' : 'dup-row'}>
            <span className="dup-mark mono" title={i === 0 ? t('dupes.bestHint') : undefined}>{i === 0 ? t('dupes.best') : ''}{i === 0 && why && <span className="dup-why">{why}</span>}</span>
            {!sameBadge && <span className="badge dup-badge">{badges[i]}</span>}
            <span className="dup-main">
              <span className="ellipsis dup-album">{tk.album || '—'}{tk.year ? ` · ${tk.year}` : ''}</span>
              <span className="ellipsis mono dup-path" title={tk.path}>{tk.path}</span>
            </span>
            <span className="mono dup-meta">
              <span>{formatTime(tk.duration)}{size ? ` · ${formatSize(size)}` : ''}</span>
              <span className="dup-meta-2">{[tk.bitrate ? t('common.unit.kbps', { v: String(tk.bitrate) }) : '', used ? t('dupes.inPlaylists', { n: used }) : ''].filter(Boolean).join(' · ')}</span>
            </span>
            <button className={isPlaying ? 'icon-btn dup-play on' : 'icon-btn dup-play'} title={isPlaying ? t('player.controls.pause') : t('common.action.play')}
              aria-label={isPlaying ? t('player.controls.pause') : t('common.action.play')} disabled={!enabled}
              onClick={() => preview(tk)}><Icon name={isPlaying ? 'pause' : 'playSmall'} size={13} /></button>
            <button className="icon-btn dup-reveal" title={t('dupes.reveal')} aria-label={t('dupes.reveal')} disabled={!enabled} onClick={() => { if (current()) void api.revealInExplorer(tk.path); }}><Icon name="folder" size={15} /></button>
          </div>
        );
      })}
    </div>
  );
});
