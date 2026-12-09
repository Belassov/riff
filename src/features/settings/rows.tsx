/**
 * Building blocks of the settings modal (Settings → every tab). One layout for every tab:
 *
 *   <Sec title="Переходы">                          section: small label + rows
 *     <Row id="audio.gapless" label="…" kw="…">     ONE setting (what the search field filters)
 *       <ToggleRow … />                               the control itself (ToggleRow / Line / Choice / Action)
 *     </Row>
 *     <Adv id="sound.rg">…rows…</Adv>               collapsed «Дополнительно» (rarely needed rows)
 *   </Sec>
 *
 * Search: the modal's search field puts the query tokens into `SearchCtx`; a `Row` that does not match its
 * `label + kw + section title` renders nothing, `Adv` blocks open, and CSS (overlays.css `.set.searching`) hides
 * everything that is not a row plus the sections / tabs left without rows. So a setting is findable as soon as it
 * is wrapped in a `Row` — see AGENTS.md «Where settings live».
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { Icon } from '@/components/Icon';
import { lower, useT } from '@/i18n';

/** Query tokens while the settings search is active; null otherwise. */
export const SearchCtx = createContext<string[] | null>(null);
const SecCtx = createContext('');

const norm = (s: string) => lower(s).replace(/ё/g, 'е'); // i18n-ok: ё → е so «елка» finds «ёлка»
/** Search text → tokens (all of them must occur in a row's label / keywords / section title). */
export function searchTokens(q: string): string[] | null {
  const t = norm(q).split(/\s+/).filter(Boolean);
  return t.length ? t : null;
}
export const matchesSetting = (tokens: string[], hay: string) => { const h = norm(hay); return tokens.every((t) => h.includes(t)); };

export function Sec({ title, kw = '', children }: { title: string; kw?: string; children: ReactNode }) {
  return (
    <section className="set-sec">
      <div className="label">{title}</div>
      <SecCtx.Provider value={`${title} ${kw}`}>{children}</SecCtx.Provider>
    </section>
  );
}

/** One setting. `label` + `kw` (+ the section title) are what the settings search matches. */
export function Row({ id, label, kw = '', children }: { id: string; label: string; kw?: string; children: ReactNode }) {
  const q = useContext(SearchCtx), sec = useContext(SecCtx);
  if (q && !matchesSetting(q, `${label} ${kw} ${sec}`)) return null;
  return <div className="set-row" data-set={id}>{children}</div>;
}

/** Blocks the user opened stay open while the app runs (tab switches, reopening the modal). */
const opened = new Set<string>();
const advListeners = new Map<string, Set<() => void>>();

/** Programmatically expand an `Adv` block (e.g. deep-link from settings search into Appearance → Advanced). */
export function openAdv(id: string) {
  opened.add(id);
  advListeners.get(id)?.forEach((fn) => fn());
}

/** Collapsed «Дополнительно» block: rarely needed rows. Always open while searching. */
export function Adv({ id, title, defaultOpen = false, children }: { id: string; title?: string; defaultOpen?: boolean; children: ReactNode }) {
  const t = useT();
  const q = useContext(SearchCtx);
  const [open, setOpen] = useState(() => defaultOpen || opened.has(id));
  useEffect(() => {
    const fn = () => setOpen(true);
    let set = advListeners.get(id);
    if (!set) advListeners.set(id, set = new Set());
    set.add(fn);
    if (opened.has(id)) setOpen(true);
    return () => { set.delete(fn); if (!set.size) advListeners.delete(id); };
  }, [id]);
  const shown = open || !!q;
  return (
    <div className="set-adv">
      <button type="button" className={`set-adv-head label ${shown ? 'open' : ''}`} aria-expanded={shown}
        onClick={() => { const next = !open; if (next) opened.add(id); else opened.delete(id); setOpen(next); }}>
        <Icon name="chevronRight" size={12} />{title ?? t('settings.adv')}
      </button>
      {shown && <div className="set-adv-body fade-in">{children}</div>}
    </div>
  );
}

/** Label (+ one-line hint) on the left, a control or value on the right. */
export function Line({ label, hint, dim, children }: { label: string; hint?: ReactNode; dim?: boolean; children: ReactNode }) {
  return (
    <div className={`set-line ${dim ? 'dim' : ''}`}>
      <span className="set-line-text">
        <span className="ellipsis">{label}</span>
        {hint && <span className="ov-toggle-hint">{hint}</span>}
      </span>
      {children}
    </div>
  );
}

/** A choice with a few options: optional label above, the control (a Segment), one-line hint below. */
export function Choice({ label, hint, children }: { label?: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="set-choice">
      {label && <div className="set-choice-l">{label}</div>}
      {children}
      {hint && <div className="set-hint">{hint}</div>}
    </div>
  );
}

/** Label (+ hint) with a button on the right: maintenance actions and links to other places. */
export function Action({ label, hint, button, onClick, disabled, title, icon }: {
  label: string; hint?: ReactNode; button: string; onClick: () => void; disabled?: boolean; title?: string; icon?: ReactNode;
}) {
  return (
    <Line label={label} hint={hint}>
      <button type="button" className="btn btn-sm" disabled={disabled} title={title} onClick={onClick}>{icon}{button}</button>
    </Line>
  );
}
