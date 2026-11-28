/**
 * Non-library tracks other mocks make playable (Spotify mock, negative ids). Lives in its own tiny module so that
 * `api/spotify.ts` does not have to import the whole mock backend (which must stay out of production bundles).
 */
import type { Track, TrackId } from './types';

export const mockExtraTracks = new Map<TrackId, Track>();
