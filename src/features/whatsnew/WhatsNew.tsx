/**
 * «Что нового» — a small non-modal card in the bottom-right corner (above the transport). It never takes the
 * keyboard or blocks the app: ✕ / «Понятно» dismiss it (the release is then remembered in settings.lastSeenVersion),
 * «Открыть» runs the item's command and leaves the card in place so the next item is one click away.
 * Content: src/whatsnew.ts. Mounted in the main window frame only (not in the mini player / fullscreen view).
 */
import { memo, useEffect, useState } from 'react';
import { getCommand, runCommand } from '@/commands/registry';
import { Icon } from '@/components/Icon';
import { useT, type Key } from '@/i18n';
import { WHATS_NEW } from '@/whatsnew';
import { dismissWhatsNew, maybeShowWhatsNew, useWhatsNew } from './store';
import './whatsnew.css';

export const WhatsNew = memo(function WhatsNew() {
  const t = useT();
  const open = useWhatsNew((s) => s.open);
  const [idx, setIdx] = useState(0);
  // After the first paint has settled, so the card slides in over a ready window.
  useEffect(() => { const id = setTimeout(maybeShowWhatsNew, 700); return () => clearTimeout(id); }, []);
  useEffect(() => { if (open) setIdx(0); }, [open]);
  if (!open) return null;
  const entry = WHATS_NEW[idx] ?? WHATS_NEW[0];
  const k = (id: string, leaf: 'title' | 'text') => `whatsnew.${entry.key}.items.${id}.${leaf}` as Key;
  return (
    <aside className="wn surface" role="complementary" aria-label={t('whatsnew.title')}>
      <div className="wn-head">
        <Icon name="sparkle" size={16} className="wn-ico" />
        <div className="wn-title display">{t('whatsnew.title')}</div>
        {WHATS_NEW.length > 1 && (
          <div className="wn-nav mono">
            <button type="button" className="icon-btn wn-nav-btn" disabled={idx >= WHATS_NEW.length - 1} title={WHATS_NEW[idx + 1] ? `v${WHATS_NEW[idx + 1].version}` : undefined}
              aria-label={t('common.action.back')} onClick={() => setIdx((i) => Math.min(WHATS_NEW.length - 1, i + 1))}><Icon name="chevronLeft" size={13} /></button>
            <span className="wn-ver">v{entry.version}</span>
            <button type="button" className="icon-btn wn-nav-btn" disabled={idx <= 0} title={WHATS_NEW[idx - 1] ? `v${WHATS_NEW[idx - 1].version}` : undefined}
              aria-label={t('common.action.open')} onClick={() => setIdx((i) => Math.max(0, i - 1))}><Icon name="chevronRight" size={13} /></button>
          </div>
        )}
        <span className="wn-date mono">{t(`whatsnew.${entry.key}.date` as Key)}</span>
        <button className="icon-btn wn-x" title={t('common.action.close')} aria-label={t('common.action.close')} onClick={dismissWhatsNew}><Icon name="close" size={15} /></button>
      </div>
      <ul className="wn-list">
        {entry.items.map((it) => (
          <li key={it.id} className="wn-item">
            <div className="wn-text">
              <div className="wn-item-t">{t(k(it.id, 'title'))}</div>
              <div className="wn-item-s">{t(k(it.id, 'text'))}</div>
            </div>
            {it.command && getCommand(it.command) && (
              <button className="wn-open" onClick={() => runCommand(it.command!)} aria-label={t('whatsnew.openItem', { title: t(k(it.id, 'title')) })}>{t('common.action.open')}</button>
            )}
          </li>
        ))}
      </ul>
      <div className="wn-foot">
        <span className="wn-hint">{t('whatsnew.hint')}</span>
        <button className="btn btn-sm btn-primary wn-ok" onClick={dismissWhatsNew}>{t('whatsnew.ok')}</button>
      </div>
    </aside>
  );
});
