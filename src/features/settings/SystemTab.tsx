/**
 * Settings → «Система»: Windows integration. One switch per feature, everything that could surprise is
 * off by default (backend: src-tauri/src/system.rs, settings in data/system.json, store: store/system.ts).
 * Sections: Окно и трей · Панель задач · Глобальные клавиши · Уведомления · Запуск · «Дополнительно»
 * (experimental: Discord Rich Presence, the Spotify section).
 */
import { useEffect, useState } from 'react';
import type { DiscordStatus, GlobalAction, SystemSettings } from '@/api/types';
import { Icon } from '@/components/Icon';
import { FailureNotice } from '@/components/FailureNotice';
import { comboFromEvent, prettyCombo } from '@/commands/registry';
import { ToggleRow } from '@/features/overlays/shared';
import { openSettings } from '@/features/overlays/settingsNav';
import { LanguageSelect } from '@/components/LanguageSelect';
import { t as tt, useT } from '@/i18n';
import { tn } from '@/i18n/nodes';
import { useSettings } from '@/store/settings';
import { GLOBAL_ACTIONS, useSystem } from '@/store/system';
import { Adv, Line, Row, Sec } from './rows';
import './system.css';

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock']);

function Problem({ text }: { text: string | null | undefined }) {
  if (!text) return null;
  return <div className="sys-err" role="alert"><Icon name="warning" size={13} /><span>{text}</span></div>;
}

/** The interface language: first section, independent of the system settings (shown while they load). */
function LanguageSec() {
  const t = useT();
  return (
    <Sec title={t('common.lang.label')} kw={t('common.lang.kw')}>
      <Row id="ui.language" label={t('common.lang.label')} kw={t('common.lang.kw')}>
        <Line label={t('common.lang.label')} hint={t('common.lang.hint')}>
          <div className="sys-lang"><LanguageSelect /></div>
        </Line>
      </Row>
    </Sec>
  );
}

export function SystemTab() {
  const t = useT();
  const s = useSystem((x) => x.s);
  const status = useSystem((x) => x.status);
  const loadFailed = useSystem((x) => x.loadFailed);
  useEffect(() => { void useSystem.getState().load(); }, []);
  if (!s) return <><LanguageSec /><div className="muted set-loading">{loadFailed
    ? <FailureNotice text={t('common.failure.load', { topic: t('settings.failureTopics.system') })} retry={() => void useSystem.getState().load()} />
    : t('common.state.loading')}</div></>;
  const set = (patch: Partial<SystemSettings>) => useSystem.getState().update(patch);
  return (
    <>
      <LanguageSec />
      {status && !status.active && (
        <div className="set-warn"><Icon name="warning" size={14} /><span>{t('settings.system.testInstance')}</span></div>
      )}

      <Sec title={t('settings.system.window.sec')} kw={`${t('settings.system.window.secKw')} ${t('settings.system.taskbar.secKw')}`}>
        <Row id="sys.closeToTray" label={t('settings.system.closeToTray.label')} kw={t('settings.system.closeToTray.kw')}>
          <ToggleRow label={t('settings.system.closeToTray.label')} hint={t('settings.system.closeToTray.hint')} on={s.closeToTray} onChange={(closeToTray) => set({ closeToTray })} />
        </Row>
        <Row id="sys.minimizeToTray" label={t('settings.system.minimizeToTray.label')} kw={t('settings.system.minimizeToTray.kw')}>
          <ToggleRow label={t('settings.system.minimizeToTray.label')} hint={t('settings.system.minimizeToTray.hint')} on={s.minimizeToTray} onChange={(minimizeToTray) => set({ minimizeToTray })} />
        </Row>
        <Row id="sys.taskbarProgress" label={t('settings.system.taskbarProgress.label')} kw={t('settings.system.taskbarProgress.kw')}>
          <ToggleRow label={t('settings.system.taskbarProgress.label')} hint={t('settings.system.taskbarProgress.hint')} on={s.taskbarProgress} onChange={(taskbarProgress) => set({ taskbarProgress })} />
        </Row>
      </Sec>

      <GlobalKeys s={s} errors={status?.hotkeyErrors ?? {}} set={set} />

      <Sec title={t('settings.system.notifications.sec')} kw={`${t('settings.system.notifications.secKw')} ${t('settings.system.startup.secKw')}`}>
        <Row id="sys.trackNotifications" label={t('settings.system.trackNotifications.label')} kw={t('settings.system.trackNotifications.kw')}>
          <ToggleRow label={t('settings.system.trackNotifications.label')} hint={t('settings.system.trackNotifications.hint')} on={s.trackNotifications} onChange={(trackNotifications) => set({ trackNotifications })} />
          {s.trackNotifications && <Problem text={status?.notificationError && t('settings.system.trackNotifications.failed', { err: status.notificationError })} />}
        </Row>
        <Row id="sys.autostart" label={t('settings.system.autostart.label')} kw={t('settings.system.autostart.kw')}>
          <ToggleRow label={t('settings.system.autostart.label')} hint={t('settings.system.autostart.hint')} on={s.autostart} onChange={(autostart) => set({ autostart })} />
          <Problem text={status?.autostartError && t('settings.system.autostart.failed', { err: status.autostartError })} />
        </Row>
      </Sec>

      <Experimental s={s} discord={status?.discord ?? 'off'} user={status?.discordUser ?? null} error={status?.discordError ?? null} set={set} />
    </>
  );
}

