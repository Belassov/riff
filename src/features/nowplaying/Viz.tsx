/**
 * Spectrum (the engine's 36 bands) and stereo VU meters drawn on canvas from `vizRef` (backend frames, 60 Hz).
 * UI-side ballistics (vizMath.ts): near-instant attack, quick gravity release, peak caps hold .5 s then fall.
 * VU: the bar is the 50 ms RMS, the cap is the bar's held maximum (hold .5 s, then falls). Geometry is snapped to device pixels
 * (crisp at 125/150 %). Paused/stopped → bars fall to 0, then the rAF tick stops. Zero React renders after mount.
 */
import { memo, useEffect, useRef } from 'react';
import type { VizFrame } from '@/api/types';
import { addTick, fitCanvas, onThemeChange, palette, type CanvasSize } from '@/lib/canvas';
import { usePlayer, vizFrameAt, vizRef } from '@/store/player';
import { bandAt, createLevels, SPECTRUM_BANDS, stepLevels } from './vizMath';
import { useVizStream } from './vizStream';

export type VizKind = 'spectrum' | 'vu' | 'vuh';
/** Frames older than this are treated as silence (stream stopped / stalled). */
const STALE_MS = 250;
/** VU cap source: false = the bar's own held maximum (default), true = the engine's sample peak. */
const VU_SAMPLE_PEAK_CAP = false;

export const Viz = memo(function Viz({ kind, className, showEmptyBands = false }: { kind: VizKind; className?: string; showEmptyBands?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useVizStream(true);

  useEffect(() => {
    const canvas = ref.current!, ctx = canvas.getContext('2d')!;
    const size: CanvasSize = { w: 0, h: 0, dpr: 1 };
    const N = kind === 'spectrum' ? SPECTRUM_BANDS : 2;
    const L = createLevels(N);
    let last = 0, alive = false;
    let removeTick: (() => void) | null = null;
    let frame: VizFrame | null = null;

    const target = (i: number) => {
      if (!frame) return 0;
      if (kind === 'spectrum') return bandAt(frame.bands, i, N);
      return i === 0 ? frame.rmsL : frame.rmsR;
    };
    const peak = (i: number) => {
      if (!frame) return 0;
      return i === 0 ? frame.peakL : frame.peakR;
    };

    const draw = () => {
      const { w: W, h: H, dpr } = size;
      if (!W || !H) return;
      const P = palette();
      const cw = canvas.width, ch = canvas.height;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, cw, ch);
      const px = (v: number) => Math.round(v * dpr);
      if (kind === 'spectrum') {
        // Device-pixel columns: bar i spans [x(i), x(i+1) − gap).
        const gap = Math.max(1, px(2)), base = Math.max(1, px(1)), cap = Math.max(1, px(2));
        const span = ch - base - cap - px(1);
        ctx.fillStyle = P.line; ctx.fillRect(0, ch - base, cw, base);
        if (showEmptyBands) {
          // Neutral marks keep the spectrum anchored to its first slot when the low bands are quiet.
          ctx.fillStyle = P.line2;
          for (let i = 0; i < N; i++) {
            if (L.lv[i] > 0) continue;
            const x0 = Math.round((i * cw) / N), x1 = Math.round(((i + 1) * cw) / N) - gap;
            ctx.fillRect(x0, ch - 2 * base, Math.max(1, x1 - x0), base);
          }
        }
        ctx.fillStyle = P.accGfx;
        for (let i = 0; i < N; i++) {
          if (L.lv[i] <= 0) continue;
          const x0 = Math.round((i * cw) / N), x1 = Math.round(((i + 1) * cw) / N) - gap;
          const h = Math.max(1, Math.round(L.lv[i] * span));
          ctx.fillRect(x0, ch - base - h, Math.max(1, x1 - x0), h);
        }
        ctx.fillStyle = P.acc2;
        for (let i = 0; i < N; i++) {
          if (L.pk[i] <= 0.01) continue;
          const x0 = Math.round((i * cw) / N), x1 = Math.round(((i + 1) * cw) / N) - gap;
          const y = ch - base - cap - Math.round(L.pk[i] * span);
          ctx.fillRect(x0, y, Math.max(1, x1 - x0), cap);
        }
        return;
      }
      // VU: segmented LED columns (vertical, right panel) or rows (horizontal, mini player).
      const vert = kind === 'vu', len = vert ? ch : cw;
      const S = Math.max(8, Math.floor((vert ? H : W) / 5));
      const gapC = vert ? px(4) : px(3), cross = vert ? cw : ch;
      const cwid = Math.floor((cross - gapC) / 2);
      const segGap = Math.max(1, px(2));
      const cols = [P.vu1, P.vu2, P.vu3];
      for (let c = 0; c < 2; c++) {
        const off = c * (cwid + gapC);
        const pkSeg = L.pk[c] > 0.01 ? Math.min(S - 1, Math.floor(L.pk[c] * S)) : -1;
        for (let s = 0; s < S; s++) {
          const fr = s / S;
          const lit = (L.lv[c] > 0 && fr < L.lv[c]) || s === pkSeg;
          ctx.fillStyle = lit ? cols[fr < 0.6 ? 0 : fr < 0.85 ? 1 : 2] : P.s3;
          const a = Math.round((s * len) / S), b = Math.round(((s + 1) * len) / S) - segGap;
          if (vert) ctx.fillRect(off, len - b, cwid, Math.max(1, b - a));
          else ctx.fillRect(a, off, Math.max(1, b - a), cwid);
        }
      }
    };

    const tick = (now: number) => {
      const s = usePlayer.getState();
      const wallNow = performance.now();
      frame = s.status === 'playing' && wallNow - vizRef.at < STALE_MS ? vizFrameAt(wallNow) : null;
      const dt = last ? (now - last) / 1000 : 1 / 60;
      last = now;
      // VU cap = held maximum of the bar itself (user: the cap must sit where the bar reached; the sample peak
      // floated 6–15 dB above the RMS bar and looked broken). `peak` stays for a possible "true peak" mode.
      alive = stepLevels(L, target, now / 1000, dt, VU_SAMPLE_PEAK_CAP && kind !== 'spectrum' ? peak : undefined);
      draw();
      if (s.status !== 'playing' && !alive && removeTick) { removeTick(); removeTick = null; last = 0; }
    };
    const kick = () => { if (!removeTick) removeTick = addTick(tick); };

    const unfit = fitCanvas(canvas, size, () => { draw(); kick(); });
    const unTheme = onThemeChange(() => { draw(); kick(); });
    const unPlayer = usePlayer.subscribe((n, p) => { if (n.status !== p.status) kick(); });
    kick();
    return () => { unfit(); unTheme(); unPlayer(); removeTick?.(); };
  }, [kind, showEmptyBands]);

  return <canvas ref={ref} className={className} style={{ display: 'block', width: '100%', height: '100%' }} />;
});
