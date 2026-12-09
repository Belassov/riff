/**
 * Shared building blocks for overlay layers: backdrop + focus trap + focus return, toggles, segments, sliders.
 * Motion rule (DESIGN_BRIEF §4.5 + task): overlays appear with a 120 ms opacity fade only.
 */
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as RKeyboardEvent, type ReactNode } from 'react';
import { Icon } from '@/components/Icon';
import { useT } from '@/i18n';
import { motionOn } from '@/lib/motion';
import { closeOverlay } from '@/store/ui';

/** A motion token (`--dur-2` …) in ms; 0 when motion is off (settings / prefers-reduced-motion). */
export function motionMs(token: '--dur-1' | '--dur-2' | '--dur-3' | '--dur-4'): number {
  if (!motionOn()) return 0;
  const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(token));
  return Number.isFinite(v) ? v : 0;
}

/**
 * Keep the last non-null `value` rendered for an exit animation (`--dur-2`) after it becomes null.
 * Interruptible: a new non-null value shows immediately (no waiting for the exit to finish).
 */
export function usePresence<T>(value: T | null): { shown: T | null; leaving: boolean; gen: number } {
  const [st, setSt] = useState<{ shown: T | null; leaving: boolean; gen: number }>({ shown: value, leaving: false, gen: 0 });
  // Reopening during the exit → a fresh instance (`gen` is meant as a React key), not the fading one.
  if (value !== null && (st.shown !== value || st.leaving)) setSt({ shown: value, leaving: false, gen: st.gen + 1 });
  else if (value === null && st.shown !== null && !st.leaving) setSt({ ...st, leaving: true });
  useEffect(() => {
    if (!st.leaving) return;
    const ms = motionMs('--dur-2');
    const done = () => setSt((cur) => (cur.leaving ? { shown: null, leaving: false, gen: cur.gen } : cur));
    if (!ms) { done(); return; }
    const id = setTimeout(done, ms);
    return () => clearTimeout(id);
  }, [st.leaving]);
  return st;
}

/** True inside an overlay that is playing its exit animation (set by the presence wrapper). */
export const LeavingContext = createContext(false);

// (`tabindex="-1"` is excluded for every kind: a roving tab strip — the settings tabs — is ONE Tab stop, arrows do the rest)
const FOCUSABLE = ['button:not([disabled])', 'input:not([disabled])', 'select:not([disabled])', 'textarea:not([disabled])', '[tabindex]', 'a[href]', 'summary'].map((s) => `${s}:not([tabindex="-1"])`).join(',');

/**
 * Focus trap + focus return for a modal surface. Focuses `[data-autofocus]` (or the surface) on mount,
 * restores the previously focused element on unmount.
 */
export function useFocusTrap(ref: React.RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const el = ref.current;
    if (el) {
      const auto = el.querySelector<HTMLElement>('[data-autofocus]');
      (auto ?? el).focus({ preventScroll: true });
      if (auto instanceof HTMLInputElement) auto.select();
    }
    return () => {
      // Give focus back only if nobody took it meanwhile (the surface is inert while it fades out).
      const a = document.activeElement;
      if (prev && prev.isConnected && (!a || a === document.body || el?.contains(a))) prev.focus({ preventScroll: true });
    };
  }, [ref]);
}

/** Keyboard handling shared by modal surfaces: Tab cycles inside; keys aimed at controls don't leak to global hotkeys. */
export function trapKeys(e: RKeyboardEvent<HTMLElement>) {
  if (e.key === 'Tab') {
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null || x === document.activeElement);
    if (!items.length) { e.preventDefault(); return; }
    const i = items.indexOf(document.activeElement as HTMLElement);
    const next = e.shiftKey ? (i <= 0 ? items.length - 1 : i - 1) : (i === -1 || i === items.length - 1 ? 0 : i + 1);
    e.preventDefault(); items[next].focus();
    return;
  }
  const t = e.target as HTMLElement;
  const onControl = t !== e.currentTarget && t.matches('button,[role="slider"],[role="tab"],[role="option"],input,select,textarea,a');
  // Space/Enter/arrows on a focused control act on that control only (not play/pause, seek …).
  if (onControl && (e.key === ' ' || e.key === 'Enter' || e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End' || e.key === 'PageUp' || e.key === 'PageDown' || e.key === 'Backspace' || e.key === 'Delete')) e.stopPropagation();
}

interface FrameProps {
  /** 'center' (EQ, settings…), 'top' (palette, 11vh), 'right' (drawer). */
  align: 'center' | 'top' | 'right';
  width: number;
  className?: string;
  label: string;
  children: ReactNode;
  onClose?: () => void;
  z?: number;
  style?: CSSProperties;
}

/** Backdrop (`--ov`) + surface. Click on the backdrop closes. */
export function OverlayFrame({ align, width, className, label, children, onClose = closeOverlay, z, style }: FrameProps) {
  const ref = useRef<HTMLDivElement>(null);
  const downOnBackdrop = useRef(false);
  const leaving = useContext(LeavingContext);
  useFocusTrap(ref);
  return (
    <div
      className={`ov-backdrop ov-${align} ${leaving ? 'ov-leaving' : ''}`}
      inert={leaving}
      style={z ? { zIndex: z } : undefined}
      onPointerDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (e.target === e.currentTarget && downOnBackdrop.current) onClose(); }}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        className={`ov-surface ${className ?? ''}`}
        style={{ width: `min(${width}px, 100%)`, ...style }}
        onKeyDown={trapKeys}
      >
        {children}
      </div>
    </div>
  );
}

