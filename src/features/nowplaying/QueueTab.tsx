/**
 * Queue tab: numbered user queue (drag to reorder, ✕ remove, double-click = play now) +
 * «Далее из «<context>»» — the next 5 tracks of the play context (dimmed).
 */
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { api } from '@/api';
import type { PlayerState, TrackId } from '@/api/types';
import { playTracks } from '@/actions';
import { Icon } from '@/components/Icon';
import { formatTime } from '@/lib/format';
import { glide, motionOn } from '@/lib/motion';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { gapAt, isNoopGap, moveToGap } from './reorder';

const UP_NEXT = 5;

/** Indices into context.trackIds of the next tracks (respects repeat-all wrap). Pure. */
export function upNextIndices(s: Pick<PlayerState, 'context' | 'repeat'>, n = UP_NEXT): number[] {
  const c = s.context; if (!c || !c.trackIds.length) return [];
  const out: number[] = [];
  for (let k = 1; k <= n; k++) {
    let i = c.index + k;
    if (i >= c.trackIds.length) { if (s.repeat !== 'all') break; i %= c.trackIds.length; if (i === c.index) break; }
    out.push(i);
  }
  return out;
}

async function playQueueItem(i: number) {
  const q = usePlayer.getState().queue; const id = q[i]; if (id == null) return;
  await api.setQueue([id, ...q.filter((_, j) => j !== i)]);
  await api.next();
}
const removeQueueItem = (i: number) => api.setQueue(usePlayer.getState().queue.filter((_, j) => j !== i));

/** Stable row keys for a queue that may contain the same track twice: «id#occurrence». */
const rowKeys = (q: TrackId[]) => { const seen = new Map<TrackId, number>(); return q.map((id) => { const n = seen.get(id) ?? 0; seen.set(id, n + 1); return `${id}#${n}`; }); };

/**
 * Queue motion: rows that stay glide from their old position (FLIP via the `translate` property), new rows
 * slide in. One layout read per queue change (not per frame).
 */
function useQueueFlip(list: React.RefObject<HTMLDivElement | null>, queue: TrackId[]) {
  const tops = useRef<Map<string, number> | null>(null);
  useLayoutEffect(() => {
    const el = list.current; if (!el) return;
    const rows = [...el.querySelectorAll<HTMLElement>('[data-qkey]')];
    const next = new Map<string, number>();
    for (const r of rows) next.set(r.dataset.qkey!, r.getBoundingClientRect().top);
    const prev = tops.current;
    if (prev && motionOn()) {
      const dur = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--dur-3')) || 200;
      for (const r of rows) {
        const was = prev.get(r.dataset.qkey!), now = next.get(r.dataset.qkey!)!;
        if (was === undefined) r.animate([{ opacity: 0, translate: '-8px 0' }, { opacity: 1, translate: '0 0' }], { duration: dur, easing: 'cubic-bezier(.22,1,.36,1)' });
        else if (Math.abs(was - now) >= 1) glide(r, 0, was - now, dur);
      }
    }
    tops.current = next;
  }, [list, queue]);
}

