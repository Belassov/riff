/**
 * Toasts: bottom-centre above the transport, `--tx` background / `--bg` text, optional action, 2.8 s
 * (lifetime is owned by `toast()` in store/ui.ts; the CSS animation fades in and out within the same 2.8 s).
 */
import { useUi } from '@/store/ui';

export function Toasts() {
  const toasts = useUi((s) => s.toasts);
  const mini = useUi((s) => s.mini);
  if (!toasts.length) return null;
  return (
    <div className={`toasts ${mini ? 'mini' : ''}`} role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="toast">
          <span className="ellipsis">{t.text}</span>
          {t.action && (
            <button className="toast-btn" onClick={() => { t.action!.run(); useUi.setState((s) => ({ toasts: s.toasts.filter((x) => x.id !== t.id) })); }}>
              {t.action.label}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
