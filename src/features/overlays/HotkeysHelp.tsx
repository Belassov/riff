/** Hotkeys cheat sheet (F1) — generated from the command registry, so it never goes stale. */
import { Icon } from '@/components/Icon';
import { useT } from '@/i18n';
import { allCommands, commandGroupLabel, commandTitle, keysFor, prettyCombo, type Command } from '@/commands/registry';
import { useSettings } from '@/store/settings';
import { openSettings } from './settingsNav';
import { CloseButton, OverlayFrame } from './shared';

const ORDER: Command['group'][] = ['playback', 'sound', 'navigation', 'playlist', 'library', 'view', 'app'];
const MOUSE = ['dblTrack', 'dblPlaylist', 'ctrlPlus', 'rightClick', 'rightHeader', 'rightTime', 'dragTracks', 'dragReorder', 'clickHeader', 'wheelVolume', 'dblEq', 'wheelEq', 'middle', 'dblSplitter'] as const;
const MEDIA: Record<string, string> = { MediaPlayPause: 'Media Play', MediaTrackNext: 'Media Next', MediaTrackPrevious: 'Media Prev', MediaStop: 'Media Stop' };
const prettyKey = (k: string) => MEDIA[k] ?? prettyCombo(k);

export function HotkeysHelp() {
  const t = useT();
  useSettings((s) => s.hotkeys); // re-render on rebinding
  const visibleKeys = (c: Command) => {
    const all = keysFor(c);
    const nonMedia = all.filter((k) => !k.startsWith('Media'));
    return (nonMedia.length ? nonMedia : all).slice(0, 2);
  };
  const cmds = allCommands().filter((c) => visibleKeys(c).length);
  const sections: Array<{ key: string; title: string; list: Command[] }> = [];
  for (const g of ORDER) {
    const list = cmds.filter((c) => c.group === g);
    if (!list.length) continue;
    if (g === 'playlist') {
      const side = list.filter((c) => c.id.startsWith('sidebar.') || c.id === 'playlist.deleteKey');
      const table = list.filter((c) => !side.includes(c));
      if (table.length) sections.push({ key: 'playlist', title: commandGroupLabel(g), list: table });
      if (side.length) sections.push({ key: 'sidebar', title: t('sidebar.title'), list: side });
    } else {
      sections.push({ key: g, title: commandGroupLabel(g), list });
    }
  }
  return (
    <OverlayFrame align="center" width={860} className="hk" label={t('overlays.hotkeys.title')}>
      <div className="ov-head">
        <div className="ov-title display">{t('overlays.hotkeys.title')}</div>
        <div className="ov-head-actions">
          <button className="btn btn-sm" data-autofocus onClick={() => openSettings('hotkeys')}><Icon name="keyboard" size={14} />{t('overlays.hotkeys.edit')}</button>
          <CloseButton />
        </div>
      </div>
      <div className="hk-body">
        {sections.map(({ key, title, list }) => (
          <section key={key} className="hk-group">
            <div className="label">{title}</div>
            {list.map((c) => (
              <div key={c.id} className="hk-row">
                <span className="ellipsis">{commandTitle(c)}</span>
                <span className="hk-keys">{visibleKeys(c).map((k) => <span key={k} className="kbd">{prettyKey(k)}</span>)}</span>
              </div>
            ))}
          </section>
        ))}
        <section className="hk-group">
          <div className="label">{t('overlays.hotkeys.mouse')}</div>
          {MOUSE.map((id) => (
            <div key={id} className="hk-row"><span className="ellipsis">{t(`overlays.hotkeys.m.${id}.a`)}</span><span className="hk-mouse">{t(`overlays.hotkeys.m.${id}.b`)}</span></div>
          ))}
        </section>
      </div>
      <div className="ov-foot mono">
        <span>{t('overlays.hotkeys.anyLayout')}</span>
        <span>{t('overlays.hotkeys.search')}</span>
      </div>
    </OverlayFrame>
  );
}
