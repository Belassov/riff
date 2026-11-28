/**
 * ♥ for the playing track — transport, right panel, mini player, fullscreen (same action as `L` / the palette
 * command `player.love`). Outline at rest, filled `--acc-fg` when loved. Nothing for Spotify tracks (no library row).
 */
import { memo } from 'react';
import { toggleLoved } from '@/actions';
import { Icon } from '@/components/Icon';
import { useT } from '@/i18n';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';

export const LoveButton = memo(function LoveButton({ className = '', size }: { className?: string; size?: number }) {
  const t = useT();
  const id = usePlayer((s) => s.trackId);
  const known = useLibrary((s) => id != null && s.tracks.has(id));
  const loved = useLibrary((s) => (id != null ? !!s.tracks.get(id)?.loved : false));
  if (id == null || id < 0 || !known) return null;
  const tip = loved ? t('player.transport.unlove') : t('player.transport.love');
  return (
    <button className={`icon-btn love-btn ${loved ? 'on' : ''} ${className}`} aria-pressed={loved} title={tip} aria-label={tip}
      data-love onClick={() => void toggleLoved(id)}>
      <Icon name={loved ? 'heartFill' : 'heart'} size={size} />
    </button>
  );
});
