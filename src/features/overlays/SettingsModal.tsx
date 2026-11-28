/**
 * Settings modal (≈720 px): Звук · Наушники · Библиотека · Система · Горячие клавиши · О программе.
 * Open a specific tab with `openSettings('hotkeys')` (./settingsNav — never import this lazy module to open it).
 *
 * The tabs live in features/settings/ (+ features/headphones/HeadphonesTab) and are built from the same blocks
 * (features/settings/rows.tsx: Sec / Row / Adv). The search field in the header filters the rows of every tab at
 * once (and lists the settings that live in the «Оформление» drawer / EQ modal — features/settings/elsewhere.ts).
 * Where each setting lives: AGENTS.md «Where settings live».
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon } from '@/components/Icon';
import { HeadphonesTab } from '@/features/headphones/HeadphonesTab';
import { AboutTab } from '@/features/settings/AboutTab';
import { ELSEWHERE } from '@/features/settings/elsewhere';
import { HotkeysTab } from '@/features/settings/HotkeysTab';
import { LibraryTab } from '@/features/settings/LibraryTab';
import { Action, Row, SearchCtx, searchTokens } from '@/features/settings/rows';
import { SoundTab } from '@/features/settings/SoundTab';
import { SystemTab } from '@/features/settings/SystemTab';
import { CloseButton, OverlayFrame } from './shared';
import { openSettings, pendingSettingsTab, resetSettingsTab } from './settingsNav';

export type SettingsTab = 'sound' | 'headphones' | 'library' | 'system' | 'hotkeys' | 'about';
const TABS: Array<[SettingsTab, string]> = [['sound', 'Звук'], ['headphones', 'Наушники'], ['library', 'Библиотека'], ['system', 'Система'], ['hotkeys', 'Горячие клавиши'], ['about', 'О программе']];
/** Tabs whose rows the search filters (the hotkeys tab has its own command filter). */
const SEARCHED: SettingsTab[] = ['sound', 'headphones', 'library', 'system'];
const CONTENT: Record<SettingsTab, () => ReactNode> = {
  sound: () => <SoundTab />, headphones: () => <HeadphonesTab />, library: () => <LibraryTab />,
  system: () => <SystemTab />, hotkeys: () => <HotkeysTab />, about: () => <AboutTab />,
};
const label = (k: SettingsTab) => TABS.find((t) => t[0] === k)![1];

// `openSettings(tab)` lives in ./settingsNav (this modal is a lazy chunk — openers must not import this file).
export { openSettings };

export function SettingsModal() {
  const [tab, setTab] = useState<SettingsTab>(pendingSettingsTab);
  const [query, setQuery] = useState('');
  const tokens = useMemo(() => searchTokens(query), [query]);
  const searchRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => resetSettingsTab, []);
  useEffect(() => { if (bodyRef.current) bodyRef.current.scrollTop = 0; }, [tab, tokens]);
  /** Leave the search and show a tab (a click on a result group's title). */
  const go = (k: SettingsTab) => { setQuery(''); setTab(k); };
  return (
    <OverlayFrame align="center" width={720} className={`set ${tokens ? 'searching' : ''}`} label="Настройки">
      {/* Ctrl+F inside the modal = the settings search (never the playlist filter underneath). */}
      <div className="set-frame" onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.code === 'KeyF') { e.preventDefault(); e.stopPropagation(); searchRef.current?.focus(); searchRef.current?.select(); }
      }}>
        <div className="ov-head set-head">
          <div className="ov-title display">Настройки</div>
          <label className="field set-search">
            <Icon name="search" size={14} />
            <input ref={searchRef} value={query} placeholder="Найти настройку" aria-label="Поиск по настройкам" spellCheck={false} data-set-search
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape' && query) { e.preventDefault(); e.stopPropagation(); setQuery(''); } }} />
            {query ? <button type="button" className="pl-filter-x" title="Сбросить" aria-label="Сбросить поиск" onClick={() => { setQuery(''); searchRef.current?.focus(); }}><Icon name="close" size={13} /></button>
              : <span className="kbd set-search-kbd">Ctrl F</span>}
          </label>
          <div className="ov-head-actions"><CloseButton /></div>
        </div>
        <div className="set-tabs" role="tablist" aria-label="Разделы настроек">
          {TABS.map(([k, l]) => {
            const on = !tokens && tab === k;
            return (
              <button key={k} role="tab" aria-selected={on} tabIndex={tab === k ? 0 : -1} className={`tab ${on ? 'active' : ''}`} onClick={() => go(k)} data-autofocus={tab === k ? true : undefined}
                onKeyDown={(e) => {
                  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
                  const i = TABS.findIndex((t) => t[0] === tab); const next = TABS[(i + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length][0];
                  go(next); (e.currentTarget.parentElement?.querySelector(`[data-tab="${next}"]`) as HTMLElement | null)?.focus();
                }} data-tab={k}>{l}</button>
            );
          })}
        </div>
        <div className="set-body" role="tabpanel" ref={bodyRef} aria-label={tokens ? 'Результаты поиска' : label(tab)}>
          {tokens ? (
            <SearchCtx.Provider value={tokens}>
              <div className="set-groups">
                {SEARCHED.map((k) => (
                  <div key={k} className="set-group">
                    <button type="button" className="set-group-t" title={`Открыть вкладку «${label(k)}»`} onClick={() => go(k)}>{label(k)}<Icon name="chevronRight" size={13} /></button>
                    {CONTENT[k]()}
                  </div>
                ))}
                <div className="set-group">
                  <div className="set-group-t">В других местах</div>
                  <section className="set-sec">
                    {ELSEWHERE.map((x) => (
                      <Row key={x.id} id={x.id} label={x.label} kw={`${x.kw} ${x.where}`}>
                        <Action label={x.label} hint={x.where} button="Открыть" onClick={x.open} />
                      </Row>
                    ))}
                    <Row id="hotkeys.tab" label="Горячие клавиши" kw="клавиши сочетания hotkeys shortcut переназначить клавиатура">
                      <Action label="Горячие клавиши" hint="Настройки → Горячие клавиши" button="Открыть" onClick={() => go('hotkeys')} />
                    </Row>
                  </section>
                </div>
              </div>
              <div className="set-none">
                <div className="set-none-t">Ничего не найдено</div>
                <div>Нет настроек по запросу «{query.trim()}». Команды ищутся в палитре — Ctrl K.</div>
              </div>
            </SearchCtx.Provider>
          ) : CONTENT[tab]()}
        </div>
      </div>
    </OverlayFrame>
  );
}
