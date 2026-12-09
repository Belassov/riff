/**
 * Full equalizer modal (900 px) — DESIGN_BRIEF §3.9. State: `useEq` (src/store/eq.ts, debounced writes).
 * Sliders: drag / wheel / ↑↓ (0.5 dB) / PgUp-PgDn (3 dB) / Home-End; double-click → 0 dB.
 */
import { memo, useEffect, useRef } from 'react';
import { api } from '@/api';
import { t as tr, useT } from '@/i18n';
import { Icon } from '@/components/Icon';
import { EQ_FREQS, EQ_MAX, EQ_MIN, EQ_PRESETS, EQ_STEP, eqFreqLabel, isClipping } from '@/lib/eq';
import type { AutoEqMode } from '@/api/types';
import { explainLine, useActiveAutoEq } from '@/store/autoEq';
import { CUSTOM_PRESET, isBuiltInPreset, resolveEqPreset, snapDb, useEq } from '@/store/eq';
import { usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { askInput, openAlbumEq, toast, useUi } from '@/store/ui';
import { resetEq } from '@/features/nowplaying/eqActions';
import { CloseButton, HSlider, OverlayFrame, Segment, Switch } from './shared';

const RANGE = EQ_MAX - EQ_MIN;
// Stable slider handlers (VSlider is memo: a drag re-renders one slider, not all eleven).
const setBand = (v: number, i: number) => useEq.getState().setBand(i, v);
// Preamp is independent of presets (they define bands only), so it doesn't switch to «Свой».
const setPreamp = (v: number) => useEq.getState().set({ preamp: snapDb(v) });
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
  const t = useT();
  const eq = useEq((s) => s.eq);
  const customPresets = useSettings((s) => s.customEqPresets);
  const auto = useActiveAutoEq();
  // Reload on open: Auto-EQ (actions.playTracks) writes the backend directly.
  useEffect(() => { void useEq.getState().load(); }, []);
  const S = useEq.getState();
  const builtIn = Object.keys(EQ_PRESETS);
  const userNames = Object.keys(customPresets);
  const clip = isClipping(eq.bands, eq.preamp);
  const peak = Math.max(...eq.bands) + eq.preamp;
  const path = eqCurvePath(eq.bands);

  const savePreset = async () => {
    const suggested = eq.preset !== CUSTOM_PRESET && !isBuiltInPreset(eq.preset) ? eq.preset : '';
    const raw = await askInput(t('eq.savePresetTitle'), suggested, t('common.action.save'));
    const name = raw?.trim();
    if (!name) return;
    if (name === CUSTOM_PRESET || isBuiltInPreset(name)) { toast(t('eq.savePresetReserved')); return; }
    S.saveCustomPreset(name);
    toast(t('eq.presetSaved', { name }));
  };
  const removePreset = (name: string) => {
    S.deleteCustomPreset(name);
    toast(t('eq.presetDeleted', { name }));
  };

  return (
    <OverlayFrame align="center" width={900} className={`eq ${eq.enabled ? '' : 'eq-off'}`} label={t('eq.title')}>
      <div className="ov-head eq-head">
        <div className="ov-title display">{t('eq.title')}</div>
        <label className="eq-onoff">
          <Switch on={eq.enabled} onChange={() => S.toggle()} label={t('eq.onOffLabel')} />
          <span>{eq.enabled ? t('common.state.on') : t('common.state.off')}</span>
        </label>
        <div className="ov-head-actions">
          <button className="btn btn-sm" title={t('eq.resetTitle')} onClick={resetEq}>{t('common.action.reset')}</button>
          <CloseButton />
        </div>
      </div>

      <div className="eq-presets" role="radiogroup" aria-label={t('eq.presets')}>
        {builtIn.map((n) => (
          <button key={n} role="radio" aria-checked={eq.preset === n} className={`eq-chip ${eq.preset === n ? 'on' : ''}`} onClick={() => S.applyPreset(n)}>{n}</button>
        ))}
        {userNames.map((n) => (
          <span key={n} className={`eq-chip-wrap ${eq.preset === n ? 'on' : ''}`}>
            <button role="radio" aria-checked={eq.preset === n} className={`eq-chip eq-chip-user ${eq.preset === n ? 'on' : ''}`}
              onClick={() => S.applyPreset(n)}
              onContextMenu={(e) => {
                e.preventDefault();
                useUi.setState({ menu: { kind: 'custom', x: e.clientX, y: e.clientY, title: n, items: [{ label: t('common.action.delete'), tone: 'accent', run: () => removePreset(n) }] } });
              }}>{n}</button>
            <button type="button" className="eq-chip-del" title={t('eq.deletePreset')} aria-label={t('eq.deletePreset')} onClick={() => removePreset(n)}>
              <Icon name="close" size={11} />
            </button>
          </span>
        ))}
        {eq.preset === CUSTOM_PRESET && <button role="radio" aria-checked className="eq-chip on" tabIndex={-1}>{t('eq.custom')}</button>}
        <button type="button" className="eq-chip eq-chip-add" title={t('eq.savePresetTitle')} onClick={() => void savePreset()}>
          <Icon name="plus" size={12} />{t('eq.savePreset')}
        </button>
      </div>

      <div className="eq-body">
        <div className="eq-preamp">
          <div className="eq-val mono">{fmtDb(eq.preamp)}</div>
          <VSlider value={eq.preamp} onChange={setPreamp} label={t('eq.preamp')} neutral />
          <div className="eq-freq mono" title={t('eq.preamp')}>{t('eq.preamp').toUpperCase()}</div>
        </div>
        <div className="eq-div" />
        <div className="eq-scale mono" aria-hidden><span>+12</span><span>+6</span><span>0</span><span>−6</span><span>−12</span></div>
        <div className="eq-bands">
          <div className="eq-row">{eq.bands.map((v, i) => <div key={i} className="eq-val mono">{fmtDb(v)}</div>)}</div>
          <div className="eq-field">
            <div className="eq-grid" aria-hidden><i /><i /><i className="mid" /><i /><i /></div>
            <svg className="eq-curve" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden>
              {auto.curve && <path d={eqCurvePath(auto.curve.bandsDb)} className="eq-curve-auto" />}
              {/* fill between the curve and the 0 dB line (a flat EQ shows no slab) */}
              <path d={`${path} L1000 50 L0 50 Z`} className="eq-curve-fill" />
              <path d={path} className="eq-curve-line" />
            </svg>
            <div className="eq-sliders">
              {eq.bands.map((v, i) => <VSlider key={i} index={i} value={v} onChange={setBand} label={eqFreqLabel(i)} />)}
            </div>
          </div>
          <div className="eq-row">{EQ_FREQS.map((f) => <div key={f} className="eq-freq mono">{f >= 1000 ? f / 1000 : f}{f >= 1000 && <span className="eq-k">k</span>}<span className="eq-unit">{f >= 1000 ? t('eq.unitKhz') : t('eq.unitHz')}</span></div>)}</div>
        </div>
      </div>

      <AutoEqRow preset={eq.preset} auto={auto} />

      <div className="ov-foot eq-foot mono">
        <span>{t('eq.hint')}</span>
        {clip
          ? <span className="eq-clip"><Icon name="warning" size={13} />{t('eq.clip', { peak: peak.toFixed(1) })}</span>
          : <span>{t('eq.headroomOk')}</span>}
      </div>
    </OverlayFrame>
  );
}

