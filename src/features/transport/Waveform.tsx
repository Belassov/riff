/**
 * Waveform seekbar (DESIGN_BRIEF §3.7): 2 px bars on a 3 px step, played part `--acc`, rest `--mu` @ 38 %,
 * 2 px `--tx` playhead, 1 px hover preview line (fades) + time tooltip, click / drag to seek (pointer capture),
 * wheel ±5 s (Shift ±30 s).
 *
 * Beat pulse (user request; overrides the brief's "no glows" for this element only), setting
 * `wavePulse: off | soft | strong`, off only with Riff's «Анимации» switch (explicit choice beats OS reduced-motion):
 *   - beats come from the shared detector (`beat.ts` → wavePulse.ts: the engine's onset strength, adaptive
 *     threshold, refractory) → envelope with ~10 ms attack and ~220 ms decay;
 *   - local, not a block: only ~18 bars behind and ~6 ahead of the playhead react, with an exponential falloff;
 *     each bar follows its own spectrum band (a fixed hash of its index) plus a fixed per-bar jitter, so
 *     neighbours differ and the shape moves with the music; between beats the same bars breathe with the RMS;
 *   - on a beat (strong preset) a ripple runs back from the playhead through the played bars (≈110 bars/s,
 *     ≈0.2 s), a blurred `--acc` glow blooms only on the last ~64 px before the playhead (fading out backwards),
 *     the playhead gets an accent halo and the unplayed bars just ahead shimmer. Soft = smaller, no ripple.
 * The canvas overhangs the seekbar box by PAD px on every side so the glow isn't clipped; pointer events go to
 * the wrapper (the original box), so the hit area is unchanged.
 *
 * Perf: zero React renders per frame. Bars, glow (pre-blurred) and halo are pre-rendered layers rebuilt only on
 * size / theme / peaks change; a pulsing frame = 3–11 drawImage() + ≤ 33 fillRect (≈0.1–0.2 ms). Without pulse the
 * frame is skipped unless the playhead moved a device pixel. The rAF tick runs only while playing, hovering,
 * dragging or while an envelope is still decaying.
 */