// ---------------------------------------------------------------- global hotkeys

function GlobalKeys({ s, errors, set }: { s: SystemSettings; errors: Partial<Record<GlobalAction, string>>; set: (p: Partial<SystemSettings>) => void }) {
  const t = useT();
  const [cap, setCap] = useState<GlobalAction | null>(null);
  const assign = (id: GlobalAction, combo: string) => set({ globalKeys: { ...s.globalKeys, [id]: combo } });

  // Same capture UX as the «Горячие клавиши» tab: click → press a combo; Esc cancels, Backspace clears.
  useEffect(() => {
    if (!cap) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      if (MODIFIER_KEYS.has(e.key)) return;
      const plain = !e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
      if (e.key === 'Escape' && plain) { setCap(null); return; }
      if ((e.key === 'Backspace' || e.key === 'Delete') && plain) { assign(cap, ''); setCap(null); return; }
      assign(cap, comboFromEvent(e)); setCap(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [cap, s.globalKeys]);

  return (
    <Sec title={t('settings.system.globalKeys.sec')} kw={t('settings.system.globalKeys.secKw')}>
      <Row id="sys.globalHotkeys" label={t('settings.system.globalKeys.label')} kw={t('settings.system.globalKeys.kw')}>
        <ToggleRow label={t('settings.system.globalKeys.label')} hint={t('settings.system.globalKeys.hint')} on={s.globalHotkeys} onChange={(globalHotkeys) => set({ globalHotkeys })} />
        {/* The combos appear only while the feature is on: an off switch is one row, not eight. */}
        {s.globalHotkeys && (
          <div className="sys-keys fade-in">
            {GLOBAL_ACTIONS.map((a) => {
              const combo = s.globalKeys[a.id] ?? '';
              const capturing = cap === a.id;
              const err = errors[a.id];
              const title = t(a.titleKey);
              return (
                <div key={a.id} className="sys-key-row">
                  <div className="set-hk">
                    <span className="ellipsis">{title}</span>
                    {combo !== a.def && (
                      <button className="icon-btn" style={{ width: 26, height: 26 }} title={t('settings.system.globalKeys.restoreDefault')} aria-label={t('settings.system.globalKeys.restoreAria', { title })} onClick={() => assign(a.id, a.def)}><Icon name="undo" size={13} /></button>
                    )}
                    <span className="set-key-wrap sys-key-wrap">
                      <button className={`set-key mono ${capturing ? 'cap' : ''} ${err ? 'conflict' : ''} ${combo ? '' : 'empty'}`}
                        aria-label={t('settings.system.globalKeys.rowAria', { title, combo: combo ? prettyCombo(combo) : t('settings.system.globalKeys.unassigned') })}
                        onClick={() => setCap(capturing ? null : a.id)} onBlur={() => capturing && setCap(null)}
                        onContextMenu={(e) => { if (combo) { e.preventDefault(); assign(a.id, ''); } }}
                        title={err ?? t('settings.system.globalKeys.rebind')}>
                        {capturing ? t('settings.system.globalKeys.press') : combo ? prettyCombo(combo) : '+'}
                      </button>
                      {combo && !capturing && (
                        <button type="button" className="set-key-x" title={t('common.action.remove')} aria-label={t('common.action.remove')}
                          onClick={(e) => { e.stopPropagation(); assign(a.id, ''); }}><Icon name="close" size={11} /></button>
                      )}
                    </span>
                  </div>
                  <Problem text={err} />
                </div>
              );
            })}
            <div className="set-hk-hint-row">
              <span className="set-hint">{t('settings.system.globalKeys.hint2')}</span>
              <button type="button" className="set-inline-link" onClick={() => openSettings('hotkeys')}>{t('settings.system.globalKeys.inAppLink')}</button>
            </div>
          </div>
        )}
        {!s.globalHotkeys && (
          <div className="set-hk-hint-row">
            <button type="button" className="set-inline-link" onClick={() => openSettings('hotkeys')}>{t('settings.system.globalKeys.inAppLink')}</button>
          </div>
        )}
      </Row>
    </Sec>
  );
}

// ---------------------------------------------------------------- «Дополнительно»: experimental switches

const discordState = (d: DiscordStatus): string => (d === 'noAppId' ? tt('settings.system.discord.noAppId') : d === 'waiting' ? tt('settings.system.discord.waiting') : '');

function Experimental({ s, discord, user, error, set }: { s: SystemSettings; discord: DiscordStatus; user: string | null; error: string | null; set: (p: Partial<SystemSettings>) => void }) {
  const t = useT();
  const [draft, setDraft] = useState<{ saved: string; value: string } | null>(null);
  const appId = draft?.saved === s.discordAppId ? draft.value : s.discordAppId;
  const spotify = useSettings((x) => x.spotifyEnabled);
  const setSpotify = (on: boolean) => { const u = useSettings.getState(); u.set({ spotifyEnabled: on, ...(!on && u.view === 'spotify' ? { view: 'playlist' as const } : {}) }); };
  const commit = () => { const v = appId.trim(); setDraft(null); if (v !== s.discordAppId) set({ discordAppId: v }); };
  const state = discord === 'connected' ? (user ? t('settings.system.discord.connectedAs', { user }) : t('settings.system.discord.connected')) : discord === 'error' ? (error ? t('settings.system.discord.errorWith', { err: error }) : t('settings.system.discord.rejected')) : discordState(discord);
  return (
    <section className="set-sec">
      <Adv id="system.adv" defaultOpen={s.discord}>
        <Row id="sys.discord" label={t('settings.system.discord.label')} kw={t('settings.system.discord.kw')}>
          <ToggleRow label={t('settings.system.discord.label')} hint={t('settings.system.discord.hint')} on={s.discord} onChange={(v) => set({ discord: v })} />
          {s.discord && (
            <div className="sys-discord fade-in">
              <label className="field sys-field">
                <span className="sys-field-label">{t('settings.system.discord.appId')}</span>
                <input className="mono" value={appId} inputMode="numeric" spellCheck={false} placeholder={t('settings.system.discord.appIdPlaceholder')} aria-label={t('settings.system.discord.appIdAria')}
                  onChange={(e) => setDraft({ saved: s.discordAppId, value: e.target.value.replace(/[^\d]/g, '').slice(0, 25) })} onBlur={commit} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
              </label>
              {state && (discord === 'error' || discord === 'noAppId'
                ? <Problem text={state} />
                : <div className={`sys-state mono ${discord === 'connected' ? 'ok' : ''}`}>{state}</div>)}
              <div className="set-hint">
                {tn(t('settings.system.discord.setup'), { url: <span className="mono sys-url">discord.com/developers/applications</span> })}
              </div>
            </div>
          )}
        </Row>
        <Row id="ui.spotifyEnabled" label={t('settings.system.spotify.label')} kw={t('settings.system.spotify.kw')}>
          <ToggleRow label={t('settings.system.spotify.label')} hint={t('settings.system.spotify.hint')} on={spotify} onChange={setSpotify} />
        </Row>
      </Adv>
    </section>
  );
}
