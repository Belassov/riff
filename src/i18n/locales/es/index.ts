/**
 * Español (es) — neutral Spanish (Spain and Latin America). One file per namespace, mirroring `en/`.
 * How to translate: src/i18n/TRANSLATING.md.
 */
import type { Locale } from '../../index';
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

const messages: Locale = { common, app, backend, dupes, eq, header, headphones, library, listening, overlays, player, playlist, settings, sidebar, smart, spotify, startup, stats, whatsnew };

export default messages;
