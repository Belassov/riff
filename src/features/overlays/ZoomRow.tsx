/** «Масштаб интерфейса» section of the layout drawer (lib/zoom.ts: real WebView zoom; Ctrl+= / Ctrl+− / Ctrl+0). */
import { isTauri } from '@/api';
import { useT } from '@/i18n';
import { clampZoom, setZoom, useZoom, ZOOM_STEPS } from '@/lib/zoom';
import { useSettings } from '@/store/settings';
import { Segment } from './shared';

const OPTIONS = ZOOM_STEPS.map((s) => [String(s), String(Math.round(s * 100))] as [string, string]);

export function ZoomRow() {
  const t = useT();
  const zoom = useSettings((s) => s.uiZoom);
  const available = useZoom((s) => s.available);
  return (
    <section className="drawer-sec" data-drawer-target="zoom">
      <div className="label">{t('overlays.zoom.title')}</div>
      <Segment label={t('overlays.zoom.label')} value={String(clampZoom(zoom))} options={OPTIONS} onChange={(v) => setZoom(Number(v))} disabled={available !== true} />
      <div className="drawer-note">
        {available !== false ? t('overlays.zoom.keys')
          : isTauri ? t('overlays.zoom.unavailable')
          : t('overlays.zoom.browser')}
      </div>
    </section>
  );
}