export function CloseButton({ onClick = closeOverlay, size = 32 }: { onClick?: () => void; size?: number }) {
  const t = useT();
  return (
    <button className="icon-btn" style={{ width: size, height: size }} title={t('overlays.closeTitle')} aria-label={t('common.action.close')} onClick={onClick}>
      <Icon name="close" size={16} />
    </button>
  );
}

/** 36×20 switch (DESIGN_BRIEF toggles; knob slides 150 ms). */
export function Switch({ on, onChange, label, disabled }: { on: boolean; onChange: (v: boolean) => void; label?: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled}
      className={`ov-switch ${on ? 'on' : ''}`} onClick={() => onChange(!on)} />
  );
}

/** Full-width settings row: label (+hint) on the left, switch on the right; whole row clickable. */
export function ToggleRow({ label, hint, on, onChange, disabled }: { label: string; hint?: ReactNode; on: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} className="ov-toggle-row" disabled={disabled} onClick={() => onChange(!on)}>
      <span className="ov-toggle-text">
        <span className="ellipsis">{label}</span>
        {hint && <span className="ov-toggle-hint">{hint}</span>}
      </span>
      <span className={`ov-switch ${on ? 'on' : ''}`} aria-hidden />
    </button>
  );
}

/** Segmented control (Тёмная / Светлая, Компактно / Средне …). Arrows move between choices without leaking to global seek. */
export function Segment<T extends string>({ value, options, onChange, label, disabled }: { value: T; options: Array<[T, string]>; onChange: (v: T) => void; label?: string; disabled?: boolean }) {
  return (
    <div className={`ov-seg${disabled ? ' is-disabled' : ''}`} role="radiogroup" aria-label={label} aria-disabled={disabled || undefined}
      onKeyDown={(e) => {
        if (disabled || !options.length) return;
        const i = options.findIndex(([k]) => k === value);
        const next = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? (i + 1) % options.length
          : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? (i <= 0 ? options.length - 1 : i - 1)
            : e.key === 'Home' ? 0 : e.key === 'End' ? options.length - 1 : -1;
        if (next < 0) return;
        e.preventDefault(); e.stopPropagation();
        onChange(options[next][0]);
        e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
      }}>
      {options.map(([k, l]) => (
        <button key={k} type="button" role="radio" aria-checked={value === k} className={value === k ? 'on' : ''} disabled={disabled} onClick={() => onChange(k)}>{l}</button>
      ))}
    </div>
  );
}

/** Horizontal slider (volume-style: 4px track, `--tx` fill, 12px knob). Keyboard: ←→ step, PgUp/PgDn ×5. */
export function HSlider({ value, min, max, step, onChange, label, format, width }: {
  value: number; min: number; max: number; step: number; onChange: (v: number) => void; label: string; format?: (v: number) => string; width?: number | string;
}) {
  const rectRef = useRef<DOMRect | null>(null);
  const clamp = (v: number) => Math.max(min, Math.min(max, Math.round(v / step) * step));
  const fromX = (x: number) => { const r = rectRef.current!; return clamp(min + ((x - r.left) / r.width) * (max - min)); };
  const pct = ((value - min) / (max - min)) * 100;
  return (
    <div
      className="ov-hslider" role="slider" tabIndex={0} aria-label={label} aria-valuemin={min} aria-valuemax={max} aria-valuenow={value}
      aria-valuetext={format ? format(value) : String(value)} style={{ width }}
      onPointerDown={(e) => { rectRef.current = e.currentTarget.getBoundingClientRect(); e.currentTarget.setPointerCapture(e.pointerId); onChange(fromX(e.clientX)); }}
      onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) onChange(fromX(e.clientX)); }}
      onKeyDown={(e) => {
        const d = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? step : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -step : e.key === 'PageUp' ? step * 5 : e.key === 'PageDown' ? -step * 5 : 0;
        if (d) { e.preventDefault(); onChange(clamp(value + d)); }
        else if (e.key === 'Home') { e.preventDefault(); onChange(min); } else if (e.key === 'End') { e.preventDefault(); onChange(max); }
      }}
    >
      <div className="ov-hslider-track" />
      <div className="ov-hslider-fill" style={{ width: `${pct}%` }} />
      <div className="ov-hslider-knob" style={{ left: `${pct}%` }} />
    </div>
  );
}
