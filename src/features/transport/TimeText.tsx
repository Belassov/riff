/**
 * Playback time readouts that never re-render React: a span whose textContent is written from the shared
 * rAF ticker while playing (or while a seekbar is being dragged — then it shows the target time).
 *
 * The duration readout can show the remaining time instead («−1:23»): click it (or the `view.timeRemaining`
 * command). The choice is remembered per machine (localStorage) and shared by every duration readout.
 */
import { memo, useEffect, useRef } from 'react';
import { addTick } from '@/lib/canvas';
import { formatTime } from '@/lib/format';
import { getPosition, usePlayer } from '@/store/player';
import { onScrub, scrub } from './waveData';

type Kind = 'position' | 'duration';

const KEY = 'riff-time-remaining';
let remaining = (() => { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } })();
const modeListeners = new Set<() => void>();
export function toggleRemaining() {
  remaining = !remaining;
  try { localStorage.setItem(KEY, remaining ? '1' : '0'); } catch { /* private mode */ }
  for (const f of modeListeners) f();
}

export const TimeText = memo(function TimeText({ kind = 'position', className }: { kind?: Kind; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current!;
    let last = '';
    let removeTick: (() => void) | null = null;
    const ticking = () => kind === 'position' || remaining;
    const write = () => {
      const s = usePlayer.getState();
      const pos = scrub.active ? scrub.time : getPosition();
      let txt: string;
      if (s.trackId == null) txt = '0:00';
      else if (kind === 'position') txt = formatTime(pos);
      else txt = remaining ? `−${formatTime(Math.max(0, s.duration - pos))}` : formatTime(s.duration);
      if (txt !== last) { el.textContent = txt; last = txt; }
    };
    const tick = () => {
      write();
      if ((usePlayer.getState().status !== 'playing' && !scrub.active) || !ticking()) { removeTick?.(); removeTick = null; }
    };
    const kick = () => { write(); if (ticking() && !removeTick) removeTick = addTick(tick); };
    kick();
    const unP = usePlayer.subscribe(kick);
    const unS = onScrub(kick);
    if (kind === 'duration') modeListeners.add(kick);
    return () => { unP(); unS(); modeListeners.delete(kick); removeTick?.(); };
  }, [kind]);
  if (kind === 'duration') {
    return (
      <span ref={ref} className={`tt-toggle ${className ?? ''}`} role="button" tabIndex={-1} title="Длительность / оставшееся время (клик)"
        onClick={toggleRemaining}>0:00</span>
    );
  }
  return <span ref={ref} className={className}>0:00</span>;
});
