/**
 * Opening the smart playlist builder — apart from SmartBuilder.tsx so that menus and commands do not pull the
 * (lazy-loaded) builder into the main bundle. Import `openSmartBuilder` from here.
 */
import type { PlaylistId } from '@/api/types';
import { openOverlay } from '@/store/ui';

let target: PlaylistId | null = null;
/** Open the builder: no id = new smart playlist, id = edit that playlist's rules. */
export function openSmartBuilder(playlistId: PlaylistId | null = null) { target = playlistId; openOverlay('smart'); }
/** Playlist the builder was opened for (read once when it mounts). */
export const smartBuilderTarget = () => target;
