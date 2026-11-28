/**
 * «Что нового» — a small non-modal card in the bottom-right corner (above the transport). It never takes the
 * keyboard or blocks the app: ✕ / «Понятно» dismiss it (the release is then remembered in settings.lastSeenVersion),
 * «Открыть» runs the item's command and leaves the card in place so the next item is one click away.
 * Content: src/whatsnew.ts. Mounted in the main window frame only (not in the mini player / fullscreen view).
 */
import { memo, useEffect } from 'react';
import { getCommand, runCommand } from '@/commands/registry';
import { Icon } from '@/components/Icon';
import { WHATS_NEW } from '@/whatsnew';
import { dismissWhatsNew, maybeShowWhatsNew, useWhatsNew } from './store';
import './whatsnew.css';

export const WhatsNew = memo(function WhatsNew() {
  const open = useWhatsNew((s) => s.open);
  // After the first paint has settled, so the card slides in over a ready window.
  useEffect(() => { const id = setTimeout(maybeShowWhatsNew, 700); return () => clearTimeout(id); }, []);
  if (!open) return null;
  const entry = WHATS_NEW[0];
  return (
    <aside className="wn surface" role="complementary" aria-label="Что нового">
      <div className="wn-head">
        <Icon name="sparkle" size={16} className="wn-ico" />
        <div className="wn-title display">Что нового</div>
        <span className="wn-date mono">{entry.date}</span>
        <button className="icon-btn wn-x" title="Закрыть" aria-label="Закрыть" onClick={dismissWhatsNew}><Icon name="close" size={15} /></button>
      </div>
      <ul className="wn-list">
        {entry.items.map((it) => (
          <li key={it.title} className="wn-item">
            <div className="wn-text">
              <div className="wn-item-t">{it.title}</div>
              <div className="wn-item-s">{it.text}</div>
            </div>
            {it.command && getCommand(it.command) && (
              <button className="wn-open" onClick={() => runCommand(it.command!)} aria-label={`Открыть: ${it.title}`}>Открыть</button>
            )}
          </li>
        ))}
      </ul>
      <div className="wn-foot">
        <span className="wn-hint">Этот список всегда есть в «Настройки → О программе».</span>
        <button className="btn btn-sm btn-primary wn-ok" onClick={dismissWhatsNew}>Понятно</button>
      </div>
    </aside>
  );
});
