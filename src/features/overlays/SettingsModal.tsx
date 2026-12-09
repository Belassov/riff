/**
 * Settings modal (≈720 px): Звук · Наушники · Библиотека · Система · Горячие клавиши · О программе.
 * Open a specific tab with `openSettings('hotkeys')` (./settingsNav — never import this lazy module to open it).
 *
 * The tabs live in features/settings/ (+ features/headphones/HeadphonesTab) and are built from the same blocks
 * (features/settings/rows.tsx: Sec / Row / Adv). The search field in the header filters the rows of every tab at
 * once (and lists the settings that live in the «Оформление» drawer / EQ modal — features/settings/elsewhere.ts).
 * Where each setting lives: AGENTS.md «Where settings live».
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon } from '@/components/Icon';
import { HeadphonesTab } from '@/features/headphones/HeadphonesTab';
import { AboutTab } from '@/features/settings/AboutTab';
import { elsewhere } from '@/features/settings/elsewhere';
import { useT } from '@/i18n';
import { HotkeysTab } from '@/features/settings/HotkeysTab';
import { LibraryTab } from '@/features/settings/LibraryTab';
import { Action, Row, SearchCtx, searchTokens } from '@/features/settings/rows';
import { SoundTab } from '@/features/settings/SoundTab';
import { SystemTab } from '@/features/settings/SystemTab';
import { CloseButton, OverlayFrame } from './shared';
import { onSettingsTab, openSettings, pendingSettingsTab, resetSettingsTab } from './settingsNav';

export type SettingsTab = 'sound' | 'headphones' | 'library' | 'system' | 'hotkeys' | 'about';
const TAB_KEYS = { sound: 'settings.tabs.sound', headphones: 'settings.tabs.headphones', library: 'settings.tabs.library', system: 'settings.tabs.system', hotkeys: 'settings.tabs.hotkeys', about: 'settings.tabs.about' } as const;
const TABS: SettingsTab[] = ['sound', 'headphones', 'library', 'system', 'hotkeys', 'about'];
/** Tabs whose rows the search filters (the hotkeys tab has its own command filter). */
const SEARCHED: SettingsTab[] = ['sound', 'headphones', 'library', 'system', 'about'];
const CONTENT: Record<SettingsTab, () => ReactNode> = {
  sound: () => <SoundTab />, headphones: () => <HeadphonesTab />, library: () => <LibraryTab />,
  system: () => <SystemTab />, hotkeys: () => <HotkeysTab />, about: () => <AboutTab />,
};

// `openSettings(tab)` lives in ./settingsNav (this modal is a lazy chunk — openers must not import this file).
export { openSettings };

export function SettingsModal() {
  const t = useT();
  const label = (k: SettingsTab) => t(TAB_KEYS[k]);
  const [tab, setTab] = useState<SettingsTab>(pendingSettingsTab);
  const [query, setQuery] = useState('');
  const tokens = useMemo(() => searchTokens(query), [query]);
  const searchRef = useRef<HTMLInputElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const go = useCallback((k: SettingsTab) => {
    setQuery('');
    setTab(k);
    tabsRef.current?.querySelector<HTMLButtonElement>(`[data-tab="${k}"]`)?.focus();
  }, []);
  useEffect(() => resetSettingsTab, []);
  // `openSettings(tab)` while the modal is open (palette «Настройки: …», «Настроить» in a toast) → show that tab.
  useEffect(() => onSettingsTab(go), [go]);
  useEffect(() => { if (bodyRef.current) bodyRef.current.scrollTop = 0; }, [tab, tokens]);
  return (
    <OverlayFrame align="center" width={720} className={`set ${tokens ? 'searching' : ''}`} label={t('settings.modal.title')}>
      {/* Ctrl+F inside the modal = the settings search (or the hotkeys search when that tab is open). */}
      <div className="set-frame" onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.code === 'KeyF') {
          e.preventDefault(); e.stopPropagation();
          const hk = !tokens && tab === 'hotkeys' ? bodyRef.current?.querySelector<HTMLInputElement>('[data-hk-search]') : null;
          const target = hk ?? searchRef.current;
          target?.focus(); target?.select();
        }
      }}>
        <div className="ov-head set-head">
          <div className="ov-title display">{t('settings.modal.title')}</div>
          <label className="field set-search">
            <Icon name="search" size={14} />
            <input ref={searchRef} value={query} placeholder={t('settings.modal.search')} aria-label={t('settings.modal.searchAria')} spellCheck={false} data-set-search
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape' && query) { e.preventDefault(); e.stopPropagation(); setQuery(''); } }} />
            {query ? <button type="button" className="pl-filter-x" title={t('settings.modal.clear')} aria-label={t('settings.modal.clearAria')} onClick={() => { setQuery(''); searchRef.current?.focus(); }}><Icon name="close" size={13} /></button>
              : <span className="kbd set-search-kbd">Ctrl F</span>}
          </label>
          <div className="ov-head-actions"><CloseButton /></div>
        </div>
        <div ref={tabsRef} className="set-tabs" role="tablist" aria-label={t('settings.modal.tabsAria')}>
          {TABS.map((k) => {
            const on = !tokens && tab === k;
            return (
              <button key={k} role="tab" aria-selected={on} tabIndex={tab === k ? 0 : -1} className={`tab ${on ? 'active' : ''}`} onClick={() => go(k)} data-autofocus={tab === k ? true : undefined}
                onKeyDown={(e) => {
                  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
                  const i = TABS.indexOf(tab); const next = TABS[(i + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length];
                  e.preventDefault(); go(next);
                }} data-tab={k}>{label(k)}</button>
            );
          })}
        </div>
        <div className="set-body" role="tabpanel" ref={bodyRef} aria-label={tokens ? t('settings.modal.results') : label(tab)}>
          {tokens ? (
            <SearchCtx.Provider value={tokens}>
              <div className="set-groups">
                {SEARCHED.map((k) => (
                  <div key={k} className="set-group">
                    <button type="button" className="set-group-t" title={t('settings.modal.openTab', { tab: label(k) })} onClick={() => go(k)}>{label(k)}<Icon name="chevronRight" size={13} /></button>
                    {CONTENT[k]()}
                  </div>
                ))}
                <div className="set-group">
                  <div className="set-group-t">{t('settings.modal.elsewhere')}</div>
                  <section className="set-sec">
                    {elsewhere().map((x) => (
                      <Row key={x.id} id={x.id} label={x.label} kw={`${x.kw} ${x.where}`}>
                        <Action label={x.label} hint={x.where} button={t('settings.modal.open')} onClick={x.open} />
                      </Row>
                    ))}
                    <Row id="hotkeys.tab" label={t('settings.tabs.hotkeys')} kw={t('settings.modal.hotkeysKw')}>
                      <Action label={t('settings.tabs.hotkeys')} hint={t('settings.modal.hotkeysHint')} button={t('settings.modal.open')} onClick={() => go('hotkeys')} />
                    </Row>
                  </section>
                </div>
              </div>
              <div className="set-none">
                <div className="set-none-t">{t('settings.modal.none')}</div>
                <div>{t('settings.modal.noneHint', { q: query.trim() })}</div>
              </div>
            </SearchCtx.Provider>
          ) : CONTENT[tab]()}
        </div>
      </div>
    </OverlayFrame>
  );
}