export function QueueTab() {
  const queue = usePlayer(useShallow((s) => s.queue));
  const shuffle = usePlayer((s) => s.shuffle);
  const repeatOne = usePlayer((s) => s.repeat === 'one');
  const ctxName = usePlayer((s) => s.context?.sourceName ?? null);
  const next = usePlayer(useShallow((s) => upNextIndices(s).map((i) => s.context!.trackIds[i])));
  const nextIdx = usePlayer(useShallow((s) => upNextIndices(s)));

  // ---- local pointer reorder ----
  const listRef = useRef<HTMLDivElement>(null);
  const lineRef = useRef<HTMLDivElement>(null);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const drag = useRef<{ from: number; y0: number; started: boolean; mids: number[]; tops: number[]; gap: number } | null>(null);

  const onRowDown = useCallback((e: React.PointerEvent, index: number) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    drag.current = { from: index, y0: e.clientY, started: false, mids: [], tops: [], gap: index };
    const onMove = (ev: PointerEvent) => {
      const d = drag.current; const list = listRef.current; if (!d || !list) return;
      if (!d.started) {
        if (Math.abs(ev.clientY - d.y0) < 4) return;
        d.started = true;
        const rows = [...list.querySelectorAll<HTMLElement>('[data-qrow]')].map((r) => r.getBoundingClientRect());
        const base = list.getBoundingClientRect().top;
        d.mids = rows.map((r) => r.top + r.height / 2);
        d.tops = [...rows.map((r) => r.top - base), rows.length ? rows[rows.length - 1].bottom - base : 0];
        setDragFrom(d.from);
      }
      d.gap = gapAt(ev.clientY, d.mids);
      const line = lineRef.current;
      if (line) {
        line.style.display = isNoopGap(d.from, d.gap) ? 'none' : 'block';
        line.style.transform = `translateY(${Math.round(d.tops[d.gap] ?? 0) - 1}px)`;
      }
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); window.removeEventListener('pointercancel', onUp);
      const d = drag.current; drag.current = null;
      if (lineRef.current) lineRef.current.style.display = 'none';
      setDragFrom(null);
      if (d?.started && !isNoopGap(d.from, d.gap)) void api.setQueue(moveToGap(usePlayer.getState().queue, d.from, d.gap));
    };
    window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp); window.addEventListener('pointercancel', onUp);
  }, []);
  useEffect(() => () => { drag.current = null; }, []);
  useQueueFlip(listRef, queue);
  const keys = rowKeys(queue);

  return (
    <div className="np-queue">
      <div ref={listRef} className="np-qlist">
        {queue.map((id, i) => <QueueRow key={keys[i]} rowKey={keys[i]} index={i} trackId={id} dragging={dragFrom === i} onDown={onRowDown} />)}
        <div ref={lineRef} className="np-qline" />
      </div>
      {!queue.length && <div className="np-empty">Очередь пуста. Нажмите «+» у трека, чтобы поставить его следующим.</div>}
      {ctxName != null && (
        <>
          <div className="label np-next-label ellipsis">Далее из «{ctxName}»</div>
          {repeatOne ? (
            <div className="np-next-note">Повтор трека: этот трек сыграет снова (R — сменить режим).</div>
          ) : shuffle ? (
            <div className="np-next-note">Перемешивание: следующий трек выбирается случайно.</div>
          ) : next.length ? (
            next.map((id, k) => <UpNextRow key={`${nextIdx[k]}:${id}`} trackId={id} ctxIndex={nextIdx[k]} />)
          ) : (
            <div className="np-next-note">Это последний трек.</div>
          )}
        </>
      )}
    </div>
  );
}

const QueueRow = memo(function QueueRow({ rowKey, index, trackId, dragging, onDown }: { rowKey: string; index: number; trackId: TrackId; dragging: boolean; onDown: (e: React.PointerEvent, i: number) => void }) {
  const t = useLibrary((s) => s.tracks.get(trackId));
  return (
    <div
      data-qrow data-qkey={rowKey}
      className={`np-qrow ${dragging ? 'dragging' : ''}`}
      onPointerDown={(e) => onDown(e, index)}
      onDoubleClick={() => void playQueueItem(index)}
      title="Двойной клик — играть сейчас · перетащите, чтобы изменить порядок"
    >
      <span className="np-qno mono">{index + 1}</span>
      <div className="np-qtext">
        <div className="np-qtitle ellipsis">{t?.title ?? '—'}</div>
        <div className="np-qartist ellipsis">{t?.artist ?? ''}</div>
      </div>
      <span className="np-qdur mono">{t ? formatTime(t.duration) : ''}</span>
      <button className="np-qx" title="Убрать из очереди" onClick={(e) => {
        // Slide the row out (--dur-2), then remove; the rows below glide up (useQueueFlip).
        const row = e.currentTarget.closest<HTMLElement>('[data-qrow]');
        const ms = motionOn() ? parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--dur-2')) || 0 : 0;
        if (!row || !ms) { void removeQueueItem(index); return; }
        row.style.pointerEvents = 'none';
        const anim = row.animate([{ opacity: 1, translate: '0 0' }, { opacity: 0, translate: '16px 0' }], { duration: ms, easing: 'cubic-bezier(.65,0,.35,1)', fill: 'forwards' });
        anim.finished.then(async () => {
          const q = usePlayer.getState().queue;
          const i = q[index] === trackId ? index : q.indexOf(trackId);
          if (i >= 0) await removeQueueItem(i);
          // Same track queued twice → React may reuse this element for the survivor: un-hide it.
          setTimeout(() => { if (row.isConnected) { anim.cancel(); row.style.pointerEvents = ''; } }, 250);
        }, () => { /* cancelled */ });
      }}><Icon name="close" size={13} style={{ strokeWidth: 2.4 }} /></button>
    </div>
  );
});

const UpNextRow = memo(function UpNextRow({ trackId, ctxIndex }: { trackId: TrackId; ctxIndex: number }) {
  const t = useLibrary((s) => s.tracks.get(trackId));
  const play = () => { const c = usePlayer.getState().context; if (c) void playTracks(c.trackIds, ctxIndex, c.sourceId, c.sourceName); };
  return (
    <div className="np-nrow" onDoubleClick={play} title="Двойной клик — играть">
      <div className="ellipsis">{t ? `${t.artist} — ${t.title}` : '—'}</div>
      <span className="mono">{t ? formatTime(t.duration) : ''}</span>
    </div>
  );
});
