/**
 * Header, 52 px (DESIGN_BRIEF §3.1): wordmark «RIFF //» · tabs Плейлисты / Библиотека · search button
 * (opens Ctrl+K palette) · icon buttons EQ / Раскладка / Мини-плеер / тема · hotkeys · settings.
 * A slim scan-progress bar sits on the bottom border while the library is being scanned.
 */
import { memo } from 'react';
import { runCommand } from '@/commands/registry';
import { Icon, type IconName } from '@/components/Icon';
import { useWindowWidth } from '@/hooks/useLayout';
import { useLibrary } from '@/store/library';
import { useSettings } from '@/store/settings';
import { openOverlay } from '@/store/ui';
import './header.css';

export function Header() {
  const view = useSettings((s) => s.view);
  const mode = useSettings((s) => s.mode);
  const w = useWindowWidth();
  const compact = w < 760;
  return (
    <header className="hd">
      <div className="hd-mark display" aria-label="Riff"><span>RIFF</span><span className="hd-slash">//</span></div>
      <nav className="hd-tabs">
        <button className={`tab hd-tab ${view === 'playlist' ? 'active' : ''}`} title="Плейлисты (Ctrl 1)" onClick={() => runCommand('view.playlists')}>Плейлисты</button>
        <button className={`tab hd-tab ${view === 'library' ? 'active' : ''}`} title="Библиотека (Ctrl 2)" onClick={() => runCommand('view.library')}>Библиотека</button>
      </nav>
      {compact ? (
        <button className="icon-btn hd-search-icon" title="Поиск треков, альбомов, команд (Ctrl K)" onClick={() => openOverlay('palette')}><Icon name="search" /></button>
      ) : (
        <button className="hd-search" onClick={() => openOverlay('palette')}>
          <Icon name="search" size={15} />
          <span className="hd-search-text ellipsis">Поиск треков, альбомов, команд</span>
          <span className="kbd">Ctrl K</span>
        </button>
      )}
      <ScanStatus showText={w >= 1000} />
      <div className="hd-icons">
        <HdButton icon="eq" title="Эквалайзер (Ctrl E)" onClick={() => runCommand('view.eq')} />
        <HdButton icon="layout" title="Раскладка (Ctrl Shift L)" onClick={() => runCommand('view.layout')} />
        <HdButton icon="mini" title="Мини-плеер (Ctrl M)" onClick={() => runCommand('view.mini')} />
        <HdButton icon={mode === 'dark' ? 'sun' : 'moon'} title={mode === 'dark' ? 'Светлая тема (Ctrl Shift T)' : 'Тёмная тема (Ctrl Shift T)'} onClick={() => runCommand('view.toggleMode')} />
        {w >= 560 && <span className="hd-divider" />}
        {w >= 560 && <HdButton icon="keyboard" title="Горячие клавиши (F1)" onClick={() => runCommand('view.hotkeys')} />}
        <HdButton icon="settings" title="Настройки (Ctrl ,)" onClick={() => runCommand('view.settings')} />
      </div>
    </header>
  );
}

const HdButton = memo(function HdButton({ icon, title, onClick }: { icon: IconName; title: string; onClick: () => void }) {
  return <button className="icon-btn" title={title} aria-label={title} onClick={onClick}><Icon name={icon} /></button>;
});

const ACTIVE = new Set(['walking', 'reading', 'covers']);
const PHASE = { walking: 'Поиск файлов', reading: 'Сканирование', covers: 'Обложки' } as Record<string, string>;
const n = (v: number) => v.toLocaleString('ru-RU');

/** Only this component re-renders on `library:scan` progress events. */
const ScanStatus = memo(function ScanStatus({ showText }: { showText: boolean }) {
  const phase = useLibrary((s) => s.scan.phase);
  const done = useLibrary((s) => s.scan.done);
  const total = useLibrary((s) => s.scan.total);
  const path = useLibrary((s) => s.scan.currentPath);
  if (!ACTIVE.has(phase)) return null;
  const frac = total > 0 ? Math.min(1, done / total) : 0;
  const label = phase === 'walking' || !total ? `${PHASE[phase]} ${n(done)}` : `${PHASE[phase]} ${n(done)} / ${n(total)}`;
  return (
    <>
      {showText && <div className="hd-scan mono" title={path ?? undefined}>{label}</div>}
      <div className={`hd-scan-bar ${total > 0 && phase !== 'walking' ? '' : 'indeterminate'}`} role="progressbar" aria-label={label}
        aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
        <i style={{ transform: `scaleX(${frac})` }} />
      </div>
    </>
  );
});
