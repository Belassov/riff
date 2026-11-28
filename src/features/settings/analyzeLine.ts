/**
 * One readable line for the background analysis (`AnalyzeProgress`, event `library:analyze`):
 *   «Анализ звука: 1 234 из 4 333 треков» · «громкость и спектр»   — decoding the albums
 *   «Анализ звука: расчёт кривых Авто-EQ»                           — the curve pass after it
 * The pass decodes every file once and measures loudness and the spectrum together, so the user sees ONE counter.
 *
 * Contract (AGENTS.md §2, `AnalyzeProgress`): `done` / `total` are the overall progress of the pass — tracks fully
 * analysed / all in-library tracks; `spectra*` and `loudness*` are detail and are not shown.
 * Defensive on top of that (until 0.2.0 `done` / `total` were the loudness-only counters and stood still while
 * albums that only lacked spectra were processed): if the main pair is empty or already complete while spectra
 * are still pending, the spectra pair is the overall one; `done` never exceeds `total`; and
 * `stableAnalyzeLine()` keeps the number from running backwards inside one pass (a late event with an older count).
 */
import type { AnalyzeProgress } from '@/api/types';
import { t } from '@/i18n';

export interface AnalyzeLine {
  /** «Анализ звука: N из M треков» / «Анализ звука: расчёт кривых Авто-EQ». */
  text: string;
  /** Short phase note for the right side of the line; '' when the text says it all. */
  phase: string;
  done: number;
  total: number;
  /** 0..1; null = no meaningful fraction (curve pass, nothing counted yet) → indeterminate bar. */
  frac: number | null;
  album: string | null;
}

const int = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/** Overall done / total of the pass from whatever counters the backend filled in. */
export function overall(p: Pick<AnalyzeProgress, 'done' | 'total' | 'spectraDone' | 'spectraTotal'>): { done: number; total: number } {
  const total = int(p.total), done = Math.min(int(p.done), total);
  const sTotal = int(p.spectraTotal), sDone = Math.min(int(p.spectraDone), sTotal);
  // nothing (left) to count in the main pair, but spectra are still being measured → that is the work going on
  if ((total === 0 || done >= total) && sTotal > 0 && sDone < sTotal) return { done: sDone, total: sTotal };
  return { done, total };
}

/** null = nothing is running (no line). `minDone` = a count already shown for this pass (see `stableAnalyzeLine`). */
export function analyzeLine(p: AnalyzeProgress | null | undefined, minDone = 0): AnalyzeLine | null {
  if (!p) return null;
  if (p.phase === 'curves') return { text: t('settings.analyze.curves'), phase: '', done: 0, total: 0, frac: null, album: null };
  if (!p.running) return null;
  const o = overall(p), total = o.total, done = Math.min(total, Math.max(o.done, minDone));
  if (!total) return { text: t('settings.analyze.prepare'), phase: '', done: 0, total: 0, frac: null, album: p.currentAlbum ?? null };
  return {
    text: t('settings.analyze.progress', { done, n: total }),
    phase: t('settings.analyze.phase'), done, total, frac: done / total, album: p.currentAlbum ?? null,
  };
}

/**
 * `analyzeLine` with a memory: inside one pass the count never runs backwards (a late event with an older
 * number). A different total, the curve pass or the end of the pass starts over.
 */
export function stableAnalyzeLine(): (p: AnalyzeProgress | null | undefined) => AnalyzeLine | null {
  let total = -1, best = 0;
  return (p) => {
    const line = analyzeLine(p);
    if (!line || !line.total) { total = -1; best = 0; return line; }
    if (line.total !== total) { total = line.total; best = line.done; return line; }
    if (line.done >= best) { best = line.done; return line; }
    return analyzeLine(p, best);
  };
}
