/**
 * Settings → «Система»: Windows integration. One switch per feature, everything that could surprise is
 * off by default (backend: src-tauri/src/system.rs, settings in data/system.json, store: store/system.ts).
 * Sections: Окно и трей · Панель задач · Глобальные клавиши · Уведомления · Запуск · «Дополнительно»
 * (experimental: Discord Rich Presence, the Spotify section).
 */
import { useEffect, useState } from 'react';
import type { DiscordStatus, GlobalAction, SystemSettings } from '@/api/types';
import { Icon } from '@/components/Icon';
import { comboFromEvent, prettyCombo } from '@/commands/registry';
import { ToggleRow } from '@/features/overlays/shared';
import { useSettings } from '@/store/settings';
import { GLOBAL_ACTIONS, useSystem } from '@/store/system';
import { Adv, Row, Sec } from './rows';
import './system.css';

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock']);

function Problem({ text }: { text: string | null | undefined }) {
  if (!text) return null;
  return <div className="sys-err" role="alert"><Icon name="warning" size={13} /><span>{text}</span></div>;
}

export function SystemTab() {
  const s = useSystem((x) => x.s);
  const status = useSystem((x) => x.status);
  useEffect(() => { void useSystem.getState().load(); }, []);
  if (!s) return <div className="muted set-loading">Загрузка…</div>;
  const set = (patch: Partial<SystemSettings>) => useSystem.getState().update(patch);
  return (
    <>
      {status && !status.active && (
        <div className="set-warn"><Icon name="warning" size={14} /><span>Тестовый экземпляр: трей, глобальные клавиши, автозапуск, уведомления и Discord здесь не применяются.</span></div>
      )}

      <Sec title="Окно и трей" kw="tray значок область уведомлений">
        <Row id="sys.closeToTray" label="Закрывать в трей" kw="крестик свернуть фон">
          <ToggleRow label="Закрывать в трей" hint="Крестик прячет окно, музыка играет дальше. Выход — Ctrl Q или меню значка" on={s.closeToTray} onChange={(closeToTray) => set({ closeToTray })} />
        </Row>
        <Row id="sys.minimizeToTray" label="Сворачивать в трей" kw="свернуть панель задач">
          <ToggleRow label="Сворачивать в трей" hint="Свёрнутое окно уходит с панели задач" on={s.minimizeToTray} onChange={(minimizeToTray) => set({ minimizeToTray })} />
        </Row>
      </Sec>

      <Sec title="Панель задач" kw="taskbar">
        <Row id="sys.taskbarProgress" label="Прогресс трека на панели задач" kw="полоса кнопка">
          <ToggleRow label="Прогресс трека на панели задач" hint="Полоса на кнопке Riff; на паузе — жёлтая" on={s.taskbarProgress} onChange={(taskbarProgress) => set({ taskbarProgress })} />
        </Row>
      </Sec>

      <GlobalKeys s={s} errors={status?.hotkeyErrors ?? {}} set={set} />

      <Sec title="Уведомления" kw="notification toast тост">
        <Row id="sys.trackNotifications" label="Уведомление о смене трека" kw="обложка название">
          <ToggleRow label="Уведомление о смене трека" hint="Только когда Riff не на переднем плане. Без звука" on={s.trackNotifications} onChange={(trackNotifications) => set({ trackNotifications })} />
          {s.trackNotifications && <Problem text={status?.notificationError && `Уведомления сейчас не появятся: ${status.notificationError}`} />}
        </Row>
      </Sec>

      <Sec title="Запуск" kw="автозапуск автозагрузка startup">
        <Row id="sys.autostart" label="Запускать вместе с Windows" kw="autostart при входе">
          <ToggleRow label="Запускать вместе с Windows" hint="Riff стартует свёрнутым в трей" on={s.autostart} onChange={(autostart) => set({ autostart })} />
          <Problem text={status?.autostartError && `Автозапуск не настроен: ${status.autostartError}`} />
        </Row>
      </Sec>

      <Experimental s={s} discord={status?.discord ?? 'off'} user={status?.discordUser ?? null} error={status?.discordError ?? null} set={set} />
    </>
  );
}

// ---------------------------------------------------------------- global hotkeys

