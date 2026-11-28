/**
 * One-click smart playlists from a builder template (sidebar «+» → «Недавно слушал», palette) — without opening
 * the (lazy) builder. A playlist already made from the same template is opened instead of creating a twin.
 */
import { api } from '@/api';
import { openPlaylist } from '@/actions';
import { t } from '@/i18n';
import { tracksWord } from '@/lib/format';
import { resolvePlaylistIds, usePlaylists } from '@/store/playlists';
import { toast } from '@/store/ui';
import { serializeSmartRule } from './evaluate';
import { openSmartBuilder } from './open';
import { TEMPLATES } from './rules';

export async function createSmartFromTemplate(id: string) {
  const tpl = TEMPLATES.find((x) => x.id === id); if (!tpl) return;
  const rule = serializeSmartRule(tpl.rule);
  const twin = usePlaylists.getState().list.find((p) => p.kind === 'auto' && p.rule === rule);
  if (twin) { openPlaylist(twin.id); return; }
  const name = t(tpl.name);
  try {
    const p = await api.createSmartPlaylist(name, rule);
    await usePlaylists.getState().load();
    openPlaylist(p.id);
    const n = resolvePlaylistIds(usePlaylists.getState().byId(p.id) ?? p).length;
    toast(t('smart.toast.created', { name, count: tracksWord(n) }), { label: t('overlays.menu.editRules'), run: () => openSmartBuilder(p.id) });
  } catch (e) { toast(t('smart.toast.saveFailed', { error: String(e) })); }
}
