/**
 * «Дубликаты» (overlay 'duplicates'): groups of tracks that are the same recording — computed by the
 * backend (`api.findDuplicates`: normalized artist + title, duration within 2 s; optionally the same
 * album) — with format / bitrate / size / path so it is obvious which copy is better (best first).
 * Actions: «Показать в Проводнике» per copy, «Убрать худшие из плейлистов» per group or for all
 * (playlist membership only, undoable). Files are never deleted or modified.
 * The group list is virtualized (group height is known: head + rows).
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { api } from '@/api';
import type { DuplicateGroup, Track, TrackId } from '@/api/types';
import { Icon } from '@/components/Icon';
import { CloseButton, OverlayFrame, Switch } from '@/features/overlays/shared';
import { formatBadge, formatTime, plural } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { usePlaylists } from '@/store/playlists';
import { planSwap, playlistUsage, swapWorseInPlaylists } from './actions';
import './duplicates.css';

const HEAD_H = 40, ROW_H = 44, GAP = 10;
/** Remembered while the app runs. */
let sameAlbumPref = false;

export const formatSize = (bytes: number) => (bytes <= 0 ? '' : bytes >= 1 << 30 ? `${(bytes / (1 << 30)).toFixed(2)} ГБ` : `${(bytes / (1 << 20)).toFixed(bytes >= 100 << 20 ? 0 : 1)} МБ`);

export function DuplicatesModal() {
  const [sameAlbum, setSameAlbum] = useState(sameAlbumPref);
  const [groups, setGroups] = useState<DuplicateGroup[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const version = useLibrary((s) => s.version);
  const playlists = usePlaylists((s) => s.list);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    api.findDuplicates(sameAlbum).then((g) => { if (live) { setGroups(g); setError(null); } }, (e) => { if (live) setError(String(e)); });
    return () => { live = false; };
  }, [sameAlbum, version]);

  const usage = useMemo(() => playlistUsage(playlists), [playlists]);
  const pending = useMemo(() => (groups ? planSwap(groups, playlists).reduce((a, p) => a + p.replaced, 0) : 0), [groups, playlists]);
  const summary = useMemo(() => {
    let copies = 0, bytes = 0;
    for (const g of groups ?? []) for (const t of g.tracks.slice(1)) { copies++; bytes += t.fileSize; }
    return { copies, bytes };
  }, [groups]);

  const v = useVirtualizer({
    count: groups?.length ?? 0, getScrollElement: () => scrollRef.current, overscan: 6, gap: GAP, paddingStart: 14, paddingEnd: 16,
    estimateSize: (i) => HEAD_H + (groups?.[i]?.tracks.length ?? 2) * ROW_H,
  });
  useEffect(() => { v.measure(); scrollRef.current?.scrollTo({ top: 0 }); }, [groups, v]);

  const count = groups?.length ?? 0;
  return (
    <OverlayFrame align="center" width={860} className="dup" label="Дубликаты">
      <div className="ov-head">
        <div className="ov-title display">Дубликаты</div>
        <label className="dup-opt" title="Считать дубликатами только копии внутри одного альбома (иначе — и альбом + сборник)">
          <Switch on={sameAlbum} onChange={(on) => { sameAlbumPref = on; setSameAlbum(on); }} label="Только в одном альбоме" />
          <span>Только в одном альбоме</span>
        </label>
        <div className="ov-head-actions">
          <button className="btn btn-sm" disabled={!pending} title="Во всех плейлистах заменить худшие копии лучшими. Файлы не изменяются; отмена — Ctrl+Z"
            onClick={() => groups && void swapWorseInPlaylists(groups, true)}>Убрать худшие из плейлистов</button>
          <CloseButton />
        </div>
      </div>
      <div className="dup-body" ref={scrollRef}>
        {error ? <div className="dup-empty">Не удалось найти дубликаты: <span className="mono">{error}</span></div>
          : !groups ? <div className="dup-empty">Ищу одинаковые записи…</div>
          : !count ? (
            <div className="dup-empty">
              <div className="dup-empty-t display">Дубликатов нет</div>
              <div>{sameAlbum ? 'Внутри альбомов повторов не найдено. Выключите «Только в одном альбоме», чтобы сравнить и разные издания.' : 'Одинаковых записей (исполнитель + название, длительность ±2 с) в библиотеке не найдено.'}</div>
            </div>
          ) : (
            <div style={{ height: v.getTotalSize(), position: 'relative' }}>
              {v.getVirtualItems().map((it) => <Group key={it.key} group={groups[it.index]} top={it.start} usage={usage} />)}
            </div>
          )}
      </div>
      <div className="ov-foot">
        <span>{groups ? `${count.toLocaleString('ru-RU')} ${plural(count, ['группа', 'группы', 'групп'])} · ${summary.copies.toLocaleString('ru-RU')} ${plural(summary.copies, ['лишняя копия', 'лишние копии', 'лишних копий'])}${summary.bytes ? ` · ${formatSize(summary.bytes)}` : ''}` : ' '}</span>
        <span>Riff не удаляет и не изменяет файлы — только показывает их и правит плейлисты</span>
      </div>
    </OverlayFrame>
  );
}

