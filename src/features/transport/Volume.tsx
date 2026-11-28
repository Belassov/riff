/**
 * Mute button + 96 px volume slider. Wheel over either changes ±5 %, double-click the slider → 100 %.
 * The slider fill/knob are painted through refs (no React render while dragging); backend writes are
 * throttled to one per frame.
 */
import { memo, useEffect, useLayoutEffect, useRef } from 'react';
import { api } from '@/api';
import { Icon } from '@/components/Icon';
import { usePlayer } from '@/store/player';

export const VOLUME_STEP = 0.05;
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

export const Volume = memo(function Volume() {
  const volume = usePlayer((s) => s.volume);
  const muted = usePlayer((s) => s.muted);
  const wrapRef = useRef<HTMLDivElement>(null);
  const sliderRef = useRef<HTMLDivElement>(null);
  const fillRef = useRef<HTMLDivElement>(null);
  const knobRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ v: number; raf: number } | null>(null);

  const paint = (v: number) => {
    const pct = `${(clamp01(v) * 100).toFixed(2)}%`;
    if (fillRef.current) fillRef.current.style.width = pct;
    if (knobRef.current) knobRef.current.style.left = pct;
    if (sliderRef.current) { sliderRef.current.title = `Громкость ${Math.round(v * 100)}%`; sliderRef.current.ariaValueNow = String(Math.round(v * 100)); }
  };
  useLayoutEffect(() => { if (!drag.current) paint(volume); }, [volume]);

  // Wheel needs a non-passive listener to preventDefault (React's onWheel is passive).
  useEffect(() => {
    const el = wrapRef.current!;
    const onWheel = (e: WheelEvent) => {
      if (!e.deltaY) return;
      e.preventDefault();
      const v = usePlayer.getState().volume;
      void api.setVolume(clamp01(Math.round((v + (e.deltaY < 0 ? VOLUME_STEP : -VOLUME_STEP)) * 100) / 100));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const valueAt = (clientX: number) => { const r = sliderRef.current!.getBoundingClientRect(); return clamp01((clientX - r.left) / r.width); };
  const send = () => {
    const d = drag.current; if (!d || d.raf) return;
    d.raf = requestAnimationFrame(() => { if (drag.current) { drag.current.raf = 0; void api.setVolume(drag.current.v); } });
  };

  const icon = muted || volume === 0 ? 'volMute' : volume < 0.5 ? 'volLow' : 'volHigh';
  return (
    <div ref={wrapRef} className="tr-vol">
      <button className={`icon-btn tr-mute ${muted ? 'is-muted' : ''}`} title={muted ? 'Включить звук (M)' : 'Без звука (M)'} aria-pressed={muted} onClick={() => void api.setMuted(!muted)}>
        <Icon name={icon} />
      </button>
      <div
        ref={sliderRef}
        className={`tr-vol-slider ${muted ? 'is-muted' : ''}`}
        role="slider" tabIndex={0} aria-label="Громкость" aria-valuemin={0} aria-valuemax={100}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          const v = valueAt(e.clientX);
          drag.current = { v, raf: 0 }; paint(v); send();
        }}
        onPointerMove={(e) => { const d = drag.current; if (!d) return; d.v = valueAt(e.clientX); paint(d.v); send(); }}
        onPointerUp={() => { const d = drag.current; if (!d) return; cancelAnimationFrame(d.raf); drag.current = null; void api.setVolume(d.v); }}
        onLostPointerCapture={() => { const d = drag.current; if (d) { cancelAnimationFrame(d.raf); drag.current = null; void api.setVolume(d.v); } }}
        onDoubleClick={() => void api.setVolume(1)}
        onKeyDown={(e) => {
          const delta = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? VOLUME_STEP : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -VOLUME_STEP : 0;
          if (!delta) return;
          e.preventDefault(); // also stops the global seek hotkeys
          void api.setVolume(clamp01(Math.round((volume + delta) * 100) / 100));
        }}
      >
        <div className="tr-vol-track" />
        <div ref={fillRef} className="tr-vol-fill" />
        <div ref={knobRef} className="tr-vol-knob" />
      </div>
    </div>
  );
});
