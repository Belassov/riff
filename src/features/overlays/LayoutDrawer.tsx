/** Layout drawer (360 px, right) — DESIGN_BRIEF §3.10. Every change applies immediately via useSettings. */
import { STYLES } from '@/lib/theme';
import { defaults, useSettings, type UiSettings } from '@/store/settings';
import { CloseButton, OverlayFrame, Segment, ToggleRow } from './shared';

const PANELS: Array<[keyof UiSettings['panels'], string]> = [
  ['sidebar', 'Список плейлистов'], ['right', 'Панель «Сейчас играет»'], ['cover', 'Обложка'], ['viz', 'Спектр и VU-метры'],
];
/** «По умолчанию» resets only what this drawer controls (+ panel widths) — not hotkeys, scroll memory or Auto-EQ. */
const resetLayout = () => {
  const { style, mode, density, panels, columns, customCovers, sidebarWidth, rightWidth, animations, wavePulse } = defaults;
  useSettings.getState().set({ style, mode, density, panels: { ...panels }, columns: { ...columns }, customCovers, sidebarWidth, rightWidth, animations, wavePulse });
};
const COLUMNS: Array<[keyof UiSettings['columns'], string]> = [['no', '№'], ['album', 'Альбом'], ['year', 'Год']];

export function LayoutDrawer() {
  const s = useSettings();
  const set = s.set;
  return (
    <OverlayFrame align="right" width={360} className="drawer" label="Раскладка">
      <div className="ov-head drawer-head">
        <div className="ov-title display" style={{ fontSize: 20 }}>Раскладка</div>
        <CloseButton />
      </div>
      <div className="drawer-body">
        <section className="drawer-sec" style={{ gap: 10 }}>
          <div className="label">Стиль</div>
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
          <ToggleRow label="Анимации" hint="Плавные переходы интерфейса (системная настройка «уменьшить движение» их тоже отключает)" on={s.animations} onChange={(animations) => set({ animations })} />
          <div className="drawer-note" style={{ marginTop: 4 }}>Пульсация дорожки — свечение и «дыхание» сикбара в такт музыке</div>
          <Segment label="Пульсация дорожки" value={s.wavePulse} options={[['off', 'Выкл'], ['soft', 'Мягко'], ['strong', 'Ярко']]} onChange={(wavePulse) => set({ wavePulse })} />
        </section>

        <section className="drawer-sec">
          <div className="label drawer-label">Панели</div>
          {PANELS.map(([k, l]) => <ToggleRow key={k} label={l} on={s.panels[k]} onChange={(v) => set({ panels: { ...s.panels, [k]: v } })} />)}
          <ToggleRow label="Стилизованные обложки" hint="Обложки из data\custom_covers\ (импорт из F2K) вместо встроенных" on={s.customCovers} onChange={(v) => set({ customCovers: v })} />
        </section>

        <section className="drawer-sec">
          <div className="label drawer-label">Колонки плейлиста</div>
          {COLUMNS.map(([k, l]) => <ToggleRow key={k} label={l} on={s.columns[k]} onChange={(v) => set({ columns: { ...s.columns, [k]: v } })} />)}
          <div className="drawer-note">Исполнитель, название и время видны всегда. Альбом и год скрываются сами, если окну не хватает ширины.</div>
        </section>

        <section className="drawer-sec" style={{ gap: 10 }}>
          <div className="label">Плотность списка</div>
          <Segment label="Плотность" value={s.density} options={[['compact', 'Компактно'], ['medium', 'Средне']]} onChange={(density) => set({ density })} />
        </section>
      </div>
      <div className="drawer-foot">
        <button className="btn btn-sm" onClick={resetLayout}>По умолчанию</button>
        <span className="mono muted" style={{ fontSize: 10.5 }}>Изменения применяются сразу</span>
      </div>
    </OverlayFrame>
  );
}
