/**
 * Mute button + 96 px volume slider. Wheel over either changes ±5 %, double-click the slider → 100 %.
 * The slider fill/knob are painted through refs (no React render while dragging); backend writes are
 * throttled to one per frame.
 *
 * `compact` (window narrower than 700 px): only the speaker icon stays in the bar; clicking it opens a small
 * popover with mute + the same slider (Esc / click outside closes). The wheel over the icon still works.
 */
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '@/api';
import { Icon } from '@/components/Icon';
import { t, useT } from '@/i18n';
import { usePlayer } from '@/store/player';
import { setVolumeTo, targetVolume, wheelVolume } from './volumeStep';

const VOLUME_STEP = 0.05;
/** «72 %» (ru) / «72%» (en). */
const pctText = (v: number) => t('common.unit.percent', { v: String(v) });
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
// Every write goes through volumeStep.ts: quick steps (wheel, held keys) start from the value asked for last, not
// from the store, which lags behind the engine's throttled state events.
const setVol = (v: number) => void setVolumeTo(v);

/** Wheel needs a non-passive listener to preventDefault (React's onWheel is passive). */
function useVolumeWheel(ref: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = ref.current; if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.deltaY) return;
      e.preventDefault();
      wheelVolume(e, VOLUME_STEP);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [ref]);
}

const volIcon = (muted: boolean, volume: number) => (muted || volume === 0 ? 'volMute' : volume < 0.5 ? 'volLow' : 'volHigh');

const MuteButton = memo(function MuteButton() {
  const t = useT();
  const muted = usePlayer((s) => s.muted);
  const icon = usePlayer((s) => volIcon(s.muted, s.volume));
  return (
    <button className={`icon-btn tr-mute ${muted ? 'is-muted' : ''}`} title={muted ? t('player.volume.unmute') : t('player.volume.mute')} aria-pressed={muted} onClick={() => void api.setMuted(!muted)}>
      <Icon name={icon} />
    </button>
  );
});

/** The slider itself. Keys: ← → ↑ ↓ ±5 %, PgUp / PgDn ±20 %, Home / End = 0 / 100 %. */
const VolumeSlider = memo(function VolumeSlider({ autoFocus }: { autoFocus?: boolean }) {
  const t = useT();
  const volume = usePlayer((s) => s.volume);
  const muted = usePlayer((s) => s.muted);
  const sliderRef = useRef<HTMLDivElement>(null);
  const fillRef = useRef<HTMLDivElement>(null);
  const knobRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ v: number; raf: number } | null>(null);

  const paint = (v: number) => {
    const pct = `${(clamp01(v) * 100).toFixed(2)}%`;
    if (fillRef.current) fillRef.current.style.width = pct;
    if (knobRef.current) knobRef.current.style.left = pct;
    if (sliderRef.current) { sliderRef.current.title = t('player.volume.label', { v: pctText(Math.round(v * 100)) }); sliderRef.current.ariaValueNow = String(Math.round(v * 100)); }
  };
  useLayoutEffect(() => { if (!drag.current) paint(volume); }, [volume, t]); // `t`: the tooltip is text
  useEffect(() => { if (autoFocus) sliderRef.current?.focus({ preventScroll: true }); }, [autoFocus]);

  const valueAt = (clientX: number) => { const r = sliderRef.current!.getBoundingClientRect(); return clamp01((clientX - r.left) / r.width); };
  const send = () => {
    const d = drag.current; if (!d || d.raf) return;
    d.raf = requestAnimationFrame(() => { if (drag.current) { drag.current.raf = 0; setVol(drag.current.v); } });
  };
  return (
    <div
      ref={sliderRef}
      className={`tr-vol-slider ${muted ? 'is-muted' : ''}`}
      role="slider" tabIndex={0} aria-label={t('player.volume.name')} aria-valuemin={0} aria-valuemax={100} aria-valuetext={pctText(Math.round(volume * 100))}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        const v = valueAt(e.clientX);
        drag.current = { v, raf: 0 }; paint(v); send();
      }}
      onPointerMove={(e) => { const d = drag.current; if (!d) return; d.v = valueAt(e.clientX); paint(d.v); send(); }}
      onPointerUp={() => { const d = drag.current; if (!d) return; cancelAnimationFrame(d.raf); drag.current = null; setVol(d.v); }}
      onLostPointerCapture={() => { const d = drag.current; if (d) { cancelAnimationFrame(d.raf); drag.current = null; setVol(d.v); } }}
      onDoubleClick={() => setVol(1)}
      onKeyDown={(e) => {
        const k = e.key;
        const from = targetVolume(); // held keys repeat faster than the engine answers
        const step = e.shiftKey ? 0.01 : VOLUME_STEP;
        const to = k === 'ArrowRight' || k === 'ArrowUp' ? from + step : k === 'ArrowLeft' || k === 'ArrowDown' ? from - step
          : k === 'PageUp' ? from + 0.2 : k === 'PageDown' ? from - 0.2 : k === 'Home' ? 0 : k === 'End' ? 1 : null;
        if (to == null || e.ctrlKey || e.altKey || e.metaKey) return;
        e.preventDefault(); // also stops the global seek / list hotkeys
        setVol(to);
      }}
    >
      <div className="tr-vol-track" />
      <div ref={fillRef} className="tr-vol-fill" />
      <div ref={knobRef} className="tr-vol-knob" />
    </div>
  );
});

export const Volume = memo(function Volume({ compact = false }: { compact?: boolean }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  useVolumeWheel(wrapRef);
  if (compact) return <div ref={wrapRef} className="tr-vol tr-vol-compact"><VolumePopover /></div>;
  return (
    <div ref={wrapRef} className="tr-vol">
      <MuteButton />
      <VolumeSlider />
    </div>
  );
});

/** Narrow windows: speaker icon → popover with mute + slider + percentage. */
function VolumePopover() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const icon = usePlayer((s) => volIcon(s.muted, s.volume));
  const pct = usePlayer((s) => Math.round(s.volume * 100));
  const muted = usePlayer((s) => s.muted);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault(); e.stopPropagation(); // before the global Esc (which would blur / close other layers)
      setOpen(false); ref.current?.querySelector<HTMLElement>('.tr-mute')?.focus();
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', close);
    return () => { document.removeEventListener('pointerdown', onDown, true); document.removeEventListener('keydown', onKey, true); window.removeEventListener('blur', close); };
    function close() { setOpen(false); }
  }, [open]);
  return (
    <div ref={ref} className="tr-vol-anchor">
      <button className={`icon-btn tr-mute ${muted ? 'is-muted' : ''}`} aria-haspopup="dialog" aria-expanded={open}
        title={t(muted ? 'player.volume.popTipMuted' : 'player.volume.popTip', { v: pctText(pct) })} aria-label={t('player.volume.label', { v: pctText(pct) })}
        onClick={() => setOpen((v) => !v)}>
        <Icon name={icon} />
      </button>
      {open && (
        <div className="tr-vol-pop surface" role="dialog" aria-label={t('player.volume.name')}>
          <MuteButton />
          <VolumeSlider autoFocus />
          <span className="tr-vol-pct mono">{pctText(pct)}</span>
        </div>
      )}
    </div>
  );
}
