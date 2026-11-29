/** Input / confirm dialogs for `askInput` / `askConfirm` (useUi().modal). Enter = OK, Esc = cancel (app.escape). */
import { useRef, useState } from 'react';
import { useT } from '@/i18n';
import { useUi, type ModalRequest } from '@/store/ui';
import { LeavingContext, OverlayFrame, usePresence } from './shared';

export function Modal() {
  const { shown: m, leaving, gen } = usePresence(useUi((s) => s.modal));
  if (!m) return null;
  return <LeavingContext.Provider value={leaving} key={gen}><Dialog key={`${m.kind}:${m.title}`} m={m} /></LeavingContext.Provider>;
}

function Dialog({ m }: { m: ModalRequest }) {
  const t = useT();
  const [value, setValue] = useState(m.value ?? '');
  const done = useRef(false);
  const finish = (v: string | null) => {
    if (done.current) return; done.current = true;
    useUi.setState({ modal: null });
    m.resolve(v);
  };
  const ok = () => { if (m.kind === 'input' && !value.trim()) return; finish(m.kind === 'input' ? value : ''); };
  return (
    <OverlayFrame align="center" width={440} className="dlg" label={m.title} onClose={() => finish(null)} z={75}>
      <form onSubmit={(e) => { e.preventDefault(); ok(); }}>
        <div className="dlg-body">
          <div className="dlg-title display">{m.title}</div>
          {m.text && <div className="dlg-text">{m.text}</div>}
          {m.kind === 'input' && (
            <div className="field dlg-field">
              <input data-autofocus value={value} onChange={(e) => setValue(e.target.value)} spellCheck={false} aria-label={m.title} />
            </div>
          )}
        </div>
        <div className="dlg-foot">
          <button type="button" className="btn btn-sm" data-autofocus={m.focusCancel || undefined} onClick={() => finish(null)}>{t('common.action.cancel')}</button>
          <button type="submit" className={`btn btn-sm ${m.danger ? 'dlg-danger' : 'btn-primary'}`} data-autofocus={m.kind === 'confirm' && !m.focusCancel ? true : undefined}
            disabled={m.kind === 'input' && !value.trim()}>{m.okLabel ?? t('common.action.ok')}</button>
        </div>
      </form>
    </OverlayFrame>
  );
}
