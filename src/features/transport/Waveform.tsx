/**
 * Waveform seekbar (DESIGN_BRIEF §3.7): 2 px bars on a 3 px step, played part `--acc`, rest `--mu` @ 38 %,
 * 2 px `--tx` playhead, 1 px hover preview line + time tooltip, click / drag to seek (pointer capture).
 *
 * Perf: zero React renders after mount. Bars are pre-rendered into two offscreen layers (played / rest)
 * whenever size, theme or peaks change; a frame is just two drawImage() calls + the playhead, and is skipped
 * entirely when the playhead hasn't moved a device pixel. The rAF tick runs only while playing, hovering
 * or dragging.
 *
 * Live pulse: while the viz stream is running (right-panel spectrum / mini VU mounted), the ~12 bars around
 * the playhead swell with the music (onset-weighted RMS) and the bars just ahead are tinted with the accent.
 * Costs ~12 extra fillRects per frame; off when the stream is off.
 *
 * Wheel over the bar seeks ±5 s (Shift: ±30 s).
 */
import { memo, useEffect, useRef } from 'react';
import { api } from '@/api';
import type { TrackId } from '@/api/types';
import { addTick, fitCanvas, onThemeChange, palette, type CanvasSize } from '@/lib/canvas';
import { motionOn } from '@/lib/motion';
import { formatTime } from '@/lib/format';
import { getPosition, usePlayer, vizRef } from '@/store/player';
import { BAR_STEP, BAR_W, barCount, cachedWaveform, fracAt, loadWaveform, resamplePeaks, setScrub } from './waveData';