const modes = (): Array<[AutoEqMode, string]> => [['off', tr('common.state.off')], ['playlist', tr('eq.auto.modePlaylist')], ['album', tr('eq.auto.modeAlbum')]];

/** Auto-EQ: mode («Выкл / По плейлистам / По альбомам»); playlist binding or album correction strength. */
function AutoEqRow({ preset, auto }: { preset: string; auto: ReturnType<typeof useActiveAutoEq> }) {
  const t = useT();
  const mode = useSettings((s) => s.autoEqMode);
  const strength = useSettings((s) => s.autoEqStrength);
  return (
    <div className="eq-auto">
      <div className="eq-auto-mode">
        <span className="eq-auto-title">{t('eq.auto.title')}</span>
        <Segment value={mode} options={modes()} onChange={(v) => useSettings.getState().set({ autoEqMode: v })} label={t('eq.auto.title')} />
      </div>
      {mode === 'playlist' && <PlaylistBind preset={preset} />}
      {mode === 'album' && (
        <div className="eq-bind eq-album">
          <span className="muted">{t('eq.auto.strength')}</span>
          <HSlider value={Math.round(strength * 100)} min={0} max={100} step={5} width={120} label={t('eq.auto.strength')}
            format={(v) => t('common.unit.percent', { v: String(v) })} onChange={(v) => useSettings.getState().set({ autoEqStrength: v / 100 })} />
          <span className="mono eq-pct">{t('common.unit.percent', { v: String(Math.round(strength * 100)) })}</span>
          {auto.albumId != null && (
            <button className="btn btn-sm eq-auto-album" title={explainLine(auto.info)} onClick={() => openAlbumEq(auto.albumId!)}>
              <i className="eq-auto-swatch" aria-hidden /><span className="ellipsis">{t('eq.auto.line', { title: auto.albumTitle || t('eq.auto.albumFallback') })}</span>
            </button>
          )}
        </div>
      )}
      <div className="eq-auto-hint muted">
        {mode === 'off' ? t('eq.auto.hintOff')
          : mode === 'playlist' ? t('eq.auto.hintPlaylist')
          : t('eq.auto.hintAlbum')}
      </div>
    </div>
  );
}

