/**
 * Settings → «Горячие клавиши»: rebind any command (two slots each). By default only commands that have a key
 * are listed; «Все команды» (or typing in the filter) shows the rest.
 */
import { useEffect, useState } from 'react';
import { Icon } from '@/components/Icon';
import { allCommands, comboFromEvent, getCommand, keysFor, prettyCombo, type Command } from '@/commands/registry';
import { Segment } from '@/features/overlays/shared';
import { useSettings } from '@/store/settings';
import { askConfirm, toast } from '@/store/ui';

const GROUP_ORDER: Command['group'][] = ['Воспроизведение', 'Звук', 'Навигация', 'Плейлист', 'Библиотека', 'Вид', 'Приложение'];
const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock']);
const MEDIA: Record<string, string> = { MediaPlayPause: 'Media Play', MediaTrackNext: 'Media Next', MediaTrackPrevious: 'Media Prev', MediaStop: 'Media Stop' };
/** prettyCombo + short names for media keys. */
const prettyKey = (k: string) => MEDIA[k] ?? prettyCombo(k);
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export function HotkeysTab() {
  const hotkeys = useSettings((s) => s.hotkeys);
  const [cap, setCap] = useState<{ id: string; slot: number } | null>(null);
  const [filter, setFilter] = useState('');
  const [show, setShow] = useState<'bound' | 'all'>('bound');

  const assign = (id: string, slot: number, combo: string | null) => {
    const c = getCommand(id); if (!c) return;
    const keys = [...keysFor(c)];
    if (combo === null) keys.splice(slot, 1); else keys[slot] = combo;
    const clean = keys.filter((k, i) => k && keys.indexOf(k) === i);
    const next = { ...useSettings.getState().hotkeys };
    if (same(clean, c.keys ?? [])) delete next[id]; else next[id] = clean;
    useSettings.getState().set({ hotkeys: next });
    if (combo) {
      const other = allCommands().find((o) => o.id !== id && keysFor(o).includes(combo));
      if (other) toast(`${prettyKey(combo)} уже у «${other.title}» — конфликт`);
    }
  };

  useEffect(() => {
    if (!cap) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      if (MODIFIER_KEYS.has(e.key)) return;
      const plain = !e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
      if (e.key === 'Escape' && plain) { setCap(null); return; }
      if ((e.key === 'Backspace' || e.key === 'Delete') && plain) { assign(cap.id, cap.slot, null); setCap(null); return; }
      assign(cap.id, cap.slot, comboFromEvent(e)); setCap(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [cap]);

  const cmds = allCommands();
  const owners = new Map<string, string[]>();
  for (const c of cmds) for (const k of keysFor(c)) owners.set(k, [...(owners.get(k) ?? []), c.id]);
  // Commands with an `enabled` guard are context-scoped (e.g. Delete in the list vs. in the sidebar) and may share
  // keys by design; only report clashes between unguarded commands or ones the user rebound.
  const clash = (ids: string[]) => ids.length > 1 && (ids.some((id) => hotkeys[id]) || ids.filter((id) => !getCommand(id)?.enabled).length > 1);
  const conflicts = [...owners].filter(([, ids]) => clash(ids));
  const fq = filter.trim().toLowerCase();
  // «Назначенные»: commands with a key (or one the user cleared — so it can be given back). A typed filter searches all.
  const listed = (c: Command) => (fq
    ? c.title.toLowerCase().includes(fq) || keysFor(c).some((k) => prettyKey(k).toLowerCase().includes(fq))
    : show === 'all' || keysFor(c).length > 0 || !!hotkeys[c.id] || (cap?.id === c.id));
  const groups = GROUP_ORDER.map((g) => ({ g, list: cmds.filter((c) => c.group === g && listed(c)) })).filter((x) => x.list.length);
  const hidden = cmds.length - cmds.filter((c) => keysFor(c).length > 0 || !!hotkeys[c.id]).length;

  return (
    <>
      <div className="set-hk-top">
        <div className="field" style={{ flex: 1, height: 32 }}>
          <Icon name="search" size={14} />
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Найти команду или клавишу" aria-label="Фильтр команд" />
        </div>
        <div className="set-hk-show"><Segment label="Какие команды показывать" value={show} options={[['bound', 'Назначенные'], ['all', `Все · ${cmds.length}`]]} onChange={setShow} disabled={!!fq} /></div>
        <button className="btn btn-sm" disabled={!Object.keys(hotkeys).length} onClick={async () => {
          // Rebinding dozens of keys by hand takes a while — ask first, and leave a way back.
          const before = useSettings.getState().hotkeys;
          if (!(await askConfirm('Сбросить все горячие клавиши?', 'Все ваши сочетания вернутся к стандартным.', 'Сбросить'))) return;
          useSettings.getState().set({ hotkeys: {} });
          toast('Горячие клавиши сброшены', { label: 'Вернуть', run: () => useSettings.getState().set({ hotkeys: before }) });
        }}><Icon name="undo" size={14} />Сбросить</button>
      </div>
      <div className="set-hint">Нажмите на клавишу и затем на новое сочетание. Esc — отмена, Backspace — убрать.{!fq && show === 'bound' && hidden > 0 ? ` Ещё ${hidden} без клавиш — в «Все».` : ''}</div>
      {conflicts.length > 0 && (
        <div className="set-warn"><Icon name="warning" size={14} />
          <span>Конфликты: {conflicts.map(([k, ids]) => `${prettyKey(k)} — ${ids.map((id) => `«${getCommand(id)?.title}»`).join(' и ')}`).join('; ')}</span>
        </div>
      )}
      {groups.length === 0 && <div className="set-hint">Ничего не найдено.</div>}
      {groups.map(({ g, list }) => (
        <section key={g} className="set-sec" style={{ gap: 0 }}>
          <div className="label" style={{ marginBottom: 4 }}>{g}</div>
          {list.map((c) => {
            const keys = keysFor(c);
            const overridden = !!hotkeys[c.id];
            return (
              <div key={c.id} className="set-hk">
                <span className="ellipsis">{c.title}</span>
                {overridden && <button className="icon-btn" style={{ width: 26, height: 26 }} title="Вернуть по умолчанию" aria-label="Вернуть по умолчанию" onClick={() => { const n = { ...hotkeys }; delete n[c.id]; useSettings.getState().set({ hotkeys: n }); }}><Icon name="undo" size={13} /></button>}
                {[0, 1].map((slot) => {
                  const k = keys[slot];
                  const capturing = cap?.id === c.id && cap.slot === slot;
                  if (!k && slot > keys.length) return <span key={slot} className="set-key-empty" />;
                  const conflict = !!k && clash(owners.get(k) ?? []);
                  return (
                    <button key={slot} className={`set-key mono ${capturing ? 'cap' : ''} ${conflict ? 'conflict' : ''} ${k ? '' : 'empty'}`}
                      onClick={() => setCap(capturing ? null : { id: c.id, slot })} onBlur={() => capturing && setCap(null)}
                      title={conflict ? 'Конфликт с другой командой' : 'Переназначить'}>
                      {capturing ? 'Нажмите…' : k ? prettyKey(k) : '+'}
                    </button>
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
