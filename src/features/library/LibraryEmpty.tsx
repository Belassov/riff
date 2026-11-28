/**
 * Empty-library states, shared by the library view and the track table (DESIGN_BRIEF §8):
 *   - scanning   → «Сканирую библиотеку» + progress;
 *   - no roots   → first run: «Выберите папку с музыкой» + button (native folder picker);
 *   - roots set but nothing found → hint + «Добавить папку» / «Пересканировать».
 */
import { api } from '@/api';
import { addLibraryFolder } from '@/actions';
import { Icon } from '@/components/Icon';
import { useLibrary } from '@/store/library';
import '@/features/playlist/playlist.css';
import './library.css';

const scanning = (phase: string) => phase === 'walking' || phase === 'reading' || phase === 'covers';
const PHASE: Record<string, string> = { walking: 'Поиск файлов', reading: 'Чтение тегов', covers: 'Обложки' };

/** True when the library has no tracks (render <LibraryEmpty/> instead of empty lists). */
export const useLibraryIsEmpty = () => useLibrary((s) => s.loaded && s.tracks.size === 0);

export function LibraryEmpty() {
  const roots = useLibrary((s) => s.roots);
  const phase = useLibrary((s) => s.scan.phase);
  const done = useLibrary((s) => s.scan.done);
  const total = useLibrary((s) => s.scan.total);
  const path = useLibrary((s) => s.scan.currentPath);

  if (scanning(phase)) {
    const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
    return (
      <div className="lib-empty" role="status">
        <div className="tt-empty-t">Сканирую библиотеку</div>
        <div className="lib-empty-bar"><i style={{ width: `${pct}%` }} /></div>
        <div className="lib-empty-n mono">{PHASE[phase]} · {done.toLocaleString('ru-RU')}{total ? ` из ${total.toLocaleString('ru-RU')}` : ''}</div>
        {path && <div className="lib-empty-path mono ellipsis" title={path}>{path}</div>}
      </div>
    );
  }
  if (!roots.length) {
    return (
      <div className="lib-empty">
        <span className="lib-empty-ico"><Icon name="folder" size={26} /></span>
        <div className="tt-empty-t">Выберите папку с музыкой</div>
        <div className="tt-empty-s">Riff проиндексирует её и будет следить за изменениями. Файлы на диске не меняются.</div>
        <button className="btn btn-primary tt-empty-b" onClick={() => void addLibraryFolder()}><Icon name="folder" size={15} />Выбрать папку</button>
      </div>
    );
  }
  return (
    <div className="lib-empty">
      <div className="tt-empty-t">Музыка не найдена</div>
      <div className="tt-empty-s">В {roots.length === 1 ? 'папке' : 'папках'} {roots.map((r) => `«${r}»`).join(', ')} нет поддерживаемых аудиофайлов.</div>
      <div className="lib-empty-actions">
        <button className="btn btn-sm tt-empty-b" onClick={() => void addLibraryFolder()}>Добавить папку</button>
        <button className="btn btn-sm tt-empty-b" onClick={() => void api.rescan(false)}>Пересканировать</button>
      </div>
    </div>
  );
}