function PlaylistBind({ preset }: { preset: string }) {
  const t = useT();
  const activeId = useUi((s) => s.activePlaylistId);
  const pl = usePlaylists((s) => s.list.find((p) => p.id === activeId));
  const custom = preset === CUSTOM_PRESET || !resolveEqPreset(preset);
  const bound = !!pl?.eqPreset && pl.eqPreset === preset;
  const bind = async () => {
    if (!pl) return;
    const next = bound ? null : preset;
    await api.setPlaylistEqPreset(pl.id, next);
    await usePlaylists.getState().load();
    toast(next ? tr('eq.toast.bound', { preset: next, name: pl.name }) : tr('eq.toast.unbound', { name: pl.name }));
  };
  if (!pl) return null;
  return (
    <div className="eq-bind">
      {pl.eqPreset && !bound && <span className="mono muted ellipsis">«{pl.name}»: {pl.eqPreset}</span>}
      <button className="btn btn-sm" disabled={custom && !bound} title={custom ? t('eq.bindCustomTitle') : undefined} onClick={() => void bind()}>
        <span className="ellipsis" style={{ maxWidth: 280 }}>{bound ? t('eq.unbind', { name: pl.name }) : custom ? t('eq.bind', { name: pl.name }) : t('eq.bindPreset', { preset, name: pl.name })}</span>
      </button>
    </div>
  );
}

/** Vertical dB slider: 4px track, fill from 0 dB to the knob, 28×12 knob (preamp: 26×12, `--tx`). */
const VSlider = memo(function VSlider({ value, onChange: change, index = -1, label, neutral }: { value: number; onChange: (v: number, index: number) => void; index?: number; label: string; neutral?: boolean }) {
  const t = useT();
  const onChange = (v: number) => change(v, index);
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
      aria-valuemin={EQ_MIN} aria-valuemax={EQ_MAX} aria-valuenow={value} aria-valuetext={t('common.unit.db', { v: fmtDb(value) })}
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
