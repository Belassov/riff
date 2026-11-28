/**
 * Playback time readouts that never re-render React: a span whose textContent is written from the shared
 * rAF ticker while playing (or while a seekbar is being dragged — then it shows the target time).
 */
import { memo, useEffect, useRef } from 'react';
import { addTick } from '@/lib/canvas';
import { formatTime } from '@/lib/format';
import { getPosition, usePlayer } from '@/store/player';
import { onScrub, scrub } from './waveData';

type Kind = 'position' | 'duration';

export const TimeText = memo(function TimeText({ kind = 'position', className }: { kind?: Kind; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current!;
    let last = '';
    let removeTick: (() => void) | null = null;
    const write = () => {
      const s = usePlayer.getState();
      const v = kind === 'duration' ? s.duration : scrub.active ? scrub.time : getPosition();
      const txt = s.trackId == null ? '0:00' : formatTime(v);
      if (txt !== last) { el.textContent = txt; last = txt; }
    };
    const tick = () => {
      write();
      if (usePlayer.getState().status !== 'playing' && !scrub.active && removeTick) { removeTick(); removeTick = null; }
    };
    const kick = () => { write(); if (kind === 'position' && !removeTick) removeTick = addTick(tick); };
    kick();
    const unP = usePlayer.subscribe(kick);
    const unS = kind === 'position' ? onScrub(kick) : () => {};
    return () => { unP(); unS(); removeTick?.(); };
  }, [kind]);
  return <span ref={ref} className={className}>0:00</span>;
});
