/**
 * Waveform seekbar (DESIGN_BRIEF §3.7): 2 px bars on a 3 px step, played part `--acc`, rest `--mu` @ 38 %,
 * 2 px `--tx` playhead, 1 px hover preview line (fades) + time tooltip, click / drag to seek (pointer capture),
 * wheel ±5 s (Shift ±30 s).
 *
 * Beat pulse (user request; overrides the brief's "no glows" for this element only), setting
 * `wavePulse: off | soft | strong`, off only with Riff's «Анимации» switch (explicit choice beats OS reduced-motion):
 *   - beats are detected from the engine viz stream (wavePulse.ts: kick-weighted spectral flux + RMS rise,
 *     adaptive threshold, refractory) → envelope with ~10 ms attack and ~220 ms decay;
 *   - on a beat: a blurred `--acc` glow blooms behind the PLAYED part (strongest near the playhead), played bars
 *     in a ±40-bar region swell up to +35 % with a raised-cosine falloff, the playhead gets an accent halo, and
 *     the unplayed bars just ahead shimmer with the accent;
 *   - between beats the same region breathes with the live RMS.
 * The canvas overhangs the seekbar box by PAD px on every side so the glow isn't clipped; pointer events go to
 * the wrapper (the original box), so the hit area is unchanged.
 *
 * Perf: zero React renders per frame. Bars, glow (pre-blurred) and halo are pre-rendered layers rebuilt only on
 * size / theme / peaks change; a pulsing frame = 3–5 drawImage() + ≤81 fillRect (≈0.1–0.3 ms). Without pulse the
 * frame is skipped unless the playhead moved a device pixel. The rAF tick runs only while playing, hovering,
 * dragging or while an envelope is still decaying.
 */
import { memo, useEffect, useRef } from 'react';
import { api } from '@/api';
import type { TrackId } from '@/api/types';
import { addTick, fitCanvas, onThemeChange, palette, type CanvasSize, type Palette } from '@/lib/canvas';
import { motionOn } from '@/lib/motion';
import { formatTime } from '@/lib/format';
import { getPosition, usePlayer, vizRef } from '@/store/player';
import { useSettings } from '@/store/settings';
import { useVizStream } from '@/features/nowplaying/vizStream';
import { PulseDetector } from './wavePulse';
import { BAR_STEP, BAR_W, barCount, cachedWaveform, fracAt, loadWaveform, resamplePeaks, setScrub } from './waveData';

// ------------------------------------------------------------------ tuning (all the knobs in one place)
export const WAVE_PULSE = {
  // --- beat detection (replayed on real `riff-play --viz-dump` CSVs: metal / Aphex / acoustic / electro / hip-hop
  //     → 80–116 beats/min, envelope > 0.3 for 26–49 % of the time)
  detect: {
    lowBands: 10, // bands 0..9 ≈ 31–150 Hz = kick region
    lowWeight: 2, // kick flux weight vs. the rest of the spectrum
    rmsWeight: 2, // weight of the positive RMS rise
    thresholdK: 3, // threshold = running mean + K × running deviation
    floor: 0.06, // absolute minimum onset strength
    adaptTau: 1.5, // threshold memory, s
    refractory: 0.25, // min time between beats, s
    attack: 0.01, // envelope attack, s
    decay: 0.22, // envelope decay, s
    breatheTau: 0.1, // continuous RMS follower, s
  },
  /** Bars on each side of the playhead that swell (raised-cosine falloff). */
  region: 40,
  /** Max extra bar height on a full-strength beat (×, strong preset). */
  swell: 0.35,
  /** Extra bar height from the continuous RMS (×, strong preset). */
  breathe: 0.12,
  /** Unplayed bars ahead of the playhead that shimmer (fraction of `region`) and max accent alpha. */
  shimmerSpan: 0.4,
  shimmer: 0.55,
  /** Glow: blur radius (CSS px) and peak alpha, per mode (light themes: tighter + stronger). */
  glowDark: { blur: 6, alpha: 0.85 },
  glowLight: { blur: 3, alpha: 1 },
  /** Extra glow on the last `nearPx` CSS px before the playhead. */
  nearPx: 90,
  /** Playhead halo: blur radius (CSS px) and peak alpha. */
  halo: { blur: 5, alpha: 0.9 },
  /** Intensity presets multiply every amplitude above. */
  intensity: { off: 0, soft: 0.5, strong: 1 } as Record<'off' | 'soft' | 'strong', number>,
  /** Canvas overhang (CSS px) so the glow isn't clipped: normal / compact (mini player). */
  pad: 8,
  padCompact: 6,
  /** Compact (mini) scales every amplitude by this. */
  compactScale: 0.8,
};

