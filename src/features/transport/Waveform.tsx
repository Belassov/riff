/**
 * Waveform seekbar (DESIGN_BRIEF §3.7): 2 px bars on a 3 px step, played part `--acc`, rest `--mu` @ 38 %,
 * 2 px `--tx` playhead, 1 px hover preview line (fades) + time tooltip, click / drag to seek (pointer capture),
 * wheel ±5 s (Shift ±30 s).
 *
 * Beat pulse (user request; overrides the brief's "no glows" for this element only), setting
 * `wavePulse: off | soft | strong`, off only with Riff's «Анимации» switch (explicit choice beats OS reduced-motion):
 *   - moves as crisply as the spectrum next to the cover: each bar near the playhead follows its own spectrum band
 *     (a fixed hash of its index) through `BeatState.levels` — the spectrum's own ballistics (≈8 ms attack,
 *     gravity release) — rising when the band is loud and dipping when it is quiet (`barHeight`, wavePulse.ts), so
 *     neighbours differ and even a loud master whose bars fill the box keeps moving;
 *   - beats (shared detector, `beat.ts` → wavePulse.ts) arrive as `kick`s: full strength on the beat's frame, gone
 *     in ≈0.15 s — a short sharp kick up of the cluster, not a swell;
 *   - local, not a block: ~18 bars behind and ~5 ahead of the playhead react, gaussian falloff (≈75 % at 5 bars,
 *     ≈20 % at 12);
 *   - on a beat (strong preset) a ripple runs back from the playhead through the played bars (≈170 bars/s,
 *     ≈0.15 s), a blurred `--acc` glow flashes only on the last ~36 px before the playhead (fading out backwards),
 *     the playhead gets an accent halo and the unplayed bars just ahead flash. Soft = ≈half the motion, no ripple.
 * The canvas overhangs the seekbar box by PAD px on every side so the glow isn't clipped; pointer events go to
 * the wrapper (the original box), so the hit area is unchanged.
 *
 * Perf: zero React renders per frame. Bars, glow (pre-blurred) and halo are pre-rendered layers rebuilt only on
 * size / theme / peaks change; a pulsing frame = 3–9 drawImage() + ≤ 33 fillRect (≈0.1–0.2 ms). Without pulse the
 * frame is skipped unless the playhead moved a device pixel. The rAF tick runs only while playing, hovering,
 * dragging or while the levels / a kick are still falling.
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
import { bandContrast, barHeight } from './wavePulse';
import { BAR_STEP, BAR_W, barCount, cachedWaveform, fracAt, loadWaveform, prefetchWaveform, resamplePeaks, setScrub } from './waveData';

// ------------------------------------------------------------------ tuning (all the knobs in one place)
// (beat detection itself: `PULSE_TUNING` in wavePulse.ts)
// (how a bar moves with its band: `WAVE_BAR` + `barHeight()` in wavePulse.ts)
const WAVE_PULSE = {
  /** Bars behind / ahead of the playhead that react, and their gaussian falloff widths (bars): a compact cluster
   *  (≈75 % at 5 bars back, ≈20 % at 12), not a block. */
  back: 18,
  ahead: 5,
  widthBack: 9.5,
  widthAhead: 2.5,
  /** Spread of the fixed per-bar jitter of the rise (±), on top of each bar following its own band. */
  jitter: 0.25,
  /** Ripple from the playhead back through the played bars on each beat: speed (bars/s), half-width (bars), life
   *  (s), height (headroom shares), farthest bar it reaches. Only from `rippleMin` intensity up (strong preset). */
  ripple: { speed: 170, width: 1.6, life: 0.15, height: 0.5, reach: 22 },
  rippleMin: 0.75,
  /** Unplayed bars ahead of the playhead that flash on a kick: max accent alpha. */
  shimmer: 0.6,
  /** Glow: blur radius (CSS px) and peak alpha, per mode (light themes: tighter + stronger). Follows the kick. */
  glowDark: { blur: 4, alpha: 0.9 },
  glowLight: { blur: 2.5, alpha: 1 },
  /** The glow covers only the last `nearPx` CSS px before the playhead, fading out backwards in `glowSteps`. */
  nearPx: 36,
  glowSteps: 6,
  /** Playhead halo: blur radius (CSS px) and peak alpha. Follows the kick. */
  halo: { blur: 4, alpha: 0.9 },
  /** Intensity presets multiply every amplitude (bar motion, kick, glow). */
  intensity: { off: 0, soft: 0.45, strong: 1 } as Record<'off' | 'soft' | 'strong', number>,
  /** Canvas overhang (CSS px) so the glow isn't clipped: normal / compact (mini player). */
  pad: 8,
  padCompact: 6,
  /** Compact (mini) scales every amplitude by this. */
  compactScale: 0.8,
};

