/**
 * Settings → «Горячие клавиши»: rebind any command (two slots each). By default only commands that have a key
 * are listed; «Все команды» (or typing in the filter) shows the rest.
 */
import { useEffect, useState } from 'react';
import { Icon } from '@/components/Icon';
import { lower, t as tt, useT } from '@/i18n';
import { allCommands, comboFromEvent, commandGroupLabel, commandSearchText, commandTitle, getCommand, keysFor, normalizeCombo, prettyCombo, type Command } from '@/commands/registry';
import { Segment } from '@/features/overlays/shared';
import { openSettings } from '@/features/overlays/settingsNav';
import { useSettings } from '@/store/settings';
import { GLOBAL_ACTIONS, useSystem } from '@/store/system';
import { askConfirm, toast } from '@/store/ui';

const GROUP_ORDER: Command['group'][] = ['playback', 'sound', 'navigation', 'playlist', 'library', 'view', 'app'];
const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock']);
const MEDIA: Record<string, string> = { MediaPlayPause: 'Media Play', MediaTrackNext: 'Media Next', MediaTrackPrevious: 'Media Prev', MediaStop: 'Media Stop' };
/** prettyCombo + short names for media keys. */
const prettyKey = (k: string) => MEDIA[k] ?? prettyCombo(k);
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export function HotkeysTab() {
  const t = useT();
  const hotkeys = useSettings((s) => s.hotkeys);
  const sys = useSystem((s) => s.s);
  const [cap, setCap] = useState<{ id: string; slot: number } | null>(null);
  const [filter, setFilter] = useState('');
  const [show, setShow] = useState<'bound' | 'all'>('bound');

  const all = allCommands();
  const owners = new Map<string, string[]>();
  for (const c of all) for (const k of keysFor(c)) owners.set(k, [...(owners.get(k) ?? []), c.id]);
  // Commands shown in the rebinding list: hide flat enum options, one-time system flags and raw arrows unless customized.
  const cmds = all.filter((c) => !c.noHotkeys || !!hotkeys[c.id]);
  // Active OS-level global hotkeys also claim their combo (prefixed `global:` in `owners`).
  if (sys?.globalHotkeys) {
    for (const a of GLOBAL_ACTIONS) {
      const raw = sys.globalKeys[a.id];
      if (!raw) continue;
      const k = normalizeCombo(raw);
      owners.set(k, [...(owners.get(k) ?? []), `global:${a.id}`]);
    }
  }
  const ownerTitle = (id: string) => {
    if (id.startsWith('global:')) {
      const a = GLOBAL_ACTIONS.find((x) => `global:${x.id}` === id);
      return a ? `${t('settings.system.globalKeys.sec')}: ${t(a.titleKey)}` : id;
    }
    const c = getCommand(id);
    return c ? commandTitle(c) : id;
  };
  // Commands with an `enabled` guard are context-scoped (e.g. Delete in the list vs. in the sidebar) and may share
  // keys by design; only report clashes between unguarded commands, global OS hotkeys, or ones the user rebound.
  const clash = (ids: string[], nextHotkeys: Record<string, string[]> = hotkeys) => ids.length > 1
    && (ids.some((id) => id.startsWith('global:') || !!nextHotkeys[id]) || ids.filter((id) => !getCommand(id)?.enabled).length > 1);

  const assign = (id: string, slot: number, combo: string | null) => {
    const c = getCommand(id); if (!c) return;
    const keys = [...keysFor(c)];
    if (combo === null) keys.splice(slot, 1); else keys[slot] = combo;
    const clean = keys.filter((k, i) => k && keys.indexOf(k) === i);
    const next = { ...useSettings.getState().hotkeys };
    if (same(clean, c.keys ?? [])) delete next[id]; else next[id] = clean;
    useSettings.getState().set({ hotkeys: next });
    if (combo) {
      const others = (owners.get(combo) ?? []).filter((o) => o !== id);
      if (others.length && clash([...others, id], next)) {
        toast(tt('settings.hotkeys.conflictToast', { key: prettyKey(combo), cmd: ownerTitle(others[0]) }));
      }
    }
  };

  useEffect(() => {
    if (!cap) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      if (MODIFIER_KEYS.has(e.key)) return;
      const plain = !e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
      if (e.key === 'Escape' && plain) { setCap(null); return; }
      assign(cap.id, cap.slot, comboFromEvent(e)); setCap(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [cap]);

  const conflicts = [...owners].filter(([, ids]) => clash(ids));
  const fq = lower(filter.trim());
  // «Назначенные»: commands with a key (or one the user cleared — so it can be given back). A typed filter searches all (title + keywords + English + key).
  const matchesFilter = (c: Command) => {
    const st = commandSearchText(c);
    return lower(`${st.title} ${st.keywords} ${st.english}`).includes(fq) || keysFor(c).some((k) => lower(prettyKey(k)).includes(fq));
  };
  const listed = (c: Command) => (fq
    ? matchesFilter(c)
    : show === 'all' || keysFor(c).length > 0 || !!hotkeys[c.id] || (cap?.id === c.id));
  const groups = GROUP_ORDER.map((g) => ({ g, list: cmds.filter((c) => c.group === g && listed(c)) })).filter((x) => x.list.length);
  const hidden = cmds.length - cmds.filter((c) => keysFor(c).length > 0 || !!hotkeys[c.id]).length;

  return (
    <>
      <div className="set-hk-top">
        <div className="field" style={{ flex: 1, height: 32 }}>
          <Icon name="search" size={14} />
          <input value={filter} onChange={(e) => setFilter(e.target.value)} data-hk-search placeholder={t('settings.hotkeys.findPlaceholder')} aria-label={t('settings.hotkeys.findAria')}
            onKeyDown={(e) => { if (e.key === 'Escape' && filter) { e.preventDefault(); e.stopPropagation(); setFilter(''); } }} />
          {filter && <button type="button" className="pl-filter-x" title={t('settings.modal.clear')} aria-label={t('settings.modal.clearAria')} onClick={() => setFilter('')}><Icon name="close" size={13} /></button>}
        </div>
        <div className="set-hk-show"><Segment label={t('settings.hotkeys.showLabel')} value={show} options={[['bound', t('settings.hotkeys.bound')], ['all', t('settings.hotkeys.all', { n: cmds.length })]]} onChange={setShow} disabled={!!fq} /></div>
        <button className="btn btn-sm" disabled={!Object.keys(hotkeys).length} onClick={async () => {
          // Rebinding dozens of keys by hand takes a while — ask first, and leave a way back.
          const before = useSettings.getState().hotkeys;
          if (!(await askConfirm(t('settings.hotkeys.resetTitle'), t('settings.hotkeys.resetBody'), t('settings.hotkeys.resetConfirm')))) return;
          useSettings.getState().set({ hotkeys: {} });
          toast(t('settings.hotkeys.resetDone'), { label: t('settings.hotkeys.resetUndo'), run: () => useSettings.getState().set({ hotkeys: before }) });
        }}><Icon name="undo" size={14} />{t('settings.hotkeys.reset')}</button>
      </div>
      <div className="set-hk-hint-row">
        <span className="set-hint">{t('settings.hotkeys.hint')}{!fq && show === 'bound' && hidden > 0 ? ` ${t('settings.hotkeys.hintMore', { n: hidden })}` : ''}</span>
        <button type="button" className="set-inline-link" onClick={() => openSettings('system')}>{t('settings.hotkeys.globalLink')}</button>
      </div>
      {conflicts.length > 0 && (
        <div className="set-warn"><Icon name="warning" size={14} />
          <span>{t('settings.hotkeys.conflicts', { list: conflicts.map(([k, ids]) => t('settings.hotkeys.conflictItem', { key: prettyKey(k), cmds: ids.map((id) => t('settings.hotkeys.quoted', { t: ownerTitle(id) })).join(t('settings.hotkeys.and')) })).join('; ') })}</span>
        </div>
      )}
      {groups.length === 0 && <div className="set-hint">{t('settings.hotkeys.none')}</div>}
      {groups.map(({ g, list }) => (
        <section key={g} className="set-sec" style={{ gap: 0 }}>
          <div className="label" style={{ marginBottom: 4 }}>{commandGroupLabel(g)}</div>
          {list.map((c) => {
            const keys = keysFor(c);
            const overridden = !!hotkeys[c.id];
            return (
              <div key={c.id} className="set-hk">
                <span className="ellipsis">{commandTitle(c)}</span>
                {overridden && <button className="icon-btn" style={{ width: 26, height: 26 }} title={t('settings.hotkeys.restoreDefault')} aria-label={t('settings.hotkeys.restoreDefault')} onClick={() => { const n = { ...hotkeys }; delete n[c.id]; useSettings.getState().set({ hotkeys: n }); }}><Icon name="undo" size={13} /></button>}
                {[0, 1].map((slot) => {
                  const k = keys[slot];
                  const capturing = cap?.id === c.id && cap.slot === slot;
                  if (!k && slot > keys.length) return <span key={slot} className="set-key-empty" />;
                  const conflict = !!k && clash(owners.get(k) ?? []);
                  return (
                    <span key={slot} className="set-key-wrap">
                      <button className={`set-key mono ${capturing ? 'cap' : ''} ${conflict ? 'conflict' : ''} ${k ? '' : 'empty'}`}
                        onClick={() => setCap(capturing ? null : { id: c.id, slot })} onBlur={() => capturing && setCap(null)}
                        onContextMenu={(e) => { if (k) { e.preventDefault(); assign(c.id, slot, null); } }}
                        title={conflict ? t('settings.hotkeys.conflictTitle') : t('settings.hotkeys.rebind')}>
                        {capturing ? t('settings.hotkeys.press') : k ? prettyKey(k) : '+'}
                      </button>
                      {k && !capturing && (
                        <button type="button" className="set-key-x" title={t('common.action.remove')} aria-label={t('common.action.remove')}
                          onClick={(e) => { e.stopPropagation(); assign(c.id, slot, null); }}><Icon name="close" size={11} /></button>
                      )}
                    </span>
                  );
                })}
              </div>
            );
          })}
        </section>
      ))}
    </>
  );
}
