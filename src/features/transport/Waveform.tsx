/**
 * Waveform seekbar (DESIGN_BRIEF §3.7): 2 px bars on a 3 px step, played part `--acc`, rest `--mu` @ 38 %,
 * 2 px `--tx` playhead, 1 px hover preview line + time tooltip, click / drag to seek (pointer capture).
 *
 * Perf: zero React renders after mount. Bars are pre-rendered into two offscreen layers (played / rest)
 * whenever size, theme or peaks change; a frame is just two drawImage() calls + the playhead, and is skipped
 * entirely when the playhead hasn't moved a device pixel. The rAF tick runs only while playing, hovering
 * or dragging.
 */
import { memo, useEffect, useRef } from 'react';
import { api } from '@/api';
import type { TrackId } from '@/api/types';
import { addTick, fitCanvas, onThemeChange, palette, type CanvasSize } from '@/lib/canvas';
import { formatTime } from '@/lib/format';
import { getPosition, usePlayer } from '@/store/player';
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
      const bars = peaks ? resamplePeaks(peaks, n) : null;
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
      const hv = dragX >= 0 ? -1 : Math.round(hoverX * dpr);
      if (!dirty && px === lastPx && hv === lastHover) return;
      dirty = false; lastPx = px; lastHover = hv;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, cw, ch);
      const P = palette();
      if (trackId == null) { ctx.fillStyle = P.line; ctx.fillRect(0, Math.round(ch / 2), cw, Math.max(1, Math.round(dpr))); return; }
      if (px < cw) ctx.drawImage(rest, px, 0, cw - px, ch, px, 0, cw - px, ch);
      if (px > 0) ctx.drawImage(played, 0, 0, Math.min(px, cw), ch, 0, 0, Math.min(px, cw), ch);
      const ph = Math.max(2, Math.round(2 * dpr));
      ctx.fillStyle = P.tx;
      ctx.fillRect(Math.max(0, Math.min(cw - ph, px - (ph >> 1))), 0, ph, ch);
      if (hv >= 0) { ctx.globalAlpha = 0.5; ctx.fillRect(hv, 0, Math.max(1, Math.round(dpr)), ch); ctx.globalAlpha = 1; }
    };

    const needLoop = () => usePlayer.getState().status === 'playing' || hoverX >= 0 || dragX >= 0;
    const tick = () => { draw(); if (!needLoop() && removeTick) { removeTick(); removeTick = null; } };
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

    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onCancel);
    canvas.addEventListener('pointerleave', onLeave);
    canvas.addEventListener('lostpointercapture', onLost);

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
    };
  }, []);

  return (
    <div ref={wrapRef} className={`wf ${className ?? ''}`}>
      <canvas ref={canvasRef} className="wf-canvas" />
      <div ref={tipRef} className="wf-tip mono" />
    </div>
  );
});
