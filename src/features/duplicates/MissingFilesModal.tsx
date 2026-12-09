/**
 * «Потерянные файлы» (overlay 'missing'): tracks whose file was not found at the last scan
 * (`Track.missing` — kept because they are in playlists or carry play counts / ♥).
 * «Найти заново» = incremental rescan (a file that came back, or was moved inside the library,
 * revives with its id, stats and playlists). «Убрать из библиотеки» forgets the database rows —
 * there is no file to touch. Virtualized fixed-height rows.
 */
import { memo, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { api } from '@/api';
import type { Track, TrackId } from '@/api/types';
import { Icon } from '@/components/Icon';
import { CloseButton, OverlayFrame } from '@/features/overlays/shared';
import { rescanLibrary } from '@/features/header/scanFeedback';
import { useT } from '@/i18n';
import { matchesTokens, normalize, queryTokens } from '@/lib/search';
import { useLibrary } from '@/store/library';
import { usePlaylists } from '@/store/playlists';
import { playlistUsage, removeMissing } from './actions';
import './duplicates.css';

const ROW_H = 52;

/** Missing tracks of the local library (stable order: path). */
export function missingTracks(): Track[] {
  const out: Track[] = [];
  for (const t of useLibrary.getState().tracks.values()) if (t.missing && t.id >= 0) out.push(t);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

export function MissingFilesModal() {
  const t = useT();
  const version = useLibrary((s) => s.version);
  const scanning = useLibrary((s) => s.scan.phase !== 'idle' && s.scan.phase !== 'done');
  const playlists = usePlaylists((s) => s.list);
  const [filterText, setFilterText] = useState('');
  const [sortBy, setSortBy] = useState<'path' | 'importance'>('path');
  const rawList = useMemo(missingTracks, [version]);
  const usage = useMemo(() => playlistUsage(playlists), [playlists]);
  const list = useMemo(() => {
    const toks = queryTokens(filterText);
    const filtered = toks.length
      ? rawList.filter((tr) => matchesTokens(normalize(`${tr.artist} ${tr.title} ${tr.album} ${tr.path}`), toks))
      : rawList;
    if (sortBy === 'path') return filtered;
    return [...filtered].sort((a, b) => {
      const ua = usage.get(a.id) ?? 0, ub = usage.get(b.id) ?? 0;
      return (ub - ua) || (b.playCount - a.playCount) || (Number(b.loved) - Number(a.loved)) || a.path.localeCompare(b.path);
    });
  }, [rawList, filterText, sortBy, usage]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const v = useVirtualizer({ count: list.length, getScrollElement: () => scrollRef.current, estimateSize: () => ROW_H, overscan: 8 });
  const rescan = () => void rescanLibrary(false, 'dupes.missing.rescanning');

  return (
    <OverlayFrame align="center" width={760} className="dup" label={t('dupes.missing.title')}>
      <div className="ov-head">
        <div className="ov-title display">{t('dupes.missing.title')}</div>
        <div className="ov-head-actions">
          <button className="btn btn-sm" disabled={scanning} title={t('dupes.missing.rescanHint')} onClick={rescan}>{scanning ? t('dupes.missing.scanning') : t('dupes.missing.rescan')}</button>
          <button className="btn btn-sm" disabled={!list.length} title={t('dupes.missing.removeAllHint')} onClick={() => void removeMissing(list.map((x) => x.id), true)}>{t('dupes.missing.removeAll')}</button>
          <CloseButton />
        </div>
      </div>
      {rawList.length > 0 && (
        <div className="dup-bar">
          <label className="field dup-search">
            <Icon name="filter" size={13} />
            <input value={filterText} placeholder={t('dupes.missing.filterPlaceholder')} spellCheck={false}
              onChange={(e) => setFilterText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape' && filterText) { e.preventDefault(); e.stopPropagation(); setFilterText(''); } }} />
            {filterText && <button type="button" className="pl-filter-x" title={t('library.clear')} onClick={() => setFilterText('')}><Icon name="close" size={12} /></button>}
          </label>
          <button type="button" className="btn btn-sm dup-sort" onClick={() => setSortBy((s) => (s === 'path' ? 'importance' : 'path'))}>
            {sortBy === 'path' ? t('dupes.missing.sortPath') : t('dupes.missing.sortImportance')}
          </button>
        </div>
      )}
      <div className="dup-body" ref={scrollRef}>
        {!list.length ? (
          <div className="dup-empty">
            <div className="dup-empty-t display">{rawList.length ? t('playlist.table.notFound') : t('dupes.missing.allGood')}</div>
            <div>{rawList.length ? t('dupes.noneFiltered') : t('dupes.missing.emptyHint')}</div>
          </div>
        ) : (
          <div style={{ height: v.getTotalSize(), position: 'relative' }}>
            {v.getVirtualItems().map((it) => <Row key={list[it.index].id} t={list[it.index]} top={it.start} used={usage.get(list[it.index].id) ?? 0} />)}
          </div>
        )}
      </div>
      <div className="ov-foot">
        <span>{list.length ? t('dupes.missing.footer', { n: list.length }) : ' '}</span>
        <span>{t('dupes.missing.footNote')}</span>
      </div>
    </OverlayFrame>
  );
}

const Row = memo(function Row({ t: track, top, used }: { t: Track; top: number; used: number }) {
  const t = useT();
  const tr = track;
  const facts = [
    used ? t('dupes.inPlaylists', { n: used }) : null,
    tr.playCount ? t('dupes.plays', { n: tr.playCount }) : null,
    tr.loved ? '♥' : null,
  ].filter(Boolean).join(' · ');
  const remove = (id: TrackId) => void removeMissing([id], false);
  return (
    <div className="miss-row" style={{ transform: `translateY(${top}px)`, height: ROW_H }}>
      <span className="dup-main">
        <span className="ellipsis miss-title">{tr.artist ? `${tr.artist} — ` : ''}{tr.title}</span>
        <span className="ellipsis mono dup-path" title={tr.path}>{tr.path}</span>
      </span>
      <span className="mono dup-meta"><span>{facts || t('dupes.missing.libraryOnly')}</span></span>
      <button className="icon-btn dup-reveal" title={t('dupes.missing.openFolderHint')} aria-label={t('dupes.missing.openFolder')} onClick={() => void api.revealInExplorer(tr.path)}><Icon name="folder" size={15} /></button>
      <button className="btn btn-sm" title={t('dupes.missing.removeHint')} onClick={() => remove(tr.id)}>{t('common.action.remove')}</button>
    </div>
  );
});
