/** Hotkeys cheat sheet (F1) — generated from the command registry, so it never goes stale. */
import { Icon } from '@/components/Icon';
import { useT } from '@/i18n';
import { allCommands, commandGroupLabel, commandTitle, keysFor, prettyCombo, type Command } from '@/commands/registry';
import { useSettings } from '@/store/settings';
import { openSettings } from './settingsNav';
import { CloseButton, OverlayFrame } from './shared';

const ORDER: Command['group'][] = ['playback', 'sound', 'navigation', 'playlist', 'library', 'view', 'app'];
const MOUSE = ['dblTrack', 'dblPlaylist', 'ctrlPlus', 'rightClick', 'menuKey', 'rightHeader', 'rightTime', 'dragTracks', 'dragReorder', 'clickHeader', 'wheelVolume', 'dblEq', 'wheelEq', 'middle', 'dblSplitter'] as const;


export function HotkeysHelp() {
  const t = useT();
  useSettings((s) => s.hotkeys); // re-render on rebinding
  const visibleKeys = (c: Command) => keysFor(c).filter((k) => !k.startsWith('Media')).slice(0, 2);
  const cmds = allCommands().filter((c) => visibleKeys(c).length);
  const groups = ORDER.map((g) => ({ g, list: cmds.filter((c) => c.group === g) })).filter((x) => x.list.length);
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
        {groups.map(({ g, list }) => (
          <section key={g} className="hk-group">
            <div className="label">{commandGroupLabel(g)}</div>
            {list.map((c) => (
              <div key={c.id} className="hk-row">
                <span className="ellipsis">{commandTitle(c)}</span>
                <span className="hk-keys">{visibleKeys(c).map((k) => <span key={k} className="kbd">{prettyCombo(k)}</span>)}</span>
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