/** Fixed pseudo-random 0..1 per bar index (same bar → same value on every frame and redraw). */
/** Peaks loading: the sweep shows after this long (a cached / quick load never flashes it), one pass takes LOAD_SWEEP_MS. */
const LOAD_SHOW_MS = 300, LOAD_SWEEP_MS = 1600;
/** Failed peak requests are asked again this many times (1.2 s, 2.4 s, 3.6 s later) before the bars stay flat. */
const LOAD_RETRIES = 3;
/** The next track's peaks are computed this long after the current one's are on screen. */
const PREFETCH_DELAY_MS = 2500;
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
    // peaks requested, not here yet: the bars show a slow sweep (after LOAD_SHOW_MS) instead of a dead flat line
    let loadingSince = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined, prefetchTimer: ReturnType<typeof setTimeout> | undefined;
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
    // contrast of each spectrum band this frame (bandContrast of BeatState.levels)
    const con = new Float32Array(36);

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
      pc.fillStyle = P.accGfx; rc.fillStyle = P.mu; rc.globalAlpha = 0.38;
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
      gc.fillStyle = P.accGfx;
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
      hc.fillStyle = P.accGfx;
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
      // pulsing while the band levels / a kick / a ripple are up; one more frame after that draws the bars at rest
      const wasPulse = pulseOn;
      pulseOn = k > 0 && bs != null && (bs.level > 0 || bs.kick > 0 || ripples.length > 0);
      if (!dirty && !pulseOn && !wasPulse && !loadingShown() && px === lastPx && hv === lastHover && hoverA === lastHoverA) return;
      dirty = false; lastPx = px; lastHover = hv; lastHoverA = hoverA;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, cw, ch);
      const P = palette();
      if (trackId == null) { ctx.fillStyle = P.line; ctx.fillRect(o, Math.round(ch / 2), cw - 2 * o, Math.max(1, Math.round(dpr))); return; }
      if (px < cw) ctx.drawImage(rest, px, 0, cw - px, ch, px, 0, cw - px, ch);
      if (px > 0) ctx.drawImage(played, 0, 0, Math.min(px, cw), ch, 0, 0, Math.min(px, cw), ch);
      if (pulseOn && bars && bs) drawPulse(P, x, px, k, bs);
      if (!bars && loadingShown()) drawLoading(P);
      const ph = Math.max(2, Math.round(2 * dpr));
      ctx.fillStyle = P.tx;
      ctx.fillRect(Math.max(o, Math.min(cw - o - ph, px - (ph >> 1))), o, ph, ch - 2 * o);
      if (hv >= 0) { ctx.globalAlpha = 0.5 * hoverA; ctx.fillRect(hv, o, Math.max(1, Math.round(dpr)), ch - 2 * o); ctx.globalAlpha = 1; }
    };

    /** Peaks on their way: a soft highlight sweeps along the flat bars (only after LOAD_SHOW_MS, so a quick load
     *  never flashes it). Painted onto the bars only (`source-atop`). */
    const drawLoading = (P: Palette) => {
      const t = performance.now() - loadingSince;
      if (t < LOAD_SHOW_MS) return;
      const { dpr } = size, cw = canvas.width, ch = canvas.height, band = 140 * dpr;
      const c = (((t - LOAD_SHOW_MS) / LOAD_SWEEP_MS) % 1) * (cw + 2 * band) - band;
      const g = ctx.createLinearGradient(c - band, 0, c + band, 0);
      g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(0.5, P.tx); g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.globalCompositeOperation = 'source-atop'; ctx.globalAlpha = light ? 0.35 : 0.45; ctx.fillStyle = g;
      ctx.fillRect(Math.max(0, c - band), 0, 2 * band, ch);
      ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
    };

    /** Spectrum-like motion of the bars around the playhead (each follows its own band: rise / dip, kicked up on a
     *  beat) + ripple + kick flash ahead, glow just behind the playhead, halo on it. */
    const drawPulse = (P: Palette, x: number, px: number, k: number, st: BeatState) => {
      const b = bars!, band = barBand!, jit = barJit!, { dpr } = size, h = H(), ch = canvas.height, o = Math.round(PAD * dpr);
      const W = WAVE_PULSE, c = Math.floor(x / BAR_STEP);
      const bw = Math.max(1, Math.round(BAR_W * dpr));
      const kick = st.kick * k, level = st.level;
      for (let j = 0; j < con.length; j++) con[j] = bandContrast(st.levels[j]);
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
      const iw = 1 / (2 * rp.width * rp.width), ib = 1 / (W.widthBack * W.widthBack), ia = 1 / (W.widthAhead * W.widthAhead);
      for (let d = -reach; d <= W.ahead; d++) {
        const i = c + d;
        if (i < 0 || i >= b.length) continue;
        const cb = con[band[i]];
        const fall = d <= 0 ? (d >= -W.back ? Math.exp(-d * d * ib) : 0) : Math.exp(-d * d * ia);
        let rip = 0;
        if (d <= 0 && (r0a > 0 || r1a > 0)) {
          const q0 = -d - r0f, q1 = -d - r1f;
          rip = (r0a * Math.exp(-q0 * q0 * iw) + r1a * Math.exp(-q1 * q1 * iw)) * (0.5 + 0.5 * cb);
        }
        const sh = d > 0 ? W.shimmer * kick * fall * (0.5 + 0.5 * cb) : 0;
        const base = Math.max(2, b[i] * h);
        const bh = barHeight(base, maxH - base, cb, fall * k, jit[i], st.kick, level, rip);
        if (Math.abs(bh - base) * dpr < 0.5 && sh < 0.02) continue;
        const bx = o + Math.round(i * BAR_STEP * dpr), y = o + Math.round(((h - bh) / 2) * dpr), hh = Math.max(1, Math.round(bh * dpr));
        const playedBar = bx + (bw >> 1) < px;
        ctx.clearRect(bx, 0, bw, ch);
        ctx.fillStyle = playedBar ? P.accGfx : P.mu;
        ctx.globalAlpha = playedBar ? 1 : 0.38;
        ctx.fillRect(bx, y, bw, hh);
        if (!playedBar && sh > 0.02) { ctx.fillStyle = P.accGfx; ctx.globalAlpha = Math.min(0.9, sh); ctx.fillRect(bx, y, bw, hh); }
      }
      // Glow behind what's already drawn (destination-over), only just behind the playhead, fading backwards.
      const g = light ? W.glowLight : W.glowDark;
      const gEnv = Math.min(1, kick);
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
      const hA = W.halo.alpha * Math.min(1, kick);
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

    const loadingShown = () => loadingSince > 0 && motionOn();
    const needLoop = () => usePlayer.getState().status === 'playing' || hoverX >= 0 || dragX >= 0 || pulseOn || hoverA > 0 || loadingShown();
    const tick = (now: number) => { step(now); draw(); if (!needLoop() && removeTick) { removeTick(); removeTick = null; lastT = 0; } };
    // hover line / scrub follow the pointer at the display rate; the rest runs at the ticker's ≈ 60 Hz
    const kick = () => { if (!removeTick) removeTick = addTick(tick, { fullRate: () => hoverX >= 0 || dragX >= 0 }); };
    const invalidate = (layers = false) => { dirty = true; if (layers) layersDirty = true; kick(); };

    /** While this track plays, compute the next one's peaks ahead of time (the backend does it only when idle). */
    const schedulePrefetch = () => {
      clearTimeout(prefetchTimer);
      prefetchTimer = setTimeout(() => {
        const next = usePlayer.getState().upNext[0];
        if (next != null && next !== trackId) prefetchWaveform(next);
      }, PREFETCH_DELAY_MS);
    };
    // A failed request is asked again a few times (the backend drops the work for a track it thinks was skipped,
    // and a busy disk can time out); only then the bars stay flat.
    const fetchPeaks = (id: TrackId, attempt: number) => {
      loadWaveform(id).then(
        (p) => { if (trackId !== id) return; peaks = p; loadingSince = 0; invalidate(true); schedulePrefetch(); },
        () => {
          if (trackId !== id) return;
          if (attempt < LOAD_RETRIES) retryTimer = setTimeout(() => { if (trackId === id) fetchPeaks(id, attempt + 1); }, 1200 * (attempt + 1));
          else { loadingSince = 0; invalidate(true); }
        },
      );
    };
    const setTrack = (id: TrackId | null) => {
      trackId = id;
      clearTimeout(retryTimer); clearTimeout(prefetchTimer);
      peaks = id != null ? cachedWaveform(id) ?? null : null;
      loadingSince = id != null && !peaks ? performance.now() : 0;
      invalidate(true);
      if (id == null) return;
      if (peaks) schedulePrefetch(); else fetchPeaks(id, 0);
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
      clearTimeout(retryTimer); clearTimeout(prefetchTimer);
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
