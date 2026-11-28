/**
 * Full equalizer modal (900 px) — DESIGN_BRIEF §3.9. State: `useEq` (src/store/eq.ts, debounced writes).
 * Sliders: drag / wheel / ↑↓ (0.5 dB) / PgUp-PgDn (3 dB) / Home-End; double-click → 0 dB.
 */
import { memo, useEffect, useRef } from 'react';
import { api } from '@/api';
import { Icon } from '@/components/Icon';
import { EQ_FREQS, EQ_LABELS, EQ_MAX, EQ_MIN, EQ_PRESETS, EQ_STEP, isClipping } from '@/lib/eq';
import type { AutoEqMode } from '@/api/types';
import { explainLine, useActiveAutoEq } from '@/store/autoEq';
import { CUSTOM_PRESET, snapDb, useEq } from '@/store/eq';
import { usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { openAlbumEq, toast, useUi } from '@/store/ui';
import { CloseButton, HSlider, OverlayFrame, Segment, Switch } from './shared';

const RANGE = EQ_MAX - EQ_MIN;
const fmtDb = (v: number) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(1);

/** Smooth response curve through band centres (Catmull-Rom → cubic Bézier), viewBox 1000×100, ±`max` dB. */
export function eqCurvePath(bands: number[], max: number = EQ_MAX): string {
  const pts = bands.map((v, i) => [(i + 0.5) * (1000 / bands.length), ((max - Math.max(-max, Math.min(max, v))) / (2 * max)) * 100] as const);
  let d = `M0 ${pts[0][1]} L${pts[0][0]} ${pts[0][1]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] ?? p2;
    d += ` C${p1[0] + (p2[0] - p0[0]) / 6} ${p1[1] + (p2[1] - p0[1]) / 6} ${p2[0] - (p3[0] - p1[0]) / 6} ${p2[1] - (p3[1] - p1[1]) / 6} ${p2[0]} ${p2[1]}`;
  }
  return d + ` L1000 ${pts[pts.length - 1][1]}`;
}

export function EqModal() {
  const eq = useEq((s) => s.eq);
  const auto = useActiveAutoEq();
  // Reload on open: Auto-EQ (actions.playTracks) writes the backend directly.
  useEffect(() => { void useEq.getState().load(); }, []);
  const S = useEq.getState();
  const presets = Object.keys(EQ_PRESETS);
  const clip = isClipping(eq.bands, eq.preamp);
  const peak = Math.max(...eq.bands) + eq.preamp;
  const path = eqCurvePath(eq.bands);

  return (
    <OverlayFrame align="center" width={900} className={`eq ${eq.enabled ? '' : 'eq-off'}`} label="Эквалайзер">
      <div className="ov-head eq-head">
        <div className="ov-title display">Эквалайзер</div>
        <label className="eq-onoff">
          <Switch on={eq.enabled} onChange={() => S.toggle()} label="Эквалайзер вкл/выкл" />
          <span>{eq.enabled ? 'Вкл' : 'Выкл'}</span>
        </label>
        <div className="ov-head-actions">
          <button className="btn btn-sm" onClick={() => S.reset()}>Сбросить</button>
          <CloseButton />
        </div>
      </div>

      <div className="eq-presets" role="radiogroup" aria-label="Пресеты">
        {presets.map((n) => (
          <button key={n} role="radio" aria-checked={eq.preset === n} className={`eq-chip ${eq.preset === n ? 'on' : ''}`} onClick={() => S.applyPreset(n)}>{n}</button>
        ))}
        {eq.preset === CUSTOM_PRESET && <button role="radio" aria-checked className="eq-chip on" tabIndex={-1}>Свой</button>}
      </div>

      <div className="eq-body">
        <div className="eq-preamp">
          <div className="eq-val mono">{fmtDb(eq.preamp)}</div>
          {/* Preamp is independent of presets (they define bands only), so it doesn't switch to «Свой». */}
          <VSlider value={eq.preamp} onChange={(v) => S.set({ preamp: snapDb(v) })} label="Preamp" neutral />
          <div className="eq-freq mono">PREAMP</div>
        </div>
        <div className="eq-div" />
        <div className="eq-scale mono" aria-hidden><span>+12</span><span>+6</span><span>0</span><span>−6</span><span>−12</span></div>
        <div className="eq-bands">
          <div className="eq-row">{eq.bands.map((v, i) => <div key={i} className="eq-val mono">{fmtDb(v)}</div>)}</div>
          <div className="eq-field">
            <div className="eq-grid" aria-hidden><i /><i /><i className="mid" /><i /><i /></div>
            <svg className="eq-curve" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden>
              {auto.curve && <path d={eqCurvePath(auto.curve.bandsDb)} className="eq-curve-auto" />}
              <path d={`${path} L1000 100 L0 100 Z`} className="eq-curve-fill" />
              <path d={path} className="eq-curve-line" />
            </svg>
            <div className="eq-sliders">
              {eq.bands.map((v, i) => <VSlider key={i} value={v} onChange={(x) => S.setBand(i, x)} label={`${EQ_LABELS[i]} Гц`} />)}
            </div>
          </div>
          <div className="eq-row">{EQ_FREQS.map((f, i) => <div key={f} className="eq-freq mono">{EQ_LABELS[i]}<span className="eq-unit">{f >= 1000 ? 'Hz' : ' Hz'}</span></div>)}</div>
        </div>
      </div>

      <AutoEqRow preset={eq.preset} auto={auto} />

      <div className="ov-foot eq-foot mono">
        <span>Тяните полосу · колесо ±0.5 dB · двойной клик сбрасывает в 0 dB</span>
        {clip
          ? <span className="eq-clip"><Icon name="warning" size={13} />Пиковое усиление +{peak.toFixed(1)} dB — уменьшите Preamp, чтобы избежать клиппинга</span>
          : <span>Запас по уровню в норме</span>}
      </div>
    </OverlayFrame>
  );
}

const MODES: Array<[AutoEqMode, string]> = [['off', 'Выкл'], ['playlist', 'По плейлистам'], ['album', 'По альбомам']];

/** Auto-EQ: mode («Выкл / По плейлистам / По альбомам»); playlist binding or album correction strength. */
function AutoEqRow({ preset, auto }: { preset: string; auto: ReturnType<typeof useActiveAutoEq> }) {
  const mode = useSettings((s) => s.autoEqMode);
  const strength = useSettings((s) => s.autoEqStrength);
  return (
    <div className="eq-auto">
      <div className="eq-auto-mode">
        <span className="eq-auto-title">Auto-EQ</span>
        <Segment value={mode} options={MODES} onChange={(v) => useSettings.getState().set({ autoEqMode: v })} label="Auto-EQ" />
      </div>
      {mode === 'playlist' && <PlaylistBind preset={preset} />}
      {mode === 'album' && (
        <div className="eq-bind eq-album">
          <span className="muted">Сила коррекции</span>
          <HSlider value={Math.round(strength * 100)} min={0} max={100} step={5} width={120} label="Сила коррекции"
            format={(v) => `${v} %`} onChange={(v) => useSettings.getState().set({ autoEqStrength: v / 100 })} />
          <span className="mono eq-pct">{Math.round(strength * 100)} %</span>
          {auto.albumId != null && (
            <button className="btn btn-sm eq-auto-album" title={explainLine(auto.info)} onClick={() => openAlbumEq(auto.albumId!)}>
              <i className="eq-auto-swatch" aria-hidden /><span className="ellipsis">Авто: {auto.albumTitle || 'альбом'}</span>
            </button>
          )}
        </div>
      )}
      <div className="eq-auto-hint muted">
        {mode === 'off' ? 'Пресеты и коррекция не переключаются автоматически'
          : mode === 'playlist' ? 'Привязанный пресет включается при запуске плейлиста'
          : 'Мягкое выравнивание тонального баланса каждого альбома по вашей библиотеке — поверх вашего EQ (тонкая линия на графике)'}
      </div>
    </div>
  );
}

function PlaylistBind({ preset }: { preset: string }) {
  const activeId = useUi((s) => s.activePlaylistId);
  const pl = usePlaylists((s) => s.list.find((p) => p.id === activeId));
  const custom = preset === CUSTOM_PRESET || !EQ_PRESETS[preset];
  const bound = !!pl?.eqPreset && pl.eqPreset === preset;
  const bind = async () => {
    if (!pl) return;
    const next = bound ? null : preset;
    await api.setPlaylistEqPreset(pl.id, next);
    await usePlaylists.getState().load();
    toast(next ? `«${pl.name}» → EQ ${next}` : `EQ-пресет отвязан от «${pl.name}»`);
  };
  if (!pl) return null;
  return (
    <div className="eq-bind">
      {pl.eqPreset && !bound && <span className="mono muted ellipsis">«{pl.name}»: {pl.eqPreset}</span>}
      <button className="btn btn-sm" disabled={custom && !bound} title={custom ? 'Сохраните кривую как пресет, чтобы привязать (выберите пресет)' : undefined} onClick={() => void bind()}>
        <span className="ellipsis" style={{ maxWidth: 280 }}>{bound ? `Отвязать от «${pl.name}»` : `Привязать${custom ? '' : ` «${preset}»`} к «${pl.name}»`}</span>
      </button>
    </div>
  );
}

/** Vertical dB slider: 4px track, fill from 0 dB to the knob, 28×12 knob (preamp: 26×12, `--tx`). */
const VSlider = memo(function VSlider({ value, onChange, label, neutral }: { value: number; onChange: (v: number) => void; label: string; neutral?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const rect = useRef<DOMRect | null>(null);
  const valRef = useRef(value); valRef.current = value;
  const cb = useRef(onChange); cb.current = onChange;
  // Native non-passive wheel listener so the modal doesn't scroll while adjusting.
  useEffect(() => {
    const el = ref.current!;
    const onWheel = (e: WheelEvent) => { e.preventDefault(); cb.current(valRef.current + (e.deltaY < 0 ? EQ_STEP : -EQ_STEP)); };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);
  const fromY = (y: number) => { const r = rect.current!; return (0.5 - (y - r.top) / r.height) * RANGE; };
  const k = ((EQ_MAX - value) / RANGE) * 100;
  return (
    <div
      ref={ref} className={`eq-slider ${neutral ? 'neutral' : ''}`} role="slider" tabIndex={0} aria-label={label} aria-orientation="vertical"
      aria-valuemin={EQ_MIN} aria-valuemax={EQ_MAX} aria-valuenow={value} aria-valuetext={`${fmtDb(value)} dB`}
      onPointerDown={(e) => { if (e.button !== 0) return; rect.current = e.currentTarget.getBoundingClientRect(); e.currentTarget.setPointerCapture(e.pointerId); e.currentTarget.focus(); onChange(fromY(e.clientY)); }}
      onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) onChange(fromY(e.clientY)); }}
      onDoubleClick={() => onChange(0)}
      onKeyDown={(e) => {
        const d = e.key === 'ArrowUp' || e.key === 'ArrowRight' ? EQ_STEP : e.key === 'ArrowDown' || e.key === 'ArrowLeft' ? -EQ_STEP : e.key === 'PageUp' ? 3 : e.key === 'PageDown' ? -3 : 0;
        if (d) { e.preventDefault(); onChange(value + d); }
        else if (e.key === 'Home') { e.preventDefault(); onChange(EQ_MAX); }
        else if (e.key === 'End') { e.preventDefault(); onChange(EQ_MIN); }
        else if (e.key === '0' || e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); onChange(0); }
      }}
    >
      <div className="eq-track" />
      <div className="eq-fill" style={{ top: `${Math.min(50, k)}%`, height: `${(Math.abs(value) / RANGE) * 100}%` }} />
      <div className="eq-knob" style={{ top: `${k}%` }} />
    </div>
  );
});
