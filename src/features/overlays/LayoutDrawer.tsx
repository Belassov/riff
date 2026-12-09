/**
 * «Оформление» drawer (360 px, right; overlay id 'layout', Ctrl+Shift+L) — DESIGN_BRIEF §3.10. Appearance only:
 * style + theme, track-list density and columns, panels, UI zoom, and a collapsed «Дополнительно» (animations,
 * waveform pulse, mini player layout, accent from cover, stylized covers, fullscreen-view options, remaining time).
 * Every change applies immediately via useSettings. The settings search (features/settings/elsewhere.ts) lists
 * these controls — update it when one is added here.
 */
import { useCallback, useEffect, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { t as tr, useT, type Key } from '@/i18n';
import { STYLES } from '@/lib/theme';
import { defaults, MINI_VARIANTS, PANEL_COVERS, useSettings, type UiSettings } from '@/store/settings';
import { Adv, Choice, openAdv } from '@/features/settings/rows';
import { CloseButton, OverlayFrame, Segment, ToggleRow } from './shared';
import { consumeLayoutTarget, onLayoutTarget, type LayoutTarget } from './settingsNav';
import { toast } from '@/store/ui';
import { ZoomRow } from './ZoomRow';
import { CARD_SIZES, type CardSize } from '@/features/library/albumSort';
import { useColumnFit } from '@/features/playlist/columnFit';

const PANELS: Array<[Exclude<keyof UiSettings['panels'], 'cover'>, Key]> = [
  ['sidebar', 'overlays.layout.panelSidebar'], ['right', 'overlays.layout.panelRight'], ['viz', 'overlays.layout.panelViz'],
];
const COLUMNS: Array<[keyof UiSettings['columns'], Key]> = [
  ['no', 'overlays.layout.colNo'],
  ['loved', 'playlist.table.colLoved'],
  ['album', 'overlays.layout.colAlbum'],
  ['year', 'overlays.layout.colYear'],
  ['format', 'playlist.table.colFormat'],
  ['plays', 'playlist.table.colPlays'],
  ['added', 'playlist.table.colAdded'],
];
/** Everything visual this drawer controls (+ panel and column widths) — what «По умолчанию» resets and its toast restores. */
const LOOK = ['style', 'mode', 'density', 'panels', 'miniVariant', 'columns', 'customCovers', 'sidebarWidth', 'rightWidth', 'animations', 'wavePulse',
  'accentFromCover', 'colWidths', 'uiZoom', 'albumCardSize'] as const satisfies ReadonlyArray<keyof UiSettings>;

/** «По умолчанию» resets only the look — not playback behaviour (followPlayback, timeRemaining), hotkeys or Авто-EQ. */
const resetLayout = () => {
  // One click wipes a hand-tuned look — keep what was there so the toast can bring it back.
  const cur = useSettings.getState();
  const before = Object.fromEntries(LOOK.map((k) => [k, cur[k]])) as Partial<UiSettings>;
  toast(tr('overlays.layout.resetDone'), { label: tr('overlays.layout.restore'), run: () => useSettings.getState().set(before) });
  const fresh = Object.fromEntries(LOOK.map((k) => [k, defaults[k]])) as Partial<UiSettings>;
  useSettings.getState().set({ ...fresh, panels: { ...defaults.panels }, columns: { ...defaults.columns }, colWidths: {} });
};

export function LayoutDrawer() {
  const t = useT();
  const bodyRef = useRef<HTMLDivElement>(null);
  const s = useSettings(useShallow((x) => ({
    style: x.style, mode: x.mode, density: x.density, panels: x.panels, columns: x.columns, customCovers: x.customCovers, animations: x.animations,
    wavePulse: x.wavePulse, accentFromCover: x.accentFromCover, colWidths: x.colWidths, timeRemaining: x.timeRemaining,
    albumCardSize: x.albumCardSize, miniVariant: x.miniVariant,
  })));
  const fit = useColumnFit(useShallow((c) => ({ album: c.album, year: c.year })));
  const set = useSettings.getState().set;

  const focusTarget = useCallback((target: LayoutTarget) => {
    if (target.adv) openAdv('drawer.adv');
    const locate = () => {
      const el = bodyRef.current?.querySelector<HTMLElement>(`[data-drawer-target="${CSS.escape(target.id)}"]`);
      if (!el) return;
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      el.classList.remove('drawer-flash');
      void el.offsetWidth;
      el.classList.add('drawer-flash');
    };
    requestAnimationFrame(() => requestAnimationFrame(locate));
  }, []);
  useEffect(() => {
    const initial = consumeLayoutTarget();
    if (initial) focusTarget(initial);
    return onLayoutTarget(focusTarget);
  }, [focusTarget]);

  return (
    <OverlayFrame align="right" width={360} className="drawer" label={t('overlays.layout.title')}>
      <div className="ov-head drawer-head">
        <div className="ov-title display" style={{ fontSize: 20 }}>{t('overlays.layout.title')}</div>
        <CloseButton />
      </div>
      <div className="drawer-body" ref={bodyRef}>
        <section className="drawer-sec" data-drawer-target="style">
          <div className="label">{t('overlays.layout.styleTheme')}</div>
          <div className="drawer-styles" role="radiogroup" aria-label={t('overlays.layout.style')}>
            {STYLES.map((st) => (
              <button key={st.id} role="radio" aria-checked={s.style === st.id} title={st.description} className={`drawer-style ${s.style === st.id ? 'on' : ''}`} onClick={() => set({ style: st.id })} data-autofocus={s.style === st.id ? true : undefined}>
                <span className="drawer-swatch"><i style={{ flex: 2, background: st.swatch[0] }} /><i style={{ background: st.swatch[1] }} /><i style={{ background: st.swatch[2] }} /></span>
                <span className="drawer-style-name">{st.name}</span>
              </button>
            ))}
          </div>
          <div className="drawer-style-desc">{STYLES.find((st) => st.id === s.style)?.description}</div>
          <Segment label={t('overlays.layout.theme')} value={s.mode} options={[['dark', t('overlays.layout.dark')], ['light', t('overlays.layout.light')]]} onChange={(mode) => set({ mode })} />
        </section>

        <section className="drawer-sec">
          <div className="label">{t('overlays.layout.trackList')}</div>
          <div data-drawer-target="density">
            <Segment label={t('overlays.layout.density')} value={s.density} options={[['compact', t('overlays.layout.compact')], ['medium', t('overlays.layout.medium')]]} onChange={(density) => set({ density })} />
          </div>
          <div className="drawer-checks" data-drawer-target="columns" role="group" aria-label={t('overlays.layout.playlistColumns')}>
            <span className="drawer-checks-l">{t('overlays.layout.columns')}</span>
            {COLUMNS.map(([k, l]) => (
              <button key={k} type="button" aria-pressed={s.columns[k]} className={s.columns[k] ? 'on' : ''}
                aria-describedby={(k === 'album' || k === 'year') && s.columns[k] && !fit[k] ? `drawer-hidden-${k}` : undefined}
                onClick={() => set({ columns: { ...s.columns, [k]: !s.columns[k] } })}>{t(l)}</button>
            ))}
          </div>
          {/* switched on, but the list is too narrow for it: say so instead of a ✓ for a column nobody can see */}
          {(['album', 'year'] as const).filter((k) => s.columns[k] && !fit[k]).map((k) => (
            <div key={k} id={`drawer-hidden-${k}`} className="set-hint" title={t('playlist.table.autoHiddenTitle')} data-col-hidden={k}>{t(k === 'album' ? 'overlays.layout.colAlbum' : 'overlays.layout.colYear')} — {t('playlist.table.autoHidden')}</div>
          ))}
          {Object.keys(s.colWidths).length > 0 && <button className="btn btn-sm" style={{ alignSelf: 'flex-start' }} onClick={() => set({ colWidths: {} })}>{t('overlays.layout.resetColWidths')}</button>}
        </section>

        <section className="drawer-sec" data-drawer-target="albumCards" data-row="albumCards">
          <div className="label">{t('library.title')}</div>
          <Choice label={t('settings.elsewhere.albumCards.label')}>
            <Segment label={t('settings.elsewhere.albumCards.label')} value={s.albumCardSize} options={CARD_SIZES.map(([k, l]) => [k, t(l)] as [CardSize, string])} onChange={(albumCardSize) => set({ albumCardSize })} />
          </Choice>
        </section>

        <section className="drawer-sec" data-drawer-target="panels">
          <div className="label">{t('overlays.layout.panels')}</div>
          {PANELS.map(([k, l]) => <ToggleRow key={k} label={t(l)} on={s.panels[k]} onChange={(v) => set({ panels: { ...s.panels, [k]: v } })} />)}
          <div data-drawer-target="panelCover">
            <Choice label={t('settings.elsewhere.panelCover.label')}>
              <Segment label={t('settings.elsewhere.panelCover.label')} value={s.panels.cover} options={PANEL_COVERS.map((v) => [v, t(`overlays.layout.coverSize.${v}`)])} onChange={(cover) => set({ panels: { ...s.panels, cover } })} />
            </Choice>
          </div>
          <div data-drawer-target="miniVariant">
            <Choice label={t('overlays.layout.miniPlayer')}>
              <Segment label={t('overlays.layout.miniPlayer')} value={s.miniVariant} options={MINI_VARIANTS.map((v) => [v, t(`overlays.layout.miniVariant.${v}`)])} onChange={(miniVariant) => set({ miniVariant })} />
            </Choice>
          </div>
        </section>

        <ZoomRow />

        <section className="drawer-sec">
          <Adv id="drawer.adv">
            <div data-drawer-target="animations"><ToggleRow label={t('overlays.layout.animations')} hint={t('overlays.layout.animationsHint')} on={s.animations} onChange={(animations) => set({ animations })} /></div>
            <div data-drawer-target="wavePulse">
              <Choice label={t('overlays.layout.wavePulse')} hint={t('overlays.layout.wavePulseHint')}>
                <Segment label={t('overlays.layout.wavePulse')} value={s.wavePulse} options={[['off', t('common.state.off')], ['soft', t('overlays.layout.soft')], ['strong', t('overlays.layout.strong')]]} onChange={(wavePulse) => set({ wavePulse })} />
              </Choice>
            </div>
            <div data-drawer-target="accentFromCover"><ToggleRow label={t('overlays.layout.accentCover')} hint={t('overlays.layout.accentCoverHint')} on={s.accentFromCover} onChange={(accentFromCover) => set({ accentFromCover })} /></div>
            <div data-drawer-target="customCovers"><ToggleRow label={t('overlays.layout.customCovers')} hint={t('overlays.layout.customCoversHint')} on={s.customCovers} onChange={(v) => set({ customCovers: v })} /></div>
            <div data-drawer-target="timeRemaining"><ToggleRow label={t('overlays.layout.remaining')} hint={t('overlays.layout.remainingHint')} on={s.timeRemaining} onChange={(timeRemaining) => set({ timeRemaining })} /></div>
          </Adv>
        </section>
      </div>
      <div className="drawer-foot">
        <button className="btn btn-sm" onClick={resetLayout}>{t('overlays.layout.defaults')}</button>
        <span className="mono muted" style={{ fontSize: 10.5 }}>{t('overlays.layout.appliedAtOnce')}</span>
      </div>
    </OverlayFrame>
  );
}