const Group = memo(function Group({ group, top, usage }: { group: DuplicateGroup; top: number; usage: Map<TrackId, number> }) {
  const version = useLibrary((s) => s.version);
  const tracks = useMemo(() => { const m = useLibrary.getState().tracks; return group.tracks.map((x) => ({ t: m.get(x.id), size: x.fileSize })).filter((x): x is { t: Track; size: number } => !!x.t); }, [group, version]);
  const worseUsed = tracks.slice(1).some((x) => (usage.get(x.t.id) ?? 0) > 0);
  const first = tracks[0]?.t;
  if (!first) return null;
  return (
    <div className="dup-group" style={{ transform: `translateY(${top}px)` }}>
      <div className="dup-group-head">
        <span className="ellipsis dup-group-title">{first.artist} — {first.title}</span>
        <span className="mono dup-group-n">{tracks.length} {plural(tracks.length, ['копия', 'копии', 'копий'])}</span>
        {/* only where there is something to do: a worse copy of this recording sits in a playlist */}
        {worseUsed && (
          <button className="btn btn-sm dup-swap" title="В плейлистах заменить худшие копии этой записи лучшей. Файлы не изменяются; отмена — Ctrl+Z"
            onClick={() => void swapWorseInPlaylists([group], false)}>Убрать худшие из плейлистов</button>
        )}
      </div>
      {tracks.map(({ t, size }, i) => {
        const used = usage.get(t.id) ?? 0;
        return (
          <div key={t.id} className={i === 0 ? 'dup-row best' : 'dup-row'}>
            <span className="dup-mark mono" title={i === 0 ? 'Лучшая копия: lossless важнее lossy, затем разрядность / частота, затем битрейт' : undefined}>{i === 0 ? 'лучше' : ''}</span>
            <span className="badge dup-badge">{formatBadge(t)}</span>
            <span className="dup-main">
              <span className="ellipsis dup-album">{t.album || '—'}{t.year ? ` · ${t.year}` : ''}</span>
              <span className="ellipsis mono dup-path" title={t.path}>{t.path}</span>
            </span>
            <span className="mono dup-meta">
              <span>{formatTime(t.duration)}{size ? ` · ${formatSize(size)}` : ''}</span>
              <span className="dup-meta-2">{[t.bitrate ? `${t.bitrate} кбит/с` : '', used ? `в ${used} ${plural(used, ['плейлисте', 'плейлистах', 'плейлистах'])}` : ''].filter(Boolean).join(' · ')}</span>
            </span>
            <button className="icon-btn dup-reveal" title="Показать в Проводнике" aria-label="Показать в Проводнике" onClick={() => void api.revealInExplorer(t.path)}><Icon name="folder" size={15} /></button>
          </div>
        );
      })}
    </div>
  );
});
