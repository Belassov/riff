/**
 * «Масштаб интерфейса» (settings.uiZoom, 80–150 %; Ctrl+= / Ctrl+− / Ctrl+0, Оформление → «Масштаб интерфейса»).
 *
 * Applied as real WebView zoom (`getCurrentWebview().setZoom`) — the same thing a browser's Ctrl+Plus does, so
 * layout breakpoints, pointer coordinates, canvases and virtual lists all stay consistent (CSS `zoom` on <html>
 * does not: every `position:fixed` placed from clientX/clientY lands in the wrong spot).
 *   - Needs the Tauri capability `core:webview:allow-set-webview-zoom`. Without it the feature reports
 *     «unavailable» (commands disabled, the setting row greyed) instead of pretending to work.
 *   - In a plain browser (`npm run dev`) the browser's own zoom is the same feature, so nothing is intercepted there.
 *   - Both fixed-size mini player layouts render at 100 %.
 */
import { create } from 'zustand';
import { isTauri } from '@/api';
import { t } from '@/i18n';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';

export const ZOOM_STEPS = [0.8, 0.9, 1, 1.1, 1.25, 1.5] as const;
export const clampZoom = (z: number) => (Number.isFinite(z) ? Math.max(ZOOM_STEPS[0], Math.min(ZOOM_STEPS[ZOOM_STEPS.length - 1], Math.round(z * 100) / 100)) : 1);
export const zoomLabel = (z: number) => t('common.unit.percent', { v: String(Math.round(z * 100)) });

/** Next step up / down from `z` (pure). */
export function stepZoom(z: number, dir: 1 | -1): number {
  const cur = clampZoom(z);
  if (dir > 0) return ZOOM_STEPS.find((s) => s > cur + 0.001) ?? cur;
  return [...ZOOM_STEPS].reverse().find((s) => s < cur - 0.001) ?? cur;
}

/** null = not probed yet; false = cannot zoom here (plain browser, or the capability is missing). */
export const useZoom = create<{ available: boolean | null }>(() => ({ available: isTauri ? null : false }));
export const zoomAvailable = () => useZoom.getState().available === true;

let applied = 1;
async function apply(z: number) {
  if (!isTauri || useZoom.getState().available === false) return;
  try {
    const { getCurrentWebview } = await import('@tauri-apps/api/webview');
    await getCurrentWebview().setZoom(z);
    applied = z;
    useZoom.setState({ available: true });
  } catch {
    useZoom.setState({ available: false }); // no permission in this build
  }
}

const wanted = () => (useUi.getState().mini ? 1 : clampZoom(useSettings.getState().uiZoom));

/** Call once after settings are loaded: applies the saved zoom and keeps following the setting / mini mode. */
export function initZoom() {
  if (!isTauri) return;
  void apply(wanted()); // also probes the capability (a no-op zoom of 1 still tells us whether we may zoom)
  const sync = () => { const z = wanted(); if (z !== applied) void apply(z); };
  useSettings.subscribe((n, p) => { if (n.uiZoom !== p.uiZoom) sync(); });
  useUi.subscribe((n, p) => { if (n.mini !== p.mini) sync(); });
}

export function setZoom(z: number) { useSettings.getState().set({ uiZoom: clampZoom(z) }); }
