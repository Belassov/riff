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
import { isStyleName } from '@/lib/styles';
import { applyTheme } from '@/lib/theme';
import './startup.css';

const fileName = (p: string) => p.split(/[\\/]/).pop() || p;

/** `library.sqlite.pre-v5-20261128-183000.bak` (UTC stamp) → «28.11.2026, 21:30» in local time; '' if the name is odd. */
export function backupDate(name: string): string {
  const m = /-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-\d+)?\.bak$/.exec(name);
  if (!m) return '';
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

type Act = 'retry' | 'reset' | 'restore';

function Screen({ initial, onStarted }: { initial: StartupError; onStarted: () => void }) {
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
      setNote(kind === 'retry' ? 'Не получилось: ошибка та же.' : kind === 'reset' ? 'Не удалось начать с новой базой.' : 'Резервная копия тоже не открылась.');
    } catch (e) {
      setNote(String(e instanceof Error ? e.message : e));
    }
    setBusy(null);
  };
  const ask = (what: 'reset' | 'restore') => { setNote(null); setConfirm(what); };
  const when = err.backup ? backupDate(err.backup) : '';
  const badName = <span className="se-mono">{fileName(err.dbPath)}.bad-…</span>;

  return (
    <div className="se" data-startup-error={err.kind} role="alertdialog" aria-labelledby="se-title" aria-describedby="se-msg">
      <div className="se-card surface">
        <div className="label">Riff не запустился</div>
        <h1 id="se-title" className="se-title">{err.kind === 'database' ? 'Библиотека не открывается' : 'Папка данных недоступна'}</h1>
        <p id="se-msg" className="se-msg">{err.message}</p>
        <p className="se-hint">
          {err.kind === 'database'
            ? 'В этом файле хранятся плейлисты, счётчики прослушиваний и ♥. Музыкальные файлы в порядке — Riff их не изменяет.'
            : 'Riff хранит настройки и библиотеку в этой папке рядом с программой. Проверьте, что она не только для чтения и диск на месте.'}
        </p>
        <dl className="se-facts">
          <dt className="label">{err.kind === 'database' ? 'Файл' : 'Папка'}</dt>
          <dd className="se-mono">{err.kind === 'database' ? err.dbPath : err.dataDir}</dd>
          <dt className="label">Ошибка</dt>
          <dd className="se-mono">{err.detail}</dd>
          {err.backup && <><dt className="label">Копия</dt><dd className="se-mono">{err.backup}{when && ` · ${when}`}</dd></>}
        </dl>

        {confirm === 'reset' && (
          <div className="se-confirm">
            <p className="se-msg">
              Текущий файл останется рядом под именем {badName} — его можно будет вернуть. Riff начнёт с пустой библиотекой: папки с музыкой нужно будет выбрать заново, плейлисты и статистика начнутся с нуля.
            </p>
            <div className="se-actions">
              <button className="btn btn-primary se-primary" data-act="reset-confirm" disabled={!!busy} onClick={() => void run('reset')}>{busy === 'reset' ? 'Создаю…' : 'Начать с новой базой'}</button>
              <button className="btn" data-act="cancel" disabled={!!busy} onClick={() => setConfirm(null)}>Отмена</button>
            </div>
          </div>
        )}
        {confirm === 'restore' && (
          <div className="se-confirm">
            <p className="se-msg">
              Библиотека вернётся к состоянию из копии{when && <> от <span className="se-mono">{when}</span></>} — её Riff сделал перед обновлением базы. Плейлисты и статистика, изменённые позже, в неё не попали. Текущий файл останется рядом под именем {badName}, сама копия тоже сохранится.
            </p>
            <div className="se-actions">
              <button className="btn btn-primary se-primary" data-act="restore-confirm" disabled={!!busy} onClick={() => void run('restore')}>{busy === 'restore' ? 'Восстанавливаю…' : 'Восстановить из копии'}</button>
              <button className="btn" data-act="cancel" disabled={!!busy} onClick={() => setConfirm(null)}>Отмена</button>
            </div>
          </div>
        )}
        {!confirm && (
          <div className="se-actions">
            <button className="btn btn-primary se-primary" data-act="retry" autoFocus disabled={!!busy} onClick={() => void run('retry')}>{busy === 'retry' ? 'Пробую…' : 'Повторить'}</button>
            <button className="btn" data-act="folder" disabled={!!busy} onClick={() => void api.openDataFolder().catch((e) => setNote(String(e)))}>Открыть папку данных</button>
            {err.backup && <button className="btn" data-act="restore" disabled={!!busy} onClick={() => ask('restore')}>Восстановить из резервной копии…</button>}
            {err.canReset && <button className="btn" data-act="reset" disabled={!!busy} onClick={() => ask('reset')}>Начать с новой базой…</button>}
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
