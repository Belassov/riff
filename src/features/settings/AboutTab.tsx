/** Settings → «О программе»: version, «Что нового», direct link to shortcuts, where the data lives. */
import { api } from '@/api';
import { runCommand } from '@/commands/registry';
import { Icon } from '@/components/Icon';
import { useT } from '@/i18n';
import { tn } from '@/i18n/nodes';
import { openSettings } from '@/features/overlays/settingsNav';
import { toast } from '@/store/ui';
import pkg from '../../../package.json';
import { Row, Sec } from './rows';

export function AboutTab() {
  const t = useT();
  return (
    <>
      <section className="set-sec">
        <div className="set-about-mark display">Riff<span style={{ color: 'var(--acc-fg)' }}> //</span></div>
        <div className="mono muted">{t('settings.about.version', { v: pkg.version, platform: api.kind === 'tauri' ? t('settings.about.platformWindows') : t('settings.about.platformBrowser') })}</div>
        <div className="set-hint" style={{ marginTop: 6 }}>
          {t('settings.about.blurb')}
        </div>
        <Row id="about.whatsNew" label={t('settings.about.whatsNew')} kw={t('settings.elsewhere.whatsNew.kw')}>
          <div className="set-btns" style={{ marginTop: 4 }}>
            <button className="btn btn-sm" onClick={() => runCommand('app.whatsNew')}><Icon name="sparkle" size={14} />{t('settings.about.whatsNew')}</button>
            <button className="btn btn-sm" onClick={() => openSettings('hotkeys')}><Icon name="keyboard" size={14} />{t('settings.tabs.hotkeys')}</button>
          </div>
        </Row>
      </section>
      <Sec title={t('settings.about.data')} kw={t('settings.about.dataKw')}>
        <Row id="about.data" label={t('settings.about.openData')} kw={t('settings.about.dataKw')}>
          <div className="set-hint">
            {tn(t('settings.about.dataText'), { log: <span className="mono set-path">riff.log</span>, dir: <span className="mono set-path">data\</span> })}
          </div>
          <div className="set-btns">
            <button className="btn btn-sm" title={t('settings.about.openDataTitle')} onClick={() => void api.openDataFolder().catch((e) => toast(t('settings.about.openDataFailed', { err: String(e) })))}><Icon name="folder" size={14} />{t('settings.about.openData')}</button>
          </div>
        </Row>
      </Sec>
    </>
  );
}