// One detector shared by every waveform (only one is mounted at a time, but keep it frame-idempotent).
const detector = new PulseDetector(WAVE_PULSE.detect);
if (import.meta.env.DEV && typeof window !== 'undefined') (window as unknown as { riffPulse: unknown }).riffPulse = { detector, vizRef };
let lastVizAt = 0, lastStep = 0;
function updatePulse(now: number, enabled: boolean) {
  if (now === lastStep) return;
  const dt = lastStep ? Math.min(0.1, (now - lastStep) / 1000) : 1 / 60;
  lastStep = now;
  const f = vizRef.frame;
  const live = enabled && !!f && usePlayer.getState().status === 'playing' && performance.now() - vizRef.at < 250;
  if (live && vizRef.at !== lastVizAt) {
    detector.frame(f, lastVizAt ? (vizRef.at - lastVizAt) / 1000 : 1 / 60);
    lastVizAt = vizRef.at;
  }
  if (!enabled) { detector.reset(); return; }
  detector.step(dt, live);
}

// The user's explicit «Пульсация дорожки» choice wins over the OS reduced-motion hint (Windows reports it
// whenever system animation effects are off); only Riff's own «Анимации» switch turns the pulse off globally.
const pulseIntensity = () => (document.documentElement.dataset.motion !== 'off' ? WAVE_PULSE.intensity[useSettings.getState().wavePulse] ?? 0 : 0);

