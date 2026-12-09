/** Compact equalizer (right panel tab): preset menu, on/off, 10 vertical sliders. «Развернуть» lives in the tab bar. */
import { memo, useEffect, useRef, useState } from 'react';
import { Icon } from '@/components/Icon';
import { useT } from '@/i18n';
import { EQ_LABELS, EQ_MAX, EQ_MIN, EQ_PRESETS, EQ_STEP, eqFreqLabel } from '@/lib/eq';
import { explainLine, useActiveAutoEq } from '@/store/autoEq';
import { CUSTOM_PRESET, ensureEqLoaded, presetLabel, useEq } from '@/store/eq';
import { useSettings } from '@/store/settings';
import { openAlbumEq } from '@/store/ui';

const RANGE = EQ_MAX - EQ_MIN;
const fmtDb = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)}`;

export function EqTab() {
  const t = useT();
  useEffect(ensureEqLoaded, []);
  const enabled = useEq((s) => s.eq.enabled);
  return (
    <div className={`np-eq ${enabled ? '' : 'off'}`}>
      <div className="np-eq-head">
        <PresetMenu />
        <button className="np-eq-onoff" title={t('eq.toggleTitle')} aria-pressed={enabled} onClick={() => useEq.getState().toggle()}>
          {enabled ? t('common.state.on') : t('common.state.off')}<span className={`toggle ${enabled ? 'on' : ''}`} />
        </button>
      </div>
      <AutoEqLine />
      <EqSliders />
    </div>
  );
}

/** «Авто: <альбом>» — the album Auto-EQ applied on top of this EQ (mode «по альбомам»); click → album panel. */
const AutoEqLine = memo(function AutoEqLine() {
  const t = useT();
  const a = useActiveAutoEq();
  if (a.albumId == null) return null;
  const peak = a.curve ? Math.max(...a.curve.bandsDb.map(Math.abs)) : 0;
  return (
    <button className="np-eq-auto" title={explainLine(a.info)} onClick={() => openAlbumEq(a.albumId!)}>
      <i className="np-eq-auto-swatch" aria-hidden />
      <span className="ellipsis">{t('eq.auto.line', { title: a.albumTitle || t('eq.auto.albumFallback') })}</span>
      <span className="mono">{!a.info ? '…' : a.curve ? t('common.unit.db', { v: `±${peak.toFixed(1)}` }) : t('eq.auto.noCorrection')}</span>
    </button>
  );
});

/** Custom-styled preset dropdown (native <select> popups can't be themed). */
const PresetMenu = memo(function PresetMenu() {
  const t = useT();
  const preset = useEq((s) => s.eq.preset);
  const customPresets = useSettings((s) => s.customEqPresets);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); setOpen(false); ref.current?.querySelector<HTMLElement>('.np-preset-btn')?.focus(); } };
    // Keyboard: the current preset takes focus, ↑ ↓ Home End walk the options, Enter / Space choose (native click).
    ref.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"], [role="option"]')?.focus();
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown, true); document.removeEventListener('keydown', onKey); };
  }, [open]);
  const names = [...Object.keys(EQ_PRESETS), ...Object.keys(customPresets)];
  return (
    <div ref={ref} className="np-preset">
      <button className="np-preset-btn" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="ellipsis">{presetLabel(preset)}</span>
        <Icon name="chevronDown" size={12} style={{ strokeWidth: 2.4 }} />
      </button>
      {open && (
        <div className="np-preset-list surface" role="listbox" aria-label={t('eq.presetAria')} onKeyDown={(e) => {
          const opts = [...e.currentTarget.querySelectorAll<HTMLElement>('button[role="option"]')];
          const i = opts.indexOf(document.activeElement as HTMLElement);
          const to = e.key === 'ArrowDown' ? Math.min(opts.length - 1, i + 1) : e.key === 'ArrowUp' ? Math.max(0, i - 1) : e.key === 'Home' ? 0 : e.key === 'End' ? opts.length - 1 : -1;
          if (to < 0) { if (e.key === 'Tab') setOpen(false); return; }
          e.preventDefault(); e.stopPropagation(); opts[to]?.focus();
        }}>
          {preset === CUSTOM_PRESET && <div className="np-preset-item active" aria-selected>{t('eq.custom')}<Icon name="check" size={14} /></div>}
          {names.map((n) => (
            <button key={n} role="option" aria-selected={n === preset} className={`np-preset-item ${n === preset ? 'active' : ''}`}
              onClick={() => { useEq.getState().applyPreset(n); setOpen(false); ref.current?.querySelector<HTMLElement>('.np-preset-btn')?.focus(); }}>
              {n}{n === preset && <Icon name="check" size={14} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
});

const EqSliders = memo(function EqSliders() {
  const t = useT();
  const bands = useEq((s) => s.eq.bands);
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ i: number; rect: DOMRect } | null>(null);

  // Wheel over a band = ±0.5 dB — but never as a side effect of scrolling the panel: when the tab can scroll, the
  // wheel adjusts only a focused slider or one the pointer has rested on (≥300 ms, and not mid-scroll).
  useEffect(() => {
    const el = ref.current!;
    let over: Element | null = null, enteredAt = 0, lastScroll = 0;
    const onOver = (e: PointerEvent) => {
      const col = (e.target as HTMLElement).closest('[data-band]');
      if (col !== over) { over = col; enteredAt = performance.now(); }
    };
    const onWheel = (e: WheelEvent) => {
      const col = (e.target as HTMLElement).closest<HTMLElement>('[data-band]'); if (!col || !e.deltaY) return;
      const sc = el.closest<HTMLElement>('.np-body'), now = performance.now();
      const scrollable = !!sc && sc.scrollHeight > sc.clientHeight + 1;
      if (col !== over) { over = col; enteredAt = now; } // the panel scrolled the slider under a resting pointer
      if (scrollable && document.activeElement !== col && (now - enteredAt < 300 || now - lastScroll < 400)) { lastScroll = now; return; }
      e.preventDefault();
      const i = Number(col.dataset.band), s = useEq.getState();
      s.setBand(i, s.eq.bands[i] + (e.deltaY < 0 ? EQ_STEP : -EQ_STEP));
    };
    el.addEventListener('pointerover', onOver);
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => { el.removeEventListener('pointerover', onOver); el.removeEventListener('wheel', onWheel); };
  }, []);

  const valueAt = (y: number, r: DOMRect) => EQ_MAX - Math.max(0, Math.min(1, (y - r.top) / r.height)) * RANGE;

  return (
    <div ref={ref} className="np-eq-sliders">
      {bands.map((v, i) => {
        const knob = ((EQ_MAX - v) / RANGE) * 100;
        const fillTop = v >= 0 ? knob : 50, fillH = (Math.abs(v) / RANGE) * 100;
        return (
          <div key={i} className="np-eq-col">
            <div
              data-band={i}
              className="np-eq-slider"
              title={t('eq.bandTitle', { freq: eqFreqLabel(i), db: t('common.unit.db', { v: fmtDb(v) }) })}
              role="slider" tabIndex={0} aria-label={eqFreqLabel(i)} aria-valuemin={EQ_MIN} aria-valuemax={EQ_MAX} aria-valuenow={v}
              onKeyDown={(e) => {
                const d = e.key === 'ArrowUp' || e.key === 'ArrowRight' ? EQ_STEP : e.key === 'ArrowDown' || e.key === 'ArrowLeft' ? -EQ_STEP : e.key === 'PageUp' ? 3 : e.key === 'PageDown' ? -3 : 0;
                if (d) { e.preventDefault(); e.stopPropagation(); useEq.getState().setBand(i, v + d); }
                else if (e.key === 'Home' || e.key === 'End' || e.key === '0') { e.preventDefault(); e.stopPropagation(); useEq.getState().setBand(i, e.key === 'Home' ? EQ_MAX : e.key === 'End' ? EQ_MIN : 0); }
              }}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                const rect = e.currentTarget.getBoundingClientRect();
                drag.current = { i, rect };
                useEq.getState().setBand(i, valueAt(e.clientY, rect));
              }}
              onPointerMove={(e) => { const d = drag.current; if (d && d.i === i) useEq.getState().setBand(i, valueAt(e.clientY, d.rect)); }}
              onPointerUp={() => { drag.current = null; }}
              onLostPointerCapture={() => { drag.current = null; }}
              onDoubleClick={() => useEq.getState().setBand(i, 0)}
            >
              <div className="np-eq-track" />
              <div className="np-eq-zero" />
              <div className="np-eq-fill" style={{ top: `${fillTop}%`, height: `${fillH}%` }} />
              <div className="np-eq-knob" style={{ top: `${knob}%` }} />
            </div>
            <div className="np-eq-freq mono">{EQ_LABELS[i]}</div>
          </div>
        );
      })}
    </div>
  );
});
