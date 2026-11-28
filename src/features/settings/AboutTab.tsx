/** Settings → «О программе»: version, «Что нового», the hotkeys cheat sheet, where the data lives. */
import { api } from '@/api';
import { runCommand } from '@/commands/registry';
import { Icon } from '@/components/Icon';
import { openOverlay, toast } from '@/store/ui';
import pkg from '../../../package.json';

export function AboutTab() {
  return (
    <section className="set-sec">
      <div className="set-about-mark display">Riff<span style={{ color: 'var(--acc-fg)' }}> //</span></div>
      <div className="mono muted">версия {pkg.version} · {api.kind === 'tauri' ? 'Windows' : 'браузер (демо-данные)'}</div>
      <div className="set-hint" style={{ marginTop: 6 }}>
        Быстрый локальный плеер для lossless-библиотеки: WASAPI shared / exclusive, gapless, ReplayGain, эквалайзер и коррекция наушников.
      </div>
      <div className="set-btns" style={{ marginTop: 4 }}>
        <button className="btn btn-sm" onClick={() => runCommand('app.whatsNew')}><Icon name="sparkle" size={14} />Что нового</button>
        <button className="btn btn-sm" onClick={() => openOverlay('hotkeys')}><Icon name="keyboard" size={14} />Шпаргалка клавиш (F1)</button>
      </div>
      <div className="label" style={{ marginTop: 14 }}>Данные</div>
      <div className="set-hint">
        Библиотека, плейлисты, настройки, кэш обложек и журнал <span className="mono set-path">riff.log</span> лежат в папке <span className="mono set-path">data\</span> рядом с Riff.exe —
        программу можно переносить целиком. В реестр Riff пишет, только если включить автозапуск или уведомления на вкладке «Система».
      </div>
      <div className="set-btns">
        <button className="btn btn-sm" title="Папка data: настройки, библиотека, журнал riff.log" onClick={() => void api.openDataFolder().catch((e) => toast(`Не удалось открыть папку: ${String(e)}`))}><Icon name="folder" size={14} />Открыть папку данных</button>
      </div>
    </section>
  );
}
