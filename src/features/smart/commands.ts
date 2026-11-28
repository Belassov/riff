/** Commands owned by the smart playlist feature (rule builder). */
import { registerCommands } from '@/commands/registry';
import { usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';
import { isSmartRule } from './evaluate';
import { openSmartBuilder } from './open';

/** The open playlist, when it is a user-defined smart playlist. */
function activeSmart() {
  if (useSettings.getState().view !== 'playlist') return undefined;
  const p = usePlaylists.getState().byId(useUi.getState().activePlaylistId);
  return p && p.kind === 'auto' && isSmartRule(p.rule) ? p : undefined;
}

registerCommands([
  { id: 'playlist.newSmart', title: 'Новый умный плейлист…', group: 'Плейлист', keywords: 'smart правила условия авто фильтр конструктор', run: () => openSmartBuilder() },
  {
    id: 'playlist.editRules', title: 'Изменить правила умного плейлиста…', group: 'Плейлист', keywords: 'smart условия конструктор',
    enabled: () => !!activeSmart(), run: () => { const p = activeSmart(); if (p) openSmartBuilder(p.id); },
  },
]);