export const Waveform = memo(function Waveform({ className }: { className?: string }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current!, wrap = wrapRef.current!, tip = tipRef.current!;
    const ctx = canvas.getContext('2d')!;
    const size: CanvasSize = { w: 0, h: 0, dpr: 1 };
    const played = document.createElement('canvas'), rest = document.createElement('canvas');

    let trackId: TrackId | null = null;
    let peaks: Float32Array | null = null;
    let layersDirty = true, dirty = true;
    let hoverX = -1, dragX = -1;
    let lastPx = -1, lastHover = -2;
    let removeTick: (() => void) | null = null;
    let bars: Float32Array | null = null;
    // pulse state: fast follower of the viz RMS, slow average, and the resulting 0..1 swell
    let pFast = 0, pSlow = 0, pulse = 0, lastT = 0;
    // hover preview line: fades in/out (~80 ms) instead of popping
    let hoverA = 0, hoverDrawX = -1, lastHoverA = -1;

    const stepPulse = (now: number) => {
      const dt = lastT ? Math.min(0.1, (now - lastT) / 1000) : 1 / 60;
      lastT = now;
      const f = vizRef.frame;
      const live = f && usePlayer.getState().status === 'playing' && performance.now() - vizRef.at < 250;
      const lvl = live ? 0.5 * (f.rmsL + f.rmsR) : 0;
      pFast += (lvl - pFast) * (lvl > pFast ? 0.9 : 1 - Math.exp(-dt / 0.09));
      pSlow += (lvl - pSlow) * (1 - Math.exp(-dt / 0.5));
      const target = Math.min(1, 0.3 * pFast + 2.2 * Math.max(0, pFast - pSlow));
      pulse += (target - pulse) * (target > pulse ? 0.8 : 1 - Math.exp(-dt / 0.12));
      if (!live && pulse < 0.01) pulse = 0;
      const want = hoverX >= 0 && dragX < 0 ? 1 : 0;
      if (hoverX >= 0) hoverDrawX = hoverX;
      hoverA = motionOn() ? hoverA + (want - hoverA) * (1 - Math.exp(-dt / 0.04)) : want;
      if (Math.abs(want - hoverA) < 0.03) hoverA = want;
    };

    const buildLayers = () => {
      layersDirty = false;
      const cw = canvas.width, ch = canvas.height, { w: W, h: H, dpr } = size;
      for (const layer of [played, rest]) { if (layer.width !== cw || layer.height !== ch) { layer.width = cw; layer.height = ch; } }
      const pc = played.getContext('2d')!, rc = rest.getContext('2d')!;
      pc.setTransform(1, 0, 0, 1, 0, 0); rc.setTransform(1, 0, 0, 1, 0, 0);
      pc.clearRect(0, 0, cw, ch); rc.clearRect(0, 0, cw, ch);
      if (!W || !H || trackId == null) return;
      const P = palette();
      const n = barCount(W);
      bars = peaks ? resamplePeaks(peaks, n) : null;
      pc.fillStyle = P.acc; rc.fillStyle = P.mu; rc.globalAlpha = 0.38;
      // Snap bars to device pixels so 2px bars stay crisp at 125/150 % scaling.
      const bw = Math.max(1, Math.round(BAR_W * dpr));
      for (let i = 0; i < n; i++) {
        const h = Math.max(2, (bars ? bars[i] : 0) * H);
        const x = Math.round(i * BAR_STEP * dpr), y = Math.round(((H - h) / 2) * dpr), hh = Math.max(1, Math.round(h * dpr));
        pc.fillRect(x, y, bw, hh); rc.fillRect(x, y, bw, hh);
      }
    };

    const draw = () => {
      if (layersDirty) { buildLayers(); dirty = true; }
      const cw = canvas.width, ch = canvas.height, { w: W, dpr } = size;
      if (!W) return;
      const s = usePlayer.getState();
      const dur = s.duration;
      const x = dragX >= 0 ? dragX : dur > 0 ? (getPosition() / dur) * W : 0;
      const px = Math.round(x * dpr);
      const hv = hoverA > 0 && hoverDrawX >= 0 ? Math.round(hoverDrawX * dpr) : -1;
      if (!dirty && pulse === 0 && px === lastPx && hv === lastHover && hoverA === lastHoverA) return;
      dirty = false; lastPx = px; lastHover = hv; lastHoverA = hoverA;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, cw, ch);
      const P = palette();
      if (trackId == null) { ctx.fillStyle = P.line; ctx.fillRect(0, Math.round(ch / 2), cw, Math.max(1, Math.round(dpr))); return; }
      if (px < cw) ctx.drawImage(rest, px, 0, cw - px, ch, px, 0, cw - px, ch);
      if (px > 0) ctx.drawImage(played, 0, 0, Math.min(px, cw), ch, 0, 0, Math.min(px, cw), ch);
      if (pulse > 0 && bars) drawPulse(P, x, dpr, ch);
      const ph = Math.max(2, Math.round(2 * dpr));
      ctx.fillStyle = P.tx;
      ctx.fillRect(Math.max(0, Math.min(cw - ph, px - (ph >> 1))), 0, ph, ch);
      if (hv >= 0) { ctx.globalAlpha = 0.5 * hoverA; ctx.fillRect(hv, 0, Math.max(1, Math.round(dpr)), ch); ctx.globalAlpha = 1; }
    };

    /** Swell the bars around playhead x (CSS px): taller by up to 35 %, the ones ahead tinted with the accent. */
    const drawPulse = (P: ReturnType<typeof palette>, x: number, dpr: number, ch: number) => {
      const b = bars!, H = size.h, c = Math.floor(x / BAR_STEP);
      const bw = Math.max(1, Math.round(BAR_W * dpr));
      for (let d = -6; d <= 6; d++) {
        const i = c + d;
        if (i < 0 || i >= b.length) continue;
        const w = Math.exp(-((d - 1) * (d - 1)) / 10) * pulse;
        if (w < 0.02) continue;
        const base = Math.max(2, b[i] * H), h = Math.min(H, base * (1 + 0.35 * w) + 2 * w);
        const bx = Math.round(i * BAR_STEP * dpr), y = Math.round(((H - h) / 2) * dpr), hh = Math.max(1, Math.round(h * dpr));
        const playedBar = (i * BAR_STEP + BAR_W / 2) * dpr < x * dpr;
        ctx.clearRect(bx, 0, bw, ch);
        ctx.fillStyle = playedBar ? P.acc : P.mu;
        ctx.globalAlpha = playedBar ? 1 : 0.38;
        ctx.fillRect(bx, y, bw, hh);
        if (!playedBar) { ctx.fillStyle = P.acc; ctx.globalAlpha = Math.min(0.85, 0.9 * w); ctx.fillRect(bx, y, bw, hh); }
      }
      ctx.globalAlpha = 1;
    };

    const needLoop = () => usePlayer.getState().status === 'playing' || hoverX >= 0 || dragX >= 0 || pulse > 0 || hoverA > 0;
    const tick = (now: number) => { stepPulse(now); draw(); if (!needLoop() && removeTick) { removeTick(); removeTick = null; lastT = 0; } };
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

    // ---- pointer: hover preview + click/drag seek ----
    const localX = (e: PointerEvent) => { const r = wrap.getBoundingClientRect(); return Math.max(0, Math.min(r.width, e.clientX - r.left)); };
    const showTip = (x: number) => {
      const dur = usePlayer.getState().duration;
      if (trackId == null || dur <= 0) { tip.style.display = 'none'; return; }
      const t = fracAt(x, size.w) * dur;
      tip.textContent = formatTime(t);
      tip.style.display = 'block';
      // Centered on the pointer via CSS translateX(-50%); clamp by an estimate (no layout read per move).
      const half = 4 + tip.textContent.length * 3.6;
      tip.style.left = `${Math.round(Math.max(half, Math.min(size.w - half, x)))}px`;
    };
    const onMove = (e: PointerEvent) => {
      const x = localX(e);
      hoverX = x;
      if (dragX >= 0) { dragX = x; setScrub(true, fracAt(x, size.w) * usePlayer.getState().duration); }
      showTip(x); kick();
    };
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || trackId == null || usePlayer.getState().duration <= 0) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      dragX = hoverX = localX(e);
      setScrub(true, fracAt(dragX, size.w) * usePlayer.getState().duration);
      showTip(dragX); kick();
    };
    const endDrag = (commit: boolean) => {
      if (dragX < 0) return;
      const s = usePlayer.getState();
      const t = fracAt(dragX, size.w) * s.duration;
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
      const step = e.shiftKey ? 30 : 5;
      const t = Math.max(0, Math.min(s.duration - 0.5, getPosition() + (e.deltaY < 0 ? step : -step)));
      usePlayer.setState({ position: t, positionAt: Date.now() });
      void api.seek(t);
      invalidate();
    };

    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onCancel);
    canvas.addEventListener('pointerleave', onLeave);
    canvas.addEventListener('lostpointercapture', onLost);
    canvas.addEventListener('wheel', onWheel, { passive: false });

    const unfit = fitCanvas(canvas, size, () => invalidate(true));
    const unTheme = onThemeChange(() => invalidate(true));
    setTrack(usePlayer.getState().trackId);
    const unPlayer = usePlayer.subscribe((n, p) => {
      if (n.trackId !== p.trackId) setTrack(n.trackId);
      else if (n.status !== p.status || n.position !== p.position || n.positionAt !== p.positionAt || n.duration !== p.duration) invalidate();
    });

    return () => {
      unfit(); unTheme(); unPlayer(); removeTick?.();
      if (dragX >= 0) setScrub(false);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('pointercancel', onCancel);
      canvas.removeEventListener('pointerleave', onLeave);
      canvas.removeEventListener('lostpointercapture', onLost);
      canvas.removeEventListener('wheel', onWheel);
    };
  }, []);

  return (
    <div ref={wrapRef} className={`wf ${className ?? ''}`}>
      <canvas ref={canvasRef} className="wf-canvas" />
      <div ref={tipRef} className="wf-tip mono" />
    </div>
  );
});
