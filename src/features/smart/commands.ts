/** Commands owned by the smart playlist feature (rule builder). */
import { t } from '@/i18n';
import { registerCommands } from '@/commands/registry';
import { usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';
import { isSmartRule } from './evaluate';
import { openSmartBuilder } from './open';
import { createSmartFromTemplate } from './quick';

/** The open playlist, when it is a user-defined smart playlist. */
function activeSmart() {
  if (useSettings.getState().view !== 'playlist') return undefined;
  const p = usePlaylists.getState().byId(useUi.getState().activePlaylistId);
  return p && p.kind === 'auto' && isSmartRule(p.rule) ? p : undefined;
}

registerCommands([
  { id: 'playlist.newSmart', title: () => t('smart.cmd.new'), group: 'playlist', keywords: () => t('smart.cmd.newKw'), run: () => openSmartBuilder() },
  { id: 'playlist.recentlyPlayed', title: () => t('smart.cmd.recent'), group: 'playlist', keywords: () => t('smart.cmd.recentKw'), run: () => createSmartFromTemplate('recent-played') },
  {
    id: 'playlist.editRules', title: () => t('smart.cmd.editRules'), group: 'playlist', keywords: () => t('smart.cmd.editRulesKw'),
    enabled: () => !!activeSmart(), run: () => { const p = activeSmart(); if (p) openSmartBuilder(p.id); },
  },
]);