import { memo, useEffect, useRef } from 'react';
import { api } from '@/api';
import type { TrackId } from '@/api/types';
import { addTick, fitCanvas, onThemeChange, palette, type CanvasSize, type Palette } from '@/lib/canvas';
import { motionOn } from '@/lib/motion';
import { formatTime } from '@/lib/format';
import { getPosition, usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { useVizStream } from '@/features/nowplaying/vizStream';
import { beatState, type BeatState } from './beat';
import { BAR_STEP, BAR_W, barCount, cachedWaveform, fracAt, loadWaveform, resamplePeaks, setScrub } from './waveData';

// ------------------------------------------------------------------ tuning (all the knobs in one place)
// (beat detection itself: `PULSE_TUNING` in wavePulse.ts)
const WAVE_PULSE = {
  /** Bars behind / ahead of the playhead that react, and their exponential falloff lengths (bars). */
  back: 18,
  ahead: 6,
  fallBack: 5,
  fallAhead: 2,
  /** Max extra bar height on a full-strength beat (×, strong preset). */
  swell: 0.42,
  /** Extra bar height from the continuous RMS (×, strong preset). */
  breathe: 0.1,
  /** Per-bar variation: share of a bar's amplitude that follows its own spectrum band (0 = all bars alike) and
   *  the spread of the fixed per-bar jitter (±). */
  vary: 0.7,
  jitter: 0.2,
  /** Ripple from the playhead back through the played bars on each beat: speed (bars/s), half-width (bars), life
   *  (s), height (× of a bar), farthest bar it reaches. Only from `rippleMin` intensity up (strong preset). */
  ripple: { speed: 110, width: 2.2, life: 0.22, height: 0.5, reach: 26 },
  rippleMin: 0.75,
  /** Unplayed bars ahead of the playhead that shimmer: max accent alpha. */
  shimmer: 0.55,
  /** Glow: blur radius (CSS px) and peak alpha, per mode (light themes: tighter + stronger). */
  glowDark: { blur: 6, alpha: 0.85 },
  glowLight: { blur: 3, alpha: 1 },
  /** The glow covers only the last `nearPx` CSS px before the playhead, fading out backwards in `glowSteps`. */
  nearPx: 64,
  glowSteps: 8,
  /** Playhead halo: blur radius (CSS px) and peak alpha. */
  halo: { blur: 5, alpha: 0.9 },
  /** Intensity presets multiply every amplitude above. */
  intensity: { off: 0, soft: 0.55, strong: 1 } as Record<'off' | 'soft' | 'strong', number>,
  /** Canvas overhang (CSS px) so the glow isn't clipped: normal / compact (mini player). */
  pad: 8,
  padCompact: 6,
  /** Compact (mini) scales every amplitude by this. */
  compactScale: 0.8,
};

/** Fixed pseudo-random 0..1 per bar index (same bar → same value on every frame and redraw). */
const hash = (i: number, salt: number) => { const v = Math.sin(i * 12.9898 + salt * 78.233) * 43758.5453; return v - Math.floor(v); };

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
    // beat state of the current frame (null while the pulse is off), animation time, ripples in flight
    let bs: BeatState | null = null, nowMs = 0, seenBeats = -1;
    const ripples: { t0: number; s: number }[] = [];
    // per bar: the spectrum band it follows and its fixed jitter (rebuilt with the layers)
    let barBand: Uint8Array | null = null, barJit: Float32Array | null = null;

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
      barBand = new Uint8Array(n); barJit = new Float32Array(n);
      for (let i = 0; i < n; i++) { barBand[i] = 1 + Math.floor(hash(i, 1) * 32); barJit[i] = 1 + WAVE_PULSE.jitter * (2 * hash(i, 2) - 1); }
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
      const env = bs ? bs.env * k : 0, br = bs ? bs.breathe * k : 0;
      pulseOn = k > 0 && (env > 0 || br > 0 || ripples.length > 0);
      if (!dirty && !pulseOn && px === lastPx && hv === lastHover && hoverA === lastHoverA) return;
      dirty = false; lastPx = px; lastHover = hv; lastHoverA = hoverA;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, cw, ch);
      const P = palette();
      if (trackId == null) { ctx.fillStyle = P.line; ctx.fillRect(o, Math.round(ch / 2), cw - 2 * o, Math.max(1, Math.round(dpr))); return; }
      if (px < cw) ctx.drawImage(rest, px, 0, cw - px, ch, px, 0, cw - px, ch);
      if (px > 0) ctx.drawImage(played, 0, 0, Math.min(px, cw), ch, 0, 0, Math.min(px, cw), ch);
      if (pulseOn && bars && bs) drawPulse(P, x, px, env, br, k, bs);
      const ph = Math.max(2, Math.round(2 * dpr));
      ctx.fillStyle = P.tx;
      ctx.fillRect(Math.max(o, Math.min(cw - o - ph, px - (ph >> 1))), o, ph, ch - 2 * o);
      if (hv >= 0) { ctx.globalAlpha = 0.5 * hoverA; ctx.fillRect(hv, o, Math.max(1, Math.round(dpr)), ch - 2 * o); ctx.globalAlpha = 1; }
    };

    /** Local swell (per-bar varied) + ripple + shimmer around the playhead, glow just behind it, halo on it. */
    const drawPulse = (P: Palette, x: number, px: number, env: number, br: number, k: number, st: BeatState) => {
      const b = bars!, band = barBand!, jit = barJit!, spec = st.spectrum, { dpr } = size, h = H(), ch = canvas.height, o = Math.round(PAD * dpr);
      const W = WAVE_PULSE, c = Math.floor(x / BAR_STEP);
      const bw = Math.max(1, Math.round(BAR_W * dpr));
      const amp = W.swell * env + W.breathe * br;
      const maxH = h + 2 * PAD * 0.75;
      // ripples in flight: front position (bars behind the playhead) and height
      const rp = W.ripple;
      let r0f = -1e9, r0a = 0, r1f = -1e9, r1a = 0;
      for (let j = 0; j < ripples.length; j++) {
        const age = (nowMs - ripples[j].t0) / 1000;
        const f = rp.speed * age, a = rp.height * ripples[j].s * k * Math.exp(-age / (0.5 * rp.life)) * (1 - age / rp.life);
        if (a <= 0) continue;
        if (j === ripples.length - 1) { r0f = f; r0a = a; } else { r1f = f; r1a = a; }
      }
      const reach = r0a > 0 || r1a > 0 ? Math.max(W.back, rp.reach) : W.back;
      const iw = 1 / (2 * rp.width * rp.width);
      for (let d = -reach; d <= W.ahead; d++) {
        const i = c + d;
        if (i < 0 || i >= b.length) continue;
        // this bar's own band (auto-gained 0..1, ≈0.45 average) → 0..1 liveliness
        const lvl = Math.max(0, Math.min(1, spec[band[i]] * 1.6 - 0.3));
        const vary = (1 - W.vary + W.vary * lvl) * jit[i];
        const fall = d <= 0 ? (d >= -W.back ? Math.exp(d / W.fallBack) : 0) : Math.exp(-d / W.fallAhead);
        let grow = amp * fall * vary;
        if (d <= 0) {
          const q0 = -d - r0f, q1 = -d - r1f;
          grow += (r0a * Math.exp(-q0 * q0 * iw) + r1a * Math.exp(-q1 * q1 * iw)) * (0.55 + 0.45 * lvl);
        }
        const sh = d > 0 ? W.shimmer * env * Math.exp(-(d - 1) / W.fallAhead) * (0.5 + 0.5 * lvl) : 0;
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
      // Glow behind what's already drawn (destination-over), only just behind the playhead, fading backwards.
      const g = light ? W.glowLight : W.glowDark;
      const gEnv = Math.min(1, env + 0.25 * br);
      if (gEnv > 0.01 && px > 0) {
        const gx = Math.min(px + o, canvas.width), near = Math.round(W.nearPx * dpr), n = W.glowSteps;
        ctx.globalCompositeOperation = 'destination-over';
        for (let s = 0; s < n; s++) {
          const x1 = Math.max(0, gx - Math.round((near * s) / n)), x0 = Math.max(0, gx - Math.round((near * (s + 1)) / n));
          if (x1 <= x0) break;
          const f = 1 - (s + 0.5) / n;
          ctx.globalAlpha = g.alpha * gEnv * f * f;
          ctx.drawImage(glow, x0, 0, x1 - x0, ch, x0, 0, x1 - x0, ch);
        }
        ctx.globalCompositeOperation = 'source-over';
      }
      // Playhead halo (screen in dark themes = brightens; plain alpha on light backgrounds).
      const hA = W.halo.alpha * Math.min(1, env + 0.2 * br);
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
      nowMs = now;
      const k = pulseIntensity() * scale;
      bs = k > 0 ? beatState(now) : null;
      if (!bs) ripples.length = 0;
      else {
        // a new beat → a ripple (strong preset); drop the finished ones
        if (seenBeats >= 0 && bs.beats !== seenBeats && bs.live && k >= WAVE_PULSE.rippleMin * scale && motionOn()) {
          if (ripples.length >= 3) ripples.shift();
          ripples.push({ t0: now, s: bs.strength });
        }
        while (ripples.length && now - ripples[0].t0 > WAVE_PULSE.ripple.life * 1000) ripples.shift();
      }
      seenBeats = bs ? bs.beats : -1;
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
