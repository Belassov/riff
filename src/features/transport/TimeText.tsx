/**
 * Playback time readouts that never re-render React: a span whose textContent is written from the shared
 * rAF ticker while playing (or while a seekbar is being dragged — then it shows the target time).
 *
 * The duration readout can show the remaining time instead («−1:23»): click it (or the `view.timeRemaining`
 * command). The choice is a persisted setting shared by every duration readout (see timeMode.ts).
 */
import { memo, useEffect, useRef } from 'react';
import { addTick } from '@/lib/canvas';
import { useT } from '@/i18n';
import { formatTime } from '@/lib/format';
import { getPosition, usePlayer } from '@/store/player';
import { isRemaining, onTimeMode, toggleRemaining } from './timeMode';
import { onScrub, scrub } from './waveData';

type Kind = 'position' | 'duration';

export const TimeText = memo(function TimeText({ kind = 'position', className }: { kind?: Kind; className?: string }) {
  const t = useT();
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current!;
    let lastSeconds = -1;
    let lastRemaining = false;
    let removeTick: (() => void) | null = null;
    const ticking = () => kind === 'position' || isRemaining();
    const write = () => {
      const s = usePlayer.getState();
      const remaining = s.trackId != null && kind === 'duration' && isRemaining();
      let time = 0;
      if (s.trackId != null) {
        time = s.duration;
        if (kind === 'position' || remaining) {
          const pos = scrub.active ? scrub.time : getPosition();
          time = remaining ? s.duration - pos : pos;
        }
      }
      // Use the displayed second: fractional duration and position can cross its boundary at different times.
      const seconds = Number.isFinite(time) && time > 0 ? Math.floor(time) : 0;
      if (seconds === lastSeconds && remaining === lastRemaining) return;
      lastSeconds = seconds;
      lastRemaining = remaining;
      el.textContent = remaining ? `−${formatTime(seconds)}` : formatTime(seconds);
    };
    const tick = () => {
      write();
      if ((usePlayer.getState().status !== 'playing' && !scrub.active) || !ticking()) { removeTick?.(); removeTick = null; }
    };
    const kick = () => { write(); if (ticking() && !removeTick) removeTick = addTick(tick); };
    kick();
    const unP = usePlayer.subscribe(kick);
    const unS = onScrub(kick);
    const unM = kind === 'duration' ? onTimeMode(kick) : undefined;
    return () => { unP(); unS(); unM?.(); removeTick?.(); };
  }, [kind]);
  if (kind === 'duration') {
    return (
      <span ref={ref} className={`tt-toggle ${className ?? ''}`} role="button" tabIndex={-1} title={t('player.time.toggleTip')}
        onClick={toggleRemaining}>0:00</span>
    );
  }
  return <span ref={ref} className={className}>0:00</span>;
});