export const Waveform = memo(function Waveform({ className, compact }: { className?: string; compact?: boolean }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const pulseSetting = useSettings((s) => s.wavePulse !== 'off' && s.animations);
  // The pulse needs the viz stream even when the right-panel spectrum is hidden.
  useVizStream(pulseSetting);
  const PAD = compact ? WAVE_PULSE.padCompact : WAVE_PULSE.pad;

  useEffect(() => {
    const canvas = canvasRef.current!, wrap = wrapRef.current!, tip = tipRef.current!;
    const ctx = canvas.getContext('2d')!;
    const size: CanvasSize = { w: 0, h: 0, dpr: 1 };
    const played = document.createElement('canvas'), rest = document.createElement('canvas');
    const glow = document.createElement('canvas'), halo = document.createElement('canvas');
    const scale = compact ? WAVE_PULSE.compactScale : 1;

    let trackId: TrackId | null = null;
    let peaks: Float32Array | null = null;
    let bars: Float32Array | null = null;
    let layersDirty = true, dirty = true;
    let hoverX = -1, dragX = -1;
    let lastPx = -1, lastHover = -2;
    let removeTick: (() => void) | null = null;
    let light = false;
    // hover preview line fades in/out (~40 ms τ) instead of popping
    let hoverA = 0, hoverDrawX = -1, lastHoverA = -1, lastT = 0;
    let pulseOn = false;

    /** Seekbar box in CSS px (the canvas overhangs it by PAD on every side). */
    const W = () => Math.max(0, size.w - 2 * PAD), H = () => Math.max(0, size.h - 2 * PAD);

    const buildLayers = () => {
      layersDirty = false;
      const cw = canvas.width, ch = canvas.height, { dpr } = size, w = W(), h = H();
      for (const layer of [played, rest, glow]) { if (layer.width !== cw || layer.height !== ch) { layer.width = cw; layer.height = ch; } }
      const pc = played.getContext('2d')!, rc = rest.getContext('2d')!, gc = glow.getContext('2d')!;
      for (const c of [pc, rc, gc]) { c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, cw, ch); c.filter = 'none'; c.globalAlpha = 1; }
      if (!w || !h || trackId == null) return;
      const P = palette();
      light = document.documentElement.dataset.mode === 'light';
      const n = barCount(w);
      bars = peaks ? resamplePeaks(peaks, n) : null;
      pc.fillStyle = P.acc; rc.fillStyle = P.mu; rc.globalAlpha = 0.38;
      // Snap bars to device pixels so 2px bars stay crisp at 125/150 % scaling.
      const bw = Math.max(1, Math.round(BAR_W * dpr)), o = Math.round(PAD * dpr);
      for (let i = 0; i < n; i++) {
        const bh = Math.max(2, (bars ? bars[i] : 0) * h);
        const x = o + Math.round(i * BAR_STEP * dpr), y = o + Math.round(((h - bh) / 2) * dpr), hh = Math.max(1, Math.round(bh * dpr));
        pc.fillRect(x, y, bw, hh); rc.fillRect(x, y, bw, hh);
      }
      // Glow: the played bars, a bit taller, blurred once here (never per frame).
      const g = light ? WAVE_PULSE.glowLight : WAVE_PULSE.glowDark;
      gc.filter = `blur(${(g.blur * dpr).toFixed(1)}px)`;
      gc.fillStyle = P.acc;
      for (let i = 0; i < n; i++) {
        const bh = Math.min(h + PAD, Math.max(3, (bars ? bars[i] : 0) * h * 1.15));
        const x = o + Math.round(i * BAR_STEP * dpr), y = o + Math.round(((h - bh) / 2) * dpr);
        gc.fillRect(x - Math.round(dpr), y, bw + 2 * Math.round(dpr), Math.max(1, Math.round(bh * dpr)));
      }
      gc.filter = 'none';
      // Playhead halo: a blurred accent column.
      const hb = WAVE_PULSE.halo.blur * dpr, hw = Math.ceil(4 * hb + 4 * dpr);
      halo.width = hw; halo.height = ch;
      const hc = halo.getContext('2d')!;
      hc.clearRect(0, 0, hw, ch);
      hc.filter = `blur(${hb.toFixed(1)}px)`;
      hc.fillStyle = P.acc;
      hc.fillRect(Math.round(hw / 2 - 2 * dpr), o - Math.round(2 * dpr), Math.round(4 * dpr), Math.round((h + 4) * dpr));
      hc.filter = 'none';
    };

    const draw = () => {
      if (layersDirty) { buildLayers(); dirty = true; }
      const cw = canvas.width, ch = canvas.height, { dpr } = size, w = W();
      if (!w) return;
      const s = usePlayer.getState();
      const dur = s.duration;
      const x = dragX >= 0 ? dragX : dur > 0 ? (getPosition() / dur) * w : 0;
      const o = Math.round(PAD * dpr);
      const px = o + Math.round(x * dpr);
      const hv = hoverA > 0 && hoverDrawX >= 0 ? o + Math.round(hoverDrawX * dpr) : -1;
      const k = pulseIntensity() * scale;
      const env = detector.env * k, br = detector.breathe * k;
      pulseOn = k > 0 && (env > 0 || br > 0);
      if (!dirty && !pulseOn && px === lastPx && hv === lastHover && hoverA === lastHoverA) return;
      dirty = false; lastPx = px; lastHover = hv; lastHoverA = hoverA;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, cw, ch);
      const P = palette();
      if (trackId == null) { ctx.fillStyle = P.line; ctx.fillRect(o, Math.round(ch / 2), cw - 2 * o, Math.max(1, Math.round(dpr))); return; }
      if (px < cw) ctx.drawImage(rest, px, 0, cw - px, ch, px, 0, cw - px, ch);
      if (px > 0) ctx.drawImage(played, 0, 0, Math.min(px, cw), ch, 0, 0, Math.min(px, cw), ch);
      if (pulseOn && bars) drawPulse(P, x, px, env, br);
      const ph = Math.max(2, Math.round(2 * dpr));
      ctx.fillStyle = P.tx;
      ctx.fillRect(Math.max(o, Math.min(cw - o - ph, px - (ph >> 1))), o, ph, ch - 2 * o);
      if (hv >= 0) { ctx.globalAlpha = 0.5 * hoverA; ctx.fillRect(hv, o, Math.max(1, Math.round(dpr)), ch - 2 * o); ctx.globalAlpha = 1; }
    };

    /** Swell + shimmer around the playhead, glow behind the played part, halo on the playhead. */
    const drawPulse = (P: Palette, x: number, px: number, env: number, br: number) => {
      const b = bars!, { dpr } = size, h = H(), ch = canvas.height, o = Math.round(PAD * dpr);
      const R = WAVE_PULSE.region, c = Math.floor(x / BAR_STEP);
      const bw = Math.max(1, Math.round(BAR_W * dpr));
      const amp = WAVE_PULSE.swell * env + WAVE_PULSE.breathe * br;
      const shimmerBars = Math.max(1, Math.round(R * WAVE_PULSE.shimmerSpan));
      const maxH = h + 2 * PAD * 0.75;
      for (let d = -R; d <= R; d++) {
        const i = c + d;
        if (i < 0 || i >= b.length) continue;
        const fall = 0.5 * (1 + Math.cos((Math.PI * d) / R));
        const grow = amp * fall;
        const ahead = d > 0 && d <= shimmerBars;
        const sh = ahead ? WAVE_PULSE.shimmer * env * (1 - d / (shimmerBars + 1)) : 0;
        if (grow < 0.01 && sh < 0.02) continue;
        const base = Math.max(2, b[i] * h), bh = Math.min(maxH, base * (1 + grow) + 3 * grow);
        const bx = o + Math.round(i * BAR_STEP * dpr), y = o + Math.round(((h - bh) / 2) * dpr), hh = Math.max(1, Math.round(bh * dpr));
        const playedBar = bx + (bw >> 1) < px;
        ctx.clearRect(bx, 0, bw, ch);
        ctx.fillStyle = playedBar ? P.acc : P.mu;
        ctx.globalAlpha = playedBar ? 1 : 0.38;
        ctx.fillRect(bx, y, bw, hh);
        if (!playedBar && sh > 0.02) { ctx.fillStyle = P.acc; ctx.globalAlpha = Math.min(0.9, sh); ctx.fillRect(bx, y, bw, hh); }
      }
      // Glow behind what's already drawn (destination-over): whole played part, stronger near the playhead.
      const g = light ? WAVE_PULSE.glowLight : WAVE_PULSE.glowDark;
      const gEnv = Math.min(1, env + 0.25 * br);
      if (gEnv > 0.01 && px > 0) {
        const gx = Math.min(px + o, canvas.width);
        ctx.globalCompositeOperation = 'destination-over';
        ctx.globalAlpha = g.alpha * gEnv * 0.45;
        ctx.drawImage(glow, 0, 0, gx, ch, 0, 0, gx, ch);
        const near = Math.max(0, px - Math.round(WAVE_PULSE.nearPx * dpr));
        ctx.globalAlpha = g.alpha * gEnv * 0.55;
        ctx.drawImage(glow, near, 0, gx - near, ch, near, 0, gx - near, ch);
        ctx.globalCompositeOperation = 'source-over';
      }
      // Playhead halo (screen in dark themes = brightens; plain alpha on light backgrounds).
      const hA = WAVE_PULSE.halo.alpha * Math.min(1, env + 0.2 * br);
      if (hA > 0.01) {
        ctx.globalCompositeOperation = light ? 'source-over' : 'screen';
        ctx.globalAlpha = hA;
        ctx.drawImage(halo, px - (halo.width >> 1), 0);
        ctx.globalCompositeOperation = 'source-over';
      }
      ctx.globalAlpha = 1;
    };

    const step = (now: number) => {
      const dt = lastT ? Math.min(0.1, (now - lastT) / 1000) : 1 / 60;
      lastT = now;
      updatePulse(now, pulseIntensity() > 0);
      const want = hoverX >= 0 && dragX < 0 ? 1 : 0;
      if (hoverX >= 0) hoverDrawX = hoverX;
      hoverA = motionOn() ? hoverA + (want - hoverA) * (1 - Math.exp(-dt / 0.04)) : want;
      if (Math.abs(want - hoverA) < 0.03) hoverA = want;
    };

    const needLoop = () => usePlayer.getState().status === 'playing' || hoverX >= 0 || dragX >= 0 || pulseOn || hoverA > 0;
    const tick = (now: number) => { step(now); draw(); if (!needLoop() && removeTick) { removeTick(); removeTick = null; lastT = 0; } };
    const kick = () => { if (!removeTick) removeTick = addTick(tick); };
    const invalidate = (layers = false) => { dirty = true; if (layers) layersDirty = true; kick(); };

    const setTrack = (id: TrackId | null) => {
      trackId = id;
      peaks = id != null ? cachedWaveform(id) ?? null : null;
      invalidate(true);
      if (id != null && !peaks) {
        loadWaveform(id).then((p) => { if (trackId === id) { peaks = p; invalidate(true); } }, () => { /* no peaks: flat bars */ });
      }
    };

    // ---- pointer (on the wrapper = the seekbar box; the canvas overhangs it and ignores pointers) ----
    const localX = (e: PointerEvent | WheelEvent) => { const r = wrap.getBoundingClientRect(); return Math.max(0, Math.min(r.width, e.clientX - r.left)); };
    const showTip = (x: number) => {
      const dur = usePlayer.getState().duration;
      if (trackId == null || dur <= 0) { tip.style.display = 'none'; return; }
      const t = fracAt(x, W()) * dur;
      tip.textContent = formatTime(t);
      tip.style.display = 'block';
      // Centered on the pointer via CSS translateX(-50%); clamp by an estimate (no layout read per move).
      const half = 4 + tip.textContent.length * 3.6;
      tip.style.left = `${Math.round(Math.max(half, Math.min(W() - half, x)))}px`;
    };
    const onMove = (e: PointerEvent) => {
      const x = localX(e);
      hoverX = x;
      if (dragX >= 0) { dragX = x; setScrub(true, fracAt(x, W()) * usePlayer.getState().duration); }
      showTip(x); kick();
    };
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || trackId == null || usePlayer.getState().duration <= 0) return;
      e.preventDefault();
      wrap.setPointerCapture(e.pointerId);
      dragX = hoverX = localX(e);
      setScrub(true, fracAt(dragX, W()) * usePlayer.getState().duration);
      showTip(dragX); kick();
    };
    const endDrag = (commit: boolean) => {
      if (dragX < 0) return;
      const s = usePlayer.getState();
      const t = fracAt(dragX, W()) * s.duration;
      dragX = -1; setScrub(false);
      if (commit) {
        // Optimistic: move the playhead now; the backend's player:state confirms a moment later.
        usePlayer.setState({ position: t, positionAt: Date.now() });
        void api.seek(t);
      }
      invalidate();
    };
    const onUp = () => endDrag(true);
    const onCancel = () => endDrag(false);
    const onLeave = () => { if (dragX >= 0) return; hoverX = -1; tip.style.display = 'none'; invalidate(); };
    const onLost = () => { endDrag(true); if (!wrap.matches(':hover')) onLeave(); };
    const onWheel = (e: WheelEvent) => {
      const s = usePlayer.getState();
      if (!e.deltaY || trackId == null || s.duration <= 0 || dragX >= 0) return;
      e.preventDefault();
      const stepS = e.shiftKey ? 30 : 5;
      const t = Math.max(0, Math.min(s.duration - 0.5, getPosition() + (e.deltaY < 0 ? stepS : -stepS)));
      usePlayer.setState({ position: t, positionAt: Date.now() });
      void api.seek(t);
      invalidate();
    };

    wrap.addEventListener('pointermove', onMove);
    wrap.addEventListener('pointerdown', onDown);
    wrap.addEventListener('pointerup', onUp);
    wrap.addEventListener('pointercancel', onCancel);
    wrap.addEventListener('pointerleave', onLeave);
    wrap.addEventListener('lostpointercapture', onLost);
    wrap.addEventListener('wheel', onWheel, { passive: false });

    const unfit = fitCanvas(canvas, size, () => invalidate(true));
    const unTheme = onThemeChange(() => invalidate(true));
    setTrack(usePlayer.getState().trackId);
    const unPlayer = usePlayer.subscribe((n, p) => {
      if (n.trackId !== p.trackId) setTrack(n.trackId);
      else if (n.status !== p.status || n.position !== p.position || n.positionAt !== p.positionAt || n.duration !== p.duration) invalidate();
    });
    const unSettings = useSettings.subscribe((n, p) => { if (n.wavePulse !== p.wavePulse || n.animations !== p.animations) invalidate(); });

    return () => {
      unfit(); unTheme(); unPlayer(); unSettings(); removeTick?.();
      if (dragX >= 0) setScrub(false);
      wrap.removeEventListener('pointermove', onMove);
      wrap.removeEventListener('pointerdown', onDown);
      wrap.removeEventListener('pointerup', onUp);
      wrap.removeEventListener('pointercancel', onCancel);
      wrap.removeEventListener('pointerleave', onLeave);
      wrap.removeEventListener('lostpointercapture', onLost);
      wrap.removeEventListener('wheel', onWheel);
    };
  }, [compact, PAD]);

  return (
    <div ref={wrapRef} className={`wf ${className ?? ''}`}>
      <canvas ref={canvasRef} className="wf-canvas" style={{ left: -PAD, top: -PAD, width: `calc(100% + ${2 * PAD}px)`, height: `calc(100% + ${2 * PAD}px)` }} />
      <div ref={tipRef} className="wf-tip mono" />
    </div>
  );
});
