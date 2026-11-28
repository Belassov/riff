/** «Масштаб интерфейса» section of the layout drawer (lib/zoom.ts: real WebView zoom; Ctrl+= / Ctrl+− / Ctrl+0). */
import { isTauri } from '@/api';
import { clampZoom, setZoom, useZoom, ZOOM_STEPS } from '@/lib/zoom';
import { useSettings } from '@/store/settings';
import { Segment } from './shared';

const OPTIONS = ZOOM_STEPS.map((s) => [String(s), String(Math.round(s * 100))] as [string, string]);

export function ZoomRow() {
  const zoom = useSettings((s) => s.uiZoom);
  const available = useZoom((s) => s.available);
  return (
    <section className="drawer-sec" style={{ gap: 10 }}>
      <div className="label">Масштаб интерфейса, %</div>
      <Segment label="Масштаб интерфейса" value={String(clampZoom(zoom))} options={OPTIONS} onChange={(v) => setZoom(Number(v))} disabled={available !== true} />
      <div className="drawer-note">
        {available !== false ? 'Ctrl + · Ctrl − · Ctrl 0 — крупнее, мельче, 100 %. Мини-плеер всегда в 100 %.'
          : isTauri ? 'Недоступно в этой сборке приложения.'
          : 'В браузере это масштаб самого браузера: Ctrl + и Ctrl −.'}
      </div>
    </section>
  );
}
