/**
 * Spectrum (36 bars) and stereo VU meters drawn on canvas from `vizRef` (backend frames, 60 Hz).
 * UI-side smoothing: attack .45 / decay .1 / peak hold .5 s (vizMath.ts). Paused/stopped → bars fall to 0,
 * then the rAF tick stops. Zero React renders after mount.
 */
import { memo, useEffect, useRef } from 'react';
import { addTick, fitCanvas, onThemeChange, palette, type CanvasSize } from '@/lib/canvas';
import { usePlayer, vizRef } from '@/store/player';
import { createLevels, stepLevels } from './vizMath';
import { useVizStream } from './vizStream';

export type VizKind = 'spectrum' | 'vu' | 'vuh';
export const SPECTRUM_BARS = 36;
/** Frames older than this are treated as silence (stream stopped / stalled). */
const STALE_MS = 250;

export const Viz = memo(function Viz({ kind, className }: { kind: VizKind; className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useVizStream(true);

  useEffect(() => {
    const canvas = ref.current!, ctx = canvas.getContext('2d')!;
    const size: CanvasSize = { w: 0, h: 0, dpr: 1 };
    const N = kind === 'spectrum' ? SPECTRUM_BARS : 2;
    const L = createLevels(N);
    let last = 0, alive = false;
    let removeTick: (() => void) | null = null;
    let live = false;

    const target = (i: number) => {
      const f = vizRef.frame;
      if (!live || !f) return 0;
      if (kind === 'spectrum') return f.bands[i] ?? 0;
      return i === 0 ? f.peakL : f.peakR;
    };

    const draw = () => {
      const { w: W, h: H, dpr } = size;
      if (!W || !H) return;
      const P = palette();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      if (kind === 'spectrum') {
        const bw = W / N, w = Math.max(1, bw - 2), span = H - 4;
        ctx.fillStyle = P.line; ctx.fillRect(0, H - 1, W, 1);
        ctx.fillStyle = P.acc;
        for (let i = 0; i < N; i++) { if (L.lv[i] <= 0) continue; const h = Math.max(1, L.lv[i] * span); ctx.fillRect(i * bw, H - h, w, h); }
        ctx.fillStyle = P.acc2;
        for (let i = 0; i < N; i++) { if (L.pk[i] <= 0) continue; ctx.fillRect(i * bw, H - 3 - L.pk[i] * span, w, 2); }
        return;
      }
      const vert = kind === 'vu', len = vert ? H : W;
      const S = Math.max(8, Math.floor(len / 5)), sl = len / S;
      const cw = vert ? (W - 4) / 2 : (H - 3) / 2;
      const cols = [P.vu1, P.vu2, P.vu3];
      for (let ch = 0; ch < 2; ch++) {
        const off = ch * (cw + (vert ? 4 : 3));
        for (let s = 0; s < S; s++) {
          const fr = s / S;
          const lit = (L.lv[ch] > 0 && fr < L.lv[ch]) || (L.pk[ch] > 0 && Math.abs(fr - L.pk[ch]) < 1 / S);
          ctx.fillStyle = lit ? cols[fr < 0.6 ? 0 : fr < 0.85 ? 1 : 2] : P.s3;
          if (vert) ctx.fillRect(off, H - (s + 1) * sl + 1, cw, sl - 2);
          else ctx.fillRect(s * sl, off, sl - 2, cw);
        }
      }
    };

    const tick = (now: number) => {
      const s = usePlayer.getState();
      live = s.status === 'playing' && performance.now() - vizRef.at < STALE_MS;
      const dt = last ? (now - last) / 1000 : 1 / 60;
      last = now;
      alive = stepLevels(L, target, now / 1000, dt);
      draw();
      if (s.status !== 'playing' && !alive && removeTick) { removeTick(); removeTick = null; last = 0; }
    };
    const kick = () => { if (!removeTick) removeTick = addTick(tick); };

    const unfit = fitCanvas(canvas, size, () => { draw(); kick(); });
    const unTheme = onThemeChange(() => { draw(); kick(); });
    const unPlayer = usePlayer.subscribe((n, p) => { if (n.status !== p.status) kick(); });
    kick();
    return () => { unfit(); unTheme(); unPlayer(); removeTick?.(); };
  }, [kind]);

  return <canvas ref={ref} className={className} style={{ display: 'block', width: '100%', height: '100%' }} />;
});
