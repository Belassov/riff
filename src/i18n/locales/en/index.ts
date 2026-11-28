/**
 * English — the source of truth for keys (bundled in the main chunk; every other locale is a lazy chunk and
 * falls back to these strings key by key). One file per namespace; add a namespace here and in `ru/index.ts`.
 */
import { app } from './app';
import { backend } from './backend';
import { common } from './common';
import { dupes } from './dupes';
import { eq } from './eq';
import { header } from './header';
import { headphones } from './headphones';
import { library } from './library';
import { listening } from './listening';
import { overlays } from './overlays';
import { player } from './player';
import { playlist } from './playlist';
import { settings } from './settings';
import { sidebar } from './sidebar';
import { smart } from './smart';
import { spotify } from './spotify';
import { startup } from './startup';
import { stats } from './stats';
import { whatsnew } from './whatsnew';

export const en = { common, app, backend, dupes, eq, header, headphones, library, listening, overlays, player, playlist, settings, sidebar, smart, spotify, startup, stats, whatsnew };

export type Messages = typeof en;
