/**
 * Settings → Библиотека → «История и инструменты»: the listening-history switch, a link to the «Статистика» page
 * and the two library tools (duplicates, missing files). «Очистить историю…» sits in the tab's «Дополнительно».
 * Rendered by the settings LibraryTab.
 */
import { useMemo } from 'react';
import { ToggleRow } from '@/features/overlays/shared';
import { Action, Row, Sec } from '@/features/settings/rows';
import { openStats } from '@/features/stats/actions';
import { useLibrary } from '@/store/library';
import { useSettings } from '@/store/settings';
import { openDuplicates, openMissingFiles } from './actions';
import './duplicates.css';

export function LibraryToolsSection() {
  const history = useSettings((s) => s.historyEnabled);
  const version = useLibrary((s) => s.version);
  const missing = useMemo(() => { let n = 0; for (const t of useLibrary.getState().tracks.values()) if (t.missing && t.id >= 0) n++; return n; }, [version]);
  return (
    <Sec title="История и инструменты">
      <Row id="history.enabled" label="Вести историю прослушиваний" kw="статистика scrobble история">
        <ToggleRow label="Вести историю прослушиваний" on={history} onChange={(on) => useSettings.getState().set({ historyEnabled: on })}
          hint="Для страницы «Статистика»: трек засчитывается, когда прозвучал наполовину или дольше 4 минут" />
      </Row>
      <Row id="stats.open" label="Статистика прослушиваний" kw="топ исполнители альбомы часы история">
        <Action label="Статистика прослушиваний" hint="Сколько, что и когда вы слушали" button="Открыть" onClick={openStats} />
      </Row>
      <Row id="library.duplicates" label="Дубликаты" kw="одинаковые копии повторы найти дубли">
        <Action label="Дубликаты" hint="Одинаковые записи в разных файлах; с диска ничего не удаляется" button="Найти…" onClick={openDuplicates} />
      </Row>
      <Row id="library.missing" label="Потерянные файлы" kw="не найдено missing отсутствуют удалённые">
        <Action label="Потерянные файлы" button={missing ? `Показать · ${missing.toLocaleString('ru-RU')}` : 'Показать'} disabled={!missing} onClick={openMissingFiles}
          hint={missing ? 'Треки, файлы которых не найдены на диске' : 'Все файлы на месте'} />
      </Row>
    </Sec>
  );
}
