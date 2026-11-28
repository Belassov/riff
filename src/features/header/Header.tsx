/**
 * Header, 52 px (DESIGN_BRIEF §3.1): wordmark «RIFF //» · tabs Плейлисты / Библиотека · search button
 * (opens Ctrl+K palette) · four icon buttons: EQ / Оформление / Мини-плеер / Настройки. The theme toggle
 * (Ctrl+Shift+T, «Оформление») and the hotkeys cheat sheet (F1, Настройки → О программе) are not in the header.
 * A slim scan-progress bar sits on the bottom border while the library is being scanned.
 * Below 520 px the «Оформление» button hides (it stays in Ctrl+K and on its hotkey) so a third tab still fits.
 */
import { memo, useLayoutEffect, useRef } from 'react';
import { runCommand } from '@/commands/registry';
import { Icon, type IconName } from '@/components/Icon';
import { fmtNum, useT, type Key } from '@/i18n';
import { useWindowWidth } from '@/hooks/useLayout';
import { useLibrary } from '@/store/library';
import { useSettings } from '@/store/settings';
import { openOverlay } from '@/store/ui';
import './scanFeedback'; // toasts when a scan ends (watches the library store)
import './header.css';

export function Header() {
  const t = useT();
  const view = useSettings((s) => s.view);
  const spotifyOn = useSettings((s) => s.spotifyEnabled);
  const w = useWindowWidth();
  const compact = w < 760;
  const tabsRef = useTabInk(view);
  return (
    <header className="hd">
      <div className="hd-mark display" aria-label="Riff"><span>RIFF</span><span className="hd-slash">//</span></div>
      <nav className="hd-tabs" ref={tabsRef} role="tablist" aria-label={t('header.tabs.label')}>
        <span className="hd-ink" aria-hidden />
        <button role="tab" aria-selected={view === 'playlist'} className={`tab hd-tab ${view === 'playlist' ? 'active' : ''}`} title={t('header.tabs.playlistsTip')} onClick={() => runCommand('view.playlists')}>{t('header.tabs.playlists')}</button>
        <button role="tab" aria-selected={view === 'library'} className={`tab hd-tab ${view === 'library' ? 'active' : ''}`} title={t('header.tabs.libraryTip')} onClick={() => runCommand('view.library')}>{t('header.tabs.library')}</button>
        {spotifyOn && <button role="tab" aria-selected={view === 'spotify'} className={`tab hd-tab ${view === 'spotify' ? 'active' : ''}`} title="Spotify (Ctrl 3)" onClick={() => runCommand('view.spotify')}>Spotify</button>}
      </nav>
      {compact ? (
        <button className="icon-btn hd-search-icon" title={t('header.search.tip')} onClick={() => openOverlay('palette')}><Icon name="search" /></button>
      ) : (
        <button className="hd-search" title={t('header.search.tip')} onClick={() => openOverlay('palette')}>
          <Icon name="search" size={15} />
          <span className="hd-search-text ellipsis">{w < 1040 ? t('header.search.short') : t('header.search.full')}</span>
          <span className="kbd">Ctrl K</span>
        </button>
      )}
      <ScanStatus showText={w >= 1000} />
      <div className="hd-icons">
        <HdButton icon="eq" title={t('header.btn.eq')} onClick={() => runCommand('view.eq')} />
        {w >= 520 && <HdButton icon="layout" title={t('header.btn.layout')} onClick={() => runCommand('view.layout')} />}
        <HdButton icon="mini" title={t('header.btn.mini')} onClick={() => runCommand('view.mini')} />
        <HdButton icon="settings" title={t('header.btn.settings')} onClick={() => runCommand('view.settings')} />
      </div>
    </header>
  );
}

/**
 * Sliding underline under the active `.hd-tab` (any number of tabs — the Spotify tab included). Measured on view
 * change and when the tab strip resizes (fonts, a tab added); animated with transform only (translateX + scaleX).
 */
function useTabInk(view: string) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const nav = ref.current; if (!nav) return;
    const ink = nav.querySelector<HTMLElement>('.hd-ink')!;
    const place = () => {
      const a = nav.querySelector<HTMLElement>('.hd-tab.active');
      if (!a) { ink.style.opacity = '0'; return; }
      ink.style.opacity = '1';
      ink.style.transform = `translateX(${a.offsetLeft}px) scaleX(${a.offsetWidth})`;
    };
    place();
    // First placement without a slide; later changes animate.
    requestAnimationFrame(() => nav.classList.add('ink-ready'));
    const ro = new ResizeObserver(place);
    ro.observe(nav);
    for (const t of nav.querySelectorAll('.hd-tab')) ro.observe(t);
    return () => ro.disconnect();
  }, [view]);
  return ref;
}

const HdButton = memo(function HdButton({ icon, title, onClick }: { icon: IconName; title: string; onClick: () => void }) {
  return <button className="icon-btn" title={title} aria-label={title} onClick={onClick}><Icon name={icon} /></button>;
});

const ACTIVE = new Set(['walking', 'reading', 'covers']);
const PHASE = { walking: 'header.scan.walking', reading: 'header.scan.reading', covers: 'header.scan.covers' } satisfies Record<string, Key>;

/** Only this component re-renders on `library:scan` progress events. */
const ScanStatus = memo(function ScanStatus({ showText }: { showText: boolean }) {
  const t = useT();
  const phase = useLibrary((s) => s.scan.phase);
  const done = useLibrary((s) => s.scan.done);
  const total = useLibrary((s) => s.scan.total);
  const path = useLibrary((s) => s.scan.currentPath);
  if (!ACTIVE.has(phase)) return null;
  const frac = total > 0 ? Math.min(1, done / total) : 0;
  const name = t(PHASE[phase as keyof typeof PHASE]);
  const label = phase === 'walking' || !total ? `${name} ${fmtNum(done)}` : `${name} ${fmtNum(done)} / ${fmtNum(total)}`;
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
