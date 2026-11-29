/**
 * Empty-library states, shared by the library view and the track table (DESIGN_BRIEF §8):
 *   - scanning   → «Сканирую библиотеку» + progress;
 *   - no roots   → first run: «Выберите папку с музыкой» + button (native folder picker);
 *   - roots set but nothing found → hint + «Добавить папку» / «Пересканировать».
 */
import { addLibraryFolder } from '@/actions';
import { Icon } from '@/components/Icon';
import { LanguageSelect } from '@/components/LanguageSelect';
import { rescanLibrary } from '@/features/header/scanFeedback';
import { useT, type Key } from '@/i18n';
import { useLibrary } from '@/store/library';
import '@/features/playlist/playlist.css';
import './library.css';

const scanning = (phase: string) => phase === 'walking' || phase === 'reading' || phase === 'covers';
const PHASE = { walking: 'library.empty.phaseWalking', reading: 'library.empty.phaseReading', covers: 'library.empty.phaseCovers' } satisfies Record<string, Key>;

/** True when the library has no tracks (render <LibraryEmpty/> instead of empty lists). */
export const useLibraryIsEmpty = () => useLibrary((s) => s.loaded && s.tracks.size === 0);

export function LibraryEmpty() {
  const t = useT();
  const roots = useLibrary((s) => s.roots);
  const phase = useLibrary((s) => s.scan.phase);
  const done = useLibrary((s) => s.scan.done);
  const total = useLibrary((s) => s.scan.total);
  const path = useLibrary((s) => s.scan.currentPath);

  if (scanning(phase)) {
    const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
    return (
      <div className="lib-empty" role="status">
        <div className="tt-empty-t">{t('library.empty.scanning')}</div>
        <div className="lib-empty-bar"><i style={{ width: `${pct}%` }} /></div>
        <div className="lib-empty-n mono">{(() => { const ph = t(PHASE[phase as keyof typeof PHASE]); return total ? t('library.empty.progressOf', { phase: ph, done, total }) : t('library.empty.progress', { phase: ph, done }); })()}</div>
        {path && <div className="lib-empty-path mono ellipsis" title={path}>{path}</div>}
      </div>
    );
  }
  if (!roots.length) {
    return (
      <div className="lib-empty">
        <span className="lib-empty-ico"><Icon name="folder" size={26} /></span>
        <div className="tt-empty-t">{t('library.empty.chooseTitle')}</div>
        <div className="tt-empty-s">{t('library.empty.chooseText')}</div>
        <button className="btn btn-primary tt-empty-b" onClick={() => void addLibraryFolder()}><Icon name="folder" size={15} />{t('library.empty.chooseButton')}</button>
        <div className="tt-empty-s">{t('library.empty.chooseDrop')}</div>
        <div className="lib-empty-lang"><span>{t('common.lang.label')}</span><LanguageSelect compact /></div>
      </div>
    );
  }
  return (
    <div className="lib-empty">
      <div className="tt-empty-t">{t('library.empty.notFound')}</div>
      <div className="tt-empty-s">{t('library.empty.notFoundText', { n: roots.length === 1 ? 1 : 2, list: roots.map((r) => t('library.empty.quoted', { s: r })).join(', ') })}</div>
      <div className="lib-empty-actions">
        <button className="btn btn-sm tt-empty-b" onClick={() => void addLibraryFolder()}>{t('library.empty.addFolder')}</button>
        <button className="btn btn-sm tt-empty-b" onClick={() => void rescanLibrary(false)}>{t('library.empty.rescan')}</button>
      </div>
    </div>
  );
}
