/**
 * Toasts sit above the main transport. Both mini layouts reserve the window for playback controls.
 * Lifetime is owned by `toast()` in store/ui.ts: 2.8 s, or 5 s when the toast has an action; hovering a toast
 * (or focusing its button) stops the clock, so «Отменить» cannot vanish under the pointer. The exit animation
 * is the `.out` class (set by the store shortly before removal).
 */
import { memo, useEffect } from 'react';
import { dismissToast, holdToast, releaseToast, useUi, type Toast } from '@/store/ui';

export function Toasts() {
  const toasts = useUi((s) => s.toasts);
  const mini = useUi((s) => s.mini);
  const visible = mini ? toasts.filter((t) => t.urgent) : toasts;
  if (!visible.length) return null;
  return (
    <div className={mini ? 'toasts mini-urgent' : 'toasts'} role="status" aria-live="polite">
      {visible.map((t) => <ToastItem key={t.id} t={t} />)}
    </div>
  );
}

const ToastItem = memo(function ToastItem({ t }: { t: Toast }) {
  // A held toast can unmount on entry to mini mode without receiving pointerleave or blur.
  useEffect(() => () => releaseToast(t.id), [t.id]);
  return (
    <div
      className={`toast${t.leaving ? ' out' : ''}`}
      onPointerEnter={() => holdToast(t.id)} onPointerLeave={() => releaseToast(t.id)}
      onFocus={() => holdToast(t.id)} onBlur={() => releaseToast(t.id)}
    >
      <span className="ellipsis">{t.text}</span>
      {t.action && (
        <button className="toast-btn" onClick={() => { t.action!.run(); dismissToast(t.id); }}>
          {t.action.label}
        </button>
      )}
    </div>
  );
});
