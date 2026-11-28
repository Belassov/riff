/**
 * Blocking screen shown INSTEAD of the app when the backend could not start: library.sqlite is corrupt, locked by
 * another program or written by a newer Riff, or the data folder is not writable (src-tauri/src/lifecycle.rs).
 * Ways out: «Повторить» (try again as is), «Открыть папку данных», «Восстановить из резервной копии» (the copy
 * riff-library made before the last database upgrade) and «Начать с новой базой» — in both cases the unreadable
 * file is moved aside as `library.sqlite.bad-<дата>`, never deleted. When the backend comes up the screen
 * unmounts and main.tsx boots the app normally (no reload).
 *
 * Mounted by main.tsx before anything else touches the backend, so it must not depend on the stores that need a
 * library (only ui.json for the theme). Browser mock: `?dberror=1`.
 */
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '@/api';
import type { StartupError } from '@/api/types';
import { fmtDate, t, useT, type Key } from '@/i18n';
import { tn } from '@/i18n/nodes';
import { isStyleName } from '@/lib/styles';
import { applyTheme } from '@/lib/theme';
import { explainOsError } from './explain';
import './startup.css';

const fileName = (p: string) => p.split(/[\\/]/).pop() || p;

/** `library.sqlite.pre-v5-20261128-183000.bak` (UTC stamp) → «28.11.2026, 21:30» in local time; '' if the name is odd. */
export function backupDate(name: string): string {
  const m = /-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-\d+)?\.bak$/.exec(name);
  if (!m) return '';
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  return Number.isNaN(d.getTime()) ? '' : fmtDate(d, { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

type Act = 'retry' | 'reset' | 'restore';

/** The localized sentence for a structured reason (the backend's own `message` is only the fallback / raw detail). */
const DB_MSG = {
  corrupt: 'startup.msg.corrupt', newerSchema: 'startup.msg.newerSchema', locked: 'startup.msg.locked', io: 'startup.msg.io', other: 'startup.msg.failed',
} as const satisfies Record<StartupError['reason'], Key>;
export function startupMessage(err: Pick<StartupError, 'kind' | 'reason' | 'message'>): string {
  if (err.kind === 'dataDir') return t('startup.msg.dataDir');
  const k = (DB_MSG as Record<string, Key | undefined>)[err.reason];
  return k ? t(k) : err.message;
}

function Screen({ initial, onStarted }: { initial: StartupError; onStarted: () => void }) {
  const t = useT();
  const [err, setErr] = useState(initial);
  const [busy, setBusy] = useState<null | Act>(null);
  const [note, setNote] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | 'reset' | 'restore'>(null);

  const run = async (kind: Act) => {
    if (busy) return;
    setBusy(kind); setNote(null);
    try {
      const next = kind === 'retry' ? await api.startupRetry() : kind === 'reset' ? await api.startupResetDatabase() : await api.startupRestoreBackup();
      if (!next) { onStarted(); return; }
      setErr(next); setConfirm(null);
      setNote(kind === 'retry' ? t('startup.note.retry') : kind === 'reset' ? t('startup.note.reset') : t('startup.note.restore'));
    } catch (e) {
      setNote(String(e instanceof Error ? e.message : e));
    }
    setBusy(null);
  };
  const ask = (what: 'reset' | 'restore') => { setNote(null); setConfirm(what); };
  const when = err.backup ? backupDate(err.backup) : '';
  const badName = <span className="se-mono">{fileName(err.dbPath)}.bad-…</span>;
  // The backend's sentence says WHAT failed; the OS error code inside `detail` often says WHY (no access, no disk …).
  const why = explainOsError(err.detail);

  return (
    <div className="se" data-startup-error={err.kind} role="alertdialog" aria-labelledby="se-title" aria-describedby="se-msg">
      <div className="se-card surface">
        <div className="label">{t('startup.kicker')}</div>
        <h1 id="se-title" className="se-title">{err.kind === 'database' ? t('startup.title.database') : t('startup.title.dataDir')}</h1>
        <p id="se-msg" className="se-msg">{startupMessage(err)}{why && <> {why}</>}</p>
        <p className="se-hint">
          {err.kind === 'database'
            ? t('startup.hint.database')
            : t('startup.hint.dataDir')}
        </p>
        <dl className="se-facts">
          <dt className="label">{err.kind === 'database' ? t('startup.fact.file') : t('startup.fact.folder')}</dt>
          <dd className="se-mono">{err.kind === 'database' ? err.dbPath : err.dataDir}</dd>
          {err.backup && <><dt className="label">{t('startup.fact.backup')}</dt><dd className="se-mono">{err.backup}{when && ` · ${when}`}</dd></>}
        </dl>
        {/* What the system / SQLite said, word for word: useful for a bug report, noise for everyone else. */}
        {(err.detail || err.message) && (
          <details className="se-details">
            <summary>{t('common.action.details')}</summary>
            {err.message && err.message !== startupMessage(err) && <div className="se-mono" data-message>{err.message}</div>}
            {err.detail && <div className="se-mono" data-detail>{err.detail}</div>}
          </details>
        )}

        {confirm === 'reset' && (
          <div className="se-confirm">
            <p className="se-msg">
              {tn(t('startup.confirm.reset'), { name: badName })}
            </p>
            <div className="se-actions">
              <button className="btn btn-primary se-primary" data-act="reset-confirm" disabled={!!busy} onClick={() => void run('reset')}>{busy === 'reset' ? t('startup.busy.reset') : t('startup.act.resetShort')}</button>
              <button className="btn" data-act="cancel" disabled={!!busy} onClick={() => setConfirm(null)}>{t('common.action.cancel')}</button>
            </div>
          </div>
        )}
        {confirm === 'restore' && (
          <div className="se-confirm">
            <p className="se-msg">
              {tn(t(when ? 'startup.confirm.restoreDated' : 'startup.confirm.restore'), { when: <span className="se-mono">{when}</span>, name: badName })}
            </p>
            <div className="se-actions">
              <button className="btn btn-primary se-primary" data-act="restore-confirm" disabled={!!busy} onClick={() => void run('restore')}>{busy === 'restore' ? t('startup.busy.restore') : t('startup.act.restoreShort')}</button>
              <button className="btn" data-act="cancel" disabled={!!busy} onClick={() => setConfirm(null)}>{t('common.action.cancel')}</button>
            </div>
          </div>
        )}
        {!confirm && (
          <div className="se-actions">
            <button className="btn btn-primary se-primary" data-act="retry" autoFocus disabled={!!busy} onClick={() => void run('retry')}>{busy === 'retry' ? t('startup.busy.retry') : t('common.action.retry')}</button>
            <button className="btn" data-act="folder" disabled={!!busy} onClick={() => void api.openDataFolder().catch((e) => setNote(String(e)))}>{t('startup.act.openData')}</button>
            {err.backup && <button className="btn" data-act="restore" disabled={!!busy} onClick={() => ask('restore')}>{t('startup.act.restore')}</button>}
            {err.canReset && <button className="btn" data-act="reset" disabled={!!busy} onClick={() => ask('reset')}>{t('startup.act.reset')}</button>}
          </div>
        )}
        <div className="se-note" role="status" aria-live="polite">{note}</div>
      </div>
    </div>
  );
}

/**
 * Show the screen and resolve once the backend has started (retry, restored backup or fresh database). The caller
 * then boots the app into the same #root.
 */
export async function showStartupError(err: StartupError): Promise<void> {
  // The theme lives in ui.json, which does not depend on the library: the screen looks like the user's Riff.
  try {
    const s = (await api.loadUiState()) as { style?: unknown; mode?: unknown } | null;
    applyTheme(isStyleName(s?.style) ? s.style : 'kinetic', s?.mode === 'light' ? 'light' : 'dark', 'medium');
  } catch { /* defaults from tokens.css */ }
  const testMode = (window as { __RIFF_TEST_MODE__?: boolean }).__RIFF_TEST_MODE__ === true;
  const root = createRoot(document.getElementById('root')!);
  await new Promise<void>((started) => {
    root.render(<Screen initial={err} onStarted={started} />);
    // Same rule as the normal boot: show the native window only after the first paint. E2E instances stay hidden;
    // the harness waits for `__riffTest.bootMs`, so the error screen reports itself the same way.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (testMode) Object.assign(window, { __riffTest: { api, bootMs: performance.now(), startupError: err } });
      else if (api.kind === 'tauri') void api.uiReady().catch(() => import('@tauri-apps/api/window').then((m) => m.getCurrentWindow().show()));
    }));
  });
  root.unmount();
  if (testMode) Object.assign(window, { __riffTest: undefined }); // the real handle is set by the normal boot
}
