/**
 * Settings → Библиотека → «История и инструменты»: the listening-history switch, a link to the «Статистика» page
 * and the two library tools (duplicates, missing files). «Очистить историю…» sits in the tab's «Дополнительно».
 * Rendered by the settings LibraryTab.
 */
import { useMemo } from 'react';
import { useT } from '@/i18n';
import { ToggleRow } from '@/features/overlays/shared';
import { Action, Line, Row, Sec } from '@/features/settings/rows';
import { openStats, setHistoryEnabled } from '@/features/stats/actions';
import { HistorySyncNotice } from '@/features/stats/HistorySyncNotice';
import { useLibrary } from '@/store/library';
import { useSettings } from '@/store/settings';
import { openDuplicates, openMissingFiles } from './actions';
import './duplicates.css';

export function LibraryToolsSection() {
  const t = useT();
  const history = useSettings((s) => s.historyEnabled);
  const version = useLibrary((s) => s.version);
  const missing = useMemo(() => { let n = 0; for (const t of useLibrary.getState().tracks.values()) if (t.missing && t.id >= 0) n++; return n; }, [version]);
  return (
    <Sec title={t('dupes.tools.title')}>
      <Row id="history.enabled" label={t('dupes.tools.history')} kw={t('dupes.tools.historyKw')}>
        <ToggleRow label={t('dupes.tools.history')} on={history} onChange={setHistoryEnabled}
          hint={t('dupes.tools.historyHint')} />
        <HistorySyncNotice />
      </Row>
      <Row id="stats.open" label={t('dupes.tools.stats')} kw={t('dupes.tools.statsKw')}>
        <Action label={t('dupes.tools.stats')} hint={t('dupes.tools.statsHint')} button={t('common.action.open')} onClick={openStats} />
      </Row>
      <Row id="library.duplicates" label={t('dupes.title')} kw={t('dupes.tools.dupesKw')}>
        <Action label={t('dupes.title')} hint={t('dupes.tools.dupesHint')} button={t('dupes.tools.find')} onClick={openDuplicates} />
      </Row>
      <Row id="library.missing" label={t('dupes.missing.title')} kw={t('dupes.tools.missingKw')}>
        {missing
          ? <Action label={t('dupes.missing.title')} hint={t('dupes.tools.missingHint')} button={t('dupes.tools.showN', { n: missing })} onClick={openMissingFiles} />
          : <Line label={t('dupes.missing.title')}><span className="set-hint">{t('dupes.missing.allGood')}</span></Line>}
      </Row>
    </Sec>
  );
}