function GlobalKeys({ s, errors, set }: { s: SystemSettings; errors: Partial<Record<GlobalAction, string>>; set: (p: Partial<SystemSettings>) => void }) {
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
    <Sec title="Глобальные клавиши" kw="hotkeys сочетания фон">
      <Row id="sys.globalHotkeys" label="Глобальные клавиши" kw="работают когда свёрнут другая программа пауза следующий громче">
        <ToggleRow label="Глобальные клавиши" hint="Работают в любой программе. Мультимедийные клавиши действуют и без этого" on={s.globalHotkeys} onChange={(globalHotkeys) => set({ globalHotkeys })} />
        {/* The combos appear only while the feature is on: an off switch is one row, not eight. */}
        {s.globalHotkeys && (
          <div className="sys-keys fade-in">
            {GLOBAL_ACTIONS.map((a) => {
              const combo = s.globalKeys[a.id] ?? '';
              const capturing = cap === a.id;
              const err = errors[a.id];
              return (
                <div key={a.id} className="sys-key-row">
                  <div className="set-hk">
                    <span className="ellipsis">{a.title}</span>
                    {combo !== a.def && (
                      <button className="icon-btn" style={{ width: 26, height: 26 }} title="Вернуть по умолчанию" aria-label={`${a.title}: вернуть по умолчанию`} onClick={() => assign(a.id, a.def)}><Icon name="undo" size={13} /></button>
                    )}
                    <button className={`set-key mono ${capturing ? 'cap' : ''} ${err ? 'conflict' : ''} ${combo ? '' : 'empty'}`}
                      aria-label={`${a.title}: ${combo ? prettyCombo(combo) : 'не назначено'}. Переназначить`}
                      onClick={() => setCap(capturing ? null : a.id)} onBlur={() => capturing && setCap(null)} title={err ?? 'Переназначить'}>
                      {capturing ? 'Нажмите…' : combo ? prettyCombo(combo) : '+'}
                    </button>
                  </div>
                  <Problem text={err} />
                </div>
              );
            })}
            <div className="set-hint">Нажмите на сочетание, чтобы переназначить: Esc — отмена, Backspace — убрать. Нужен Ctrl или Alt.</div>
          </div>
        )}
      </Row>
    </Sec>
  );
}

// ---------------------------------------------------------------- «Дополнительно»: experimental switches

const DISCORD_STATE: Record<DiscordStatus, string> = {
  off: '',
  noAppId: 'Вставьте Application ID — без него Discord не примет статус.',
  waiting: 'Discord не запущен. Riff подключится сам, пока играет музыка.',
  connected: 'Подключено',
  error: 'Discord отклонил подключение',
};

function Experimental({ s, discord, user, error, set }: { s: SystemSettings; discord: DiscordStatus; user: string | null; error: string | null; set: (p: Partial<SystemSettings>) => void }) {
  const [appId, setAppId] = useState(s.discordAppId);
  const spotify = useSettings((x) => x.spotifyEnabled);
  const setSpotify = (on: boolean) => { const u = useSettings.getState(); u.set({ spotifyEnabled: on, ...(!on && u.view === 'spotify' ? { view: 'playlist' as const } : {}) }); };
  const commit = () => { const v = appId.trim(); if (v !== s.discordAppId) set({ discordAppId: v }); };
  const state = discord === 'connected' ? `Подключено${user ? ` как ${user}` : ''}.` : discord === 'error' ? `${DISCORD_STATE.error}${error ? `: ${error}` : ''}.` : DISCORD_STATE[discord];
  return (
    <section className="set-sec">
      <Adv id="system.adv" defaultOpen={s.discord}>
        <Row id="sys.discord" label="Discord Rich Presence" kw="дискорд статус слушает application id экспериментальное">
          <ToggleRow label="Discord Rich Presence" hint="Статус «Слушает: исполнитель — трек» в профиле Discord" on={s.discord} onChange={(v) => set({ discord: v })} />
          {s.discord && (
            <div className="sys-discord fade-in">
              <label className="field sys-field">
                <span className="sys-field-label">Application ID</span>
                <input className="mono" value={appId} inputMode="numeric" spellCheck={false} placeholder="например 1234567890123456789" aria-label="Discord Application ID"
                  onChange={(e) => setAppId(e.target.value.replace(/[^\d]/g, '').slice(0, 25))} onBlur={commit} onKeyDown={(e) => { if (e.key === 'Enter') { commit(); e.currentTarget.blur(); } }} />
              </label>
              {state && (discord === 'error' || discord === 'noAppId'
                ? <Problem text={state} />
                : <div className={`sys-state mono ${discord === 'connected' ? 'ok' : ''}`}>{state}</div>)}
              <div className="set-hint">
                Нужен свой Application ID (бесплатно): <span className="mono sys-url">discord.com/developers/applications</span> → New Application → скопируйте ID со страницы General Information.
              </div>
            </div>
          )}
        </Row>
        <Row id="ui.spotifyEnabled" label="Раздел Spotify" kw="спотифай вкладка стриминг экспериментальное">
          <ToggleRow label="Раздел Spotify" hint="Вкладка Spotify в шапке: плейлисты, альбомы и поиск (экспериментально)" on={spotify} onChange={setSpotify} />
        </Row>
      </Adv>
    </section>
  );
}
