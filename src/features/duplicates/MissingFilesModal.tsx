/**
 * «Потерянные файлы» (overlay 'missing'): tracks whose file was not found at the last scan
 * (`Track.missing` — kept because they are in playlists or carry play counts / ♥).
 * «Найти заново» = incremental rescan (a file that came back, or was moved inside the library,
 * revives with its id, stats and playlists). «Убрать из библиотеки» forgets the database rows —
 * there is no file to touch. Virtualized fixed-height rows.
 */
import { memo, useMemo, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { api } from '@/api';
import type { Track, TrackId } from '@/api/types';
import { Icon } from '@/components/Icon';
import { CloseButton, OverlayFrame } from '@/features/overlays/shared';
import { plural, tracksDone } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { usePlaylists } from '@/store/playlists';
import { toast } from '@/store/ui';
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
  const version = useLibrary((s) => s.version);
  const scanning = useLibrary((s) => s.scan.phase !== 'idle' && s.scan.phase !== 'done');
  const playlists = usePlaylists((s) => s.list);
  const list = useMemo(missingTracks, [version]);
  const usage = useMemo(() => playlistUsage(playlists), [playlists]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const v = useVirtualizer({ count: list.length, getScrollElement: () => scrollRef.current, estimateSize: () => ROW_H, overscan: 8 });
  const rescan = () => { void api.rescan(false); toast('Ищу файлы заново…'); };

  return (
    <OverlayFrame align="center" width={760} className="dup" label="Потерянные файлы">
      <div className="ov-head">
        <div className="ov-title display">Потерянные файлы</div>
        <div className="ov-head-actions">
          <button className="btn btn-sm" disabled={scanning} title="Обновить библиотеку: вернувшиеся и перемещённые файлы найдутся сами" onClick={rescan}>{scanning ? 'Сканирую…' : 'Найти заново'}</button>
          <button className="btn btn-sm" disabled={!list.length} title="Убрать записи обо всех потерянных файлах из библиотеки и плейлистов" onClick={() => void removeMissing(list.map((t) => t.id), true)}>Убрать все из библиотеки</button>
          <CloseButton />
        </div>
      </div>
      <div className="dup-body" ref={scrollRef}>
        {!list.length ? (
          <div className="dup-empty">
            <div className="dup-empty-t display">Все файлы на месте</div>
            <div>Потерянных треков нет. Если файл исчезнет с диска, а трек останется в плейлисте или в статистике — он появится здесь.</div>
          </div>
        ) : (
          <div style={{ height: v.getTotalSize(), position: 'relative' }}>
            {v.getVirtualItems().map((it) => <Row key={list[it.index].id} t={list[it.index]} top={it.start} used={usage.get(list[it.index].id) ?? 0} />)}
          </div>
        )}
      </div>
      <div className="ov-foot">
        <span>{list.length ? `${tracksDone(list.length, 'не найден', 'не найдено')} на диске` : ' '}</span>
        <span>«Убрать» стирает только запись в библиотеке — файлы не трогаются</span>
      </div>
    </OverlayFrame>
  );
}

const Row = memo(function Row({ t, top, used }: { t: Track; top: number; used: number }) {
  const facts = [
    used ? `в ${used} ${plural(used, ['плейлисте', 'плейлистах', 'плейлистах'])}` : null,
    t.playCount ? `${t.playCount} ${plural(t.playCount, ['прослушивание', 'прослушивания', 'прослушиваний'])}` : null,
    t.loved ? '♥' : null,
  ].filter(Boolean).join(' · ');
  const remove = (id: TrackId) => void removeMissing([id], false);
  return (
    <div className="miss-row" style={{ transform: `translateY(${top}px)`, height: ROW_H }}>
      <span className="dup-main">
        <span className="ellipsis miss-title">{t.artist ? `${t.artist} — ` : ''}{t.title}</span>
        <span className="ellipsis mono dup-path" title={t.path}>{t.path}</span>
      </span>
      <span className="mono dup-meta"><span>{facts || 'только в библиотеке'}</span></span>
      <button className="icon-btn dup-reveal" title="Открыть папку, где был файл" aria-label="Открыть папку" onClick={() => void api.revealInExplorer(t.path)}><Icon name="folder" size={15} /></button>
      <button className="btn btn-sm" title="Убрать запись из библиотеки и плейлистов" onClick={() => remove(t.id)}>Убрать</button>
    </div>
  );
});
