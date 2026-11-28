/**
 * «Оформление» drawer (360 px, right; overlay id 'layout', Ctrl+Shift+L) — DESIGN_BRIEF §3.10. Appearance only:
 * style + theme, track-list density and columns, panels, UI zoom, and a collapsed «Дополнительно» (animations,
 * waveform pulse, accent from cover, stylized covers, fullscreen-view options, remaining time).
 * Every change applies immediately via useSettings. The settings search (features/settings/elsewhere.ts) lists
 * these controls — update it when one is added here.
 */
import { useShallow } from 'zustand/react/shallow';
import { STYLES } from '@/lib/theme';
import { defaults, useSettings, type UiSettings } from '@/store/settings';
import { Adv } from '@/features/settings/rows';
import { CloseButton, OverlayFrame, Segment, ToggleRow } from './shared';
import { toast } from '@/store/ui';
import { ZoomRow } from './ZoomRow';

const PANELS: Array<[keyof UiSettings['panels'], string]> = [
  ['sidebar', 'Список плейлистов'], ['right', 'Панель «Сейчас играет»'], ['cover', 'Обложка'], ['viz', 'Спектр и VU-метры'],
];
const COLUMNS: Array<[keyof UiSettings['columns'], string]> = [['no', '№'], ['album', 'Альбом'], ['year', 'Год']];
/** Everything this drawer controls (+ panel and column widths) — what «По умолчанию» resets and its toast restores. */
const LOOK = ['style', 'mode', 'density', 'panels', 'columns', 'customCovers', 'sidebarWidth', 'rightWidth', 'animations', 'wavePulse',
  'accentFromCover', 'npCoverBg', 'npClock', 'colWidths', 'uiZoom', 'timeRemaining'] as const satisfies ReadonlyArray<keyof UiSettings>;

/** «По умолчанию» resets only the look — not hotkeys, position memory or Авто-EQ. */
const resetLayout = () => {
  // One click wipes a hand-tuned look — keep what was there so the toast can bring it back.
  const cur = useSettings.getState();
  const before = Object.fromEntries(LOOK.map((k) => [k, cur[k]])) as Partial<UiSettings>;
  toast('Оформление сброшено', { label: 'Вернуть', run: () => useSettings.getState().set(before) });
  const fresh = Object.fromEntries(LOOK.map((k) => [k, defaults[k]])) as Partial<UiSettings>;
  useSettings.getState().set({ ...fresh, panels: { ...defaults.panels }, columns: { ...defaults.columns }, colWidths: {} });
};

export function LayoutDrawer() {
  const s = useSettings(useShallow((x) => ({
    style: x.style, mode: x.mode, density: x.density, panels: x.panels, columns: x.columns, customCovers: x.customCovers, animations: x.animations,
    wavePulse: x.wavePulse, accentFromCover: x.accentFromCover, npCoverBg: x.npCoverBg, npClock: x.npClock, colWidths: x.colWidths, timeRemaining: x.timeRemaining,
  })));
  const set = useSettings.getState().set;
  return (
    <OverlayFrame align="right" width={360} className="drawer" label="Оформление">
      <div className="ov-head drawer-head">
        <div className="ov-title display" style={{ fontSize: 20 }}>Оформление</div>
        <CloseButton />
      </div>
      <div className="drawer-body">
        <section className="drawer-sec" style={{ gap: 10 }}>
          <div className="label">Стиль и тема</div>
          <div className="drawer-styles" role="radiogroup" aria-label="Стиль">
            {STYLES.map((st) => (
              <button key={st.id} role="radio" aria-checked={s.style === st.id} title={st.description} className={`drawer-style ${s.style === st.id ? 'on' : ''}`} onClick={() => set({ style: st.id })} data-autofocus={s.style === st.id ? true : undefined}>
                <span className="drawer-swatch"><i style={{ flex: 2, background: st.swatch[0] }} /><i style={{ background: st.swatch[1] }} /><i style={{ background: st.swatch[2] }} /></span>
                <span className="drawer-style-name">{st.name}</span>
              </button>
            ))}
          </div>
          <div className="drawer-style-desc">{STYLES.find((st) => st.id === s.style)?.description}</div>
          <Segment label="Тема" value={s.mode} options={[['dark', 'Тёмная'], ['light', 'Светлая']]} onChange={(mode) => set({ mode })} />
        </section>

        <section className="drawer-sec" style={{ gap: 10 }}>
          <div className="label">Список треков</div>
          <Segment label="Плотность" value={s.density} options={[['compact', 'Компактно'], ['medium', 'Средне']]} onChange={(density) => set({ density })} />
          <div className="drawer-checks" role="group" aria-label="Колонки плейлиста">
            <span className="drawer-checks-l">Колонки</span>
            {COLUMNS.map(([k, l]) => (
              <button key={k} type="button" aria-pressed={s.columns[k]} className={s.columns[k] ? 'on' : ''} onClick={() => set({ columns: { ...s.columns, [k]: !s.columns[k] } })}>{l}</button>
            ))}
          </div>
          {Object.keys(s.colWidths).length > 0 && <button className="btn btn-sm" style={{ alignSelf: 'flex-start' }} onClick={() => set({ colWidths: {} })}>Сбросить ширину колонок</button>}
        </section>

        <section className="drawer-sec">
          <div className="label drawer-label">Панели</div>
          {PANELS.map(([k, l]) => <ToggleRow key={k} label={l} on={s.panels[k]} onChange={(v) => set({ panels: { ...s.panels, [k]: v } })} />)}
        </section>

        <ZoomRow />

        <section className="drawer-sec">
          <Adv id="drawer.adv">
            <ToggleRow label="Анимации" hint="Плавные переходы интерфейса" on={s.animations} onChange={(animations) => set({ animations })} />
            <div className="set-choice">
              <div className="set-choice-l">Пульсация дорожки</div>
              <Segment label="Пульсация дорожки" value={s.wavePulse} options={[['off', 'Выкл'], ['soft', 'Мягко'], ['strong', 'Ярко']]} onChange={(wavePulse) => set({ wavePulse })} />
              <div className="set-hint">Дорожка перемотки светится в такт музыке</div>
            </div>
            <ToggleRow label="Акцент из обложки" hint="Цвет акцента — из обложки играющего трека" on={s.accentFromCover} onChange={(accentFromCover) => set({ accentFromCover })} />
            <ToggleRow label="Стилизованные обложки" hint="Свои обложки из data\custom_covers\ вместо встроенных" on={s.customCovers} onChange={(v) => set({ customCovers: v })} />
            <ToggleRow label="Оставшееся время" hint="«−1:23» вместо длительности трека" on={s.timeRemaining} onChange={(timeRemaining) => set({ timeRemaining })} />
            <div className="label drawer-label" style={{ marginTop: 10 }}>Сейчас играет на весь экран (F11)</div>
            <ToggleRow label="Фон из обложки" hint="Размытая обложка вместо фона темы" on={s.npCoverBg} onChange={(npCoverBg) => set({ npCoverBg })} />
            <ToggleRow label="Часы" on={s.npClock} onChange={(npClock) => set({ npClock })} />
          </Adv>
        </section>
      </div>
      <div className="drawer-foot">
        <button className="btn btn-sm" onClick={resetLayout}>По умолчанию</button>
        <span className="mono muted" style={{ fontSize: 10.5 }}>Изменения применяются сразу</span>
      </div>
    </OverlayFrame>
  );
}
