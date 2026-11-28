/** Hotkeys cheat sheet (F1) — generated from the command registry, so it never goes stale. */
import { Icon } from '@/components/Icon';
import { allCommands, keysFor, prettyCombo, type Command } from '@/commands/registry';
import { useSettings } from '@/store/settings';
import { openSettings } from './settingsNav';
import { CloseButton, OverlayFrame } from './shared';

const ORDER: Command['group'][] = ['Воспроизведение', 'Звук', 'Навигация', 'Плейлист', 'Библиотека', 'Вид', 'Приложение'];
const MOUSE: Array<[string, string]> = [
  ['Двойной клик по треку', 'играть'],
  ['Двойной клик по плейлисту', 'слушать плейлист (переименовать — F2 или меню)'],
  ['Ctrl + клик по «+»', 'сыграть следующим'],
  ['Правый клик', 'меню трека / плейлиста / альбома / строки очереди'],
  ['Menu или Shift F10', 'то же меню с клавиатуры (для строки под курсором)'],
  ['Правый клик по шапке таблицы', 'какие колонки показывать'],
  ['Правый клик по времени', 'оставшееся время, стоп после текущего, таймер сна'],
  ['Перетаскивание треков', 'в плейлист слева или в очередь (в нужное место)'],
  ['Перетаскивание в очереди', 'изменить порядок (Alt ↑ / Alt ↓ с клавиатуры)'],
  ['Колесо над громкостью', '±5 % (в мини-плеере — над всем окном)'],
  ['Двойной клик по полосе EQ', 'сброс в 0 дБ'],
  ['Колесо над полосой EQ', '±0,5 дБ'],
  ['Средняя кнопка в списке', 'автопрокрутка'],
  ['Двойной клик по разделителю панелей', 'ширина по умолчанию'],
];

export function HotkeysHelp() {
  useSettings((s) => s.hotkeys); // re-render on rebinding
  const visibleKeys = (c: Command) => keysFor(c).filter((k) => !k.startsWith('Media')).slice(0, 2);
  const cmds = allCommands().filter((c) => visibleKeys(c).length);
  const groups = ORDER.map((g) => ({ g, list: cmds.filter((c) => c.group === g) })).filter((x) => x.list.length);
  return (
    <OverlayFrame align="center" width={860} className="hk" label="Горячие клавиши">
      <div className="ov-head">
        <div className="ov-title display">Горячие клавиши</div>
        <div className="ov-head-actions">
          <button className="btn btn-sm" data-autofocus onClick={() => openSettings('hotkeys')}><Icon name="keyboard" size={14} />Изменить…</button>
          <CloseButton />
        </div>
      </div>
      <div className="hk-body">
        {groups.map(({ g, list }) => (
          <section key={g} className="hk-group">
            <div className="label">{g}</div>
            {list.map((c) => (
              <div key={c.id} className="hk-row">
                <span className="ellipsis">{c.title}</span>
                <span className="hk-keys">{visibleKeys(c).map((k) => <span key={k} className="kbd">{prettyCombo(k)}</span>)}</span>
              </div>
            ))}
          </section>
        ))}
        <section className="hk-group">
          <div className="label">Мышь</div>
          {MOUSE.map(([a, b]) => (
            <div key={a} className="hk-row"><span className="ellipsis">{a}</span><span className="hk-mouse">{b}</span></div>
          ))}
        </section>
      </div>
      <div className="ov-foot mono">
        <span>Сочетания работают в любой раскладке клавиатуры</span>
        <span>Ctrl K — поиск по всему</span>
      </div>
    </OverlayFrame>
  );
}
