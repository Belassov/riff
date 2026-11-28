/**
 * Library tools — duplicates & missing files: openers and the playlist-only cleanup.
 * NOTHING here deletes or modifies audio files. «Убрать худшие из плейлистов» only edits playlist
 * membership (through the undoable `usePlaylists.edit`, so Ctrl+Z brings it back).
 */
import { api } from '@/api';
import type { DuplicateGroup, Playlist, PlaylistId, TrackId } from '@/api/types';
import { plural, tracksWord } from '@/lib/format';
import { usePlaylists } from '@/store/playlists';
import { askConfirm, openOverlay, toast } from '@/store/ui';

export const openDuplicates = () => openOverlay('duplicates');
export const openMissingFiles = () => openOverlay('missing');

export interface SwapPlan { id: PlaylistId; name: string; after: TrackId[]; /** Worse copies replaced or dropped. */ replaced: number }

/**
 * For every normal playlist that contains a worse copy of a duplicated recording: put the best
 * copy in its place (same position). When the best copy is already in that playlist the worse one
 * is simply dropped. Tracks outside the groups — including the user's own repeats — are untouched.
 */
export function planSwap(groups: readonly DuplicateGroup[], playlists: readonly Playlist[]): SwapPlan[] {
  const bestOf = new Map<TrackId, TrackId>();
  for (const g of groups) { const best = g.tracks[0]?.id; if (best == null) continue; for (const t of g.tracks.slice(1)) bestOf.set(t.id, best); }
  const out: SwapPlan[] = [];
  if (!bestOf.size) return out;
  for (const p of playlists) {
    if (p.kind !== 'normal' || !p.trackIds.some((id) => bestOf.has(id))) continue;
    const have = new Set(p.trackIds), placed = new Set<TrackId>(), after: TrackId[] = [];
    let replaced = 0;
    for (const id of p.trackIds) {
      const best = bestOf.get(id);
      if (best === undefined) { after.push(id); continue; }
      replaced++;
      if (have.has(best) || placed.has(best)) continue;
      placed.add(best); after.push(best);
    }
    out.push({ id: p.id, name: p.name, after, replaced });
  }
  return out;
}

/** How many normal playlists contain each track. */
export function playlistUsage(playlists: readonly Playlist[]): Map<TrackId, number> {
  const use = new Map<TrackId, number>();
  for (const p of playlists) if (p.kind === 'normal') for (const id of new Set(p.trackIds)) use.set(id, (use.get(id) ?? 0) + 1);
  return use;
}

/** Apply `planSwap` for `groups` (one undo step per playlist). Returns the number of changed playlists. */
export async function swapWorseInPlaylists(groups: readonly DuplicateGroup[], confirm: boolean): Promise<number> {
  const plan = planSwap(groups, usePlaylists.getState().list);
  if (!plan.length) { toast('В плейлистах нет худших копий'); return 0; }
  const copies = plan.reduce((a, p) => a + p.replaced, 0);
  const where = `${plan.length} ${plural(plan.length, ['плейлисте', 'плейлистах', 'плейлистах'])}`;
  if (confirm && !(await askConfirm(
    'Убрать худшие копии из плейлистов?',
    `В ${where} ${copies} ${plural(copies, ['копия', 'копии', 'копий'])} будет заменена лучшим вариантом того же трека (если он там уже есть — просто убрана).\nФайлы на диске не изменяются. Отменить: Ctrl+Z.`,
    'Заменить', false,
  ))) return 0;
  for (const p of plan) await usePlaylists.getState().edit(p.id, p.after, `Замена дубликатов в «${p.name}»`);
  toast(`Худшие копии убраны: ${tracksWord(copies)} в ${where} · Ctrl+Z — отменить`);
  return plan.length;
}

/** «Убрать из библиотеки» for missing files (database rows + playlist entries; there is no file to touch). */
export async function removeMissing(ids: TrackId[], confirm: boolean): Promise<number> {
  if (!ids.length) return 0;
  if (confirm && !(await askConfirm(
    `Убрать ${tracksWord(ids.length)} из библиотеки?`,
    'Записи о потерянных файлах исчезнут из библиотеки и плейлистов вместе со счётчиками прослушиваний и ♥. На диске ничего не удаляется — этих файлов там уже нет.',
    'Убрать',
  ))) return 0;
  try {
    const n = await api.removeMissingTracks(ids);
    toast(n ? `Убрано из библиотеки: ${tracksWord(n)}` : 'Файлы снова на месте — убирать нечего');
    return n;
  } catch (e) { toast(`Не удалось убрать: ${String(e)}`); return 0; }
}
