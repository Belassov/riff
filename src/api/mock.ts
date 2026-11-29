/**
 * In-browser fake backend. Lets the whole UI run with `npm run dev` (no Rust), so humans and
 * AI agents can iterate, click around and screenshot. Behaviour should mirror the real backend
 * closely enough that UI code never needs `if (mock)` branches.
 *
 * URL flags: ?small=1 → only the 7 demo albums (default generates ~9k tracks for perf testing).
 */
import type {
  Album, AlbumAutoEq, AnalyzeProgress, AudioSettings, AutoEqOverride, AutoEqSettings, Backend, BackendEvents, EqState, HeadphoneProfile, HeadphoneSettings, LibrarySnapshot,
  OutputDevice, PlayContext, Playlist, PlayerState, QueueEdit, QueueEditResult, QueueGap, Track, TrackId, VizFrame,
} from './types';
import { UP_NEXT_LEN, UP_NEXT_QUEUE_MAX } from './types';
import { addTick } from '@/lib/canvas';
import { EQ_PRESETS as PRESETS } from '@/lib/eq';
import { MOCK_DT770, MOCK_INDEX } from './mockHeadphones';
import { fakeSimilar, radioName } from './mockSimilar';
import { mockCoverKey, mockCoverUrl } from './mockCovers';
import { createMockTools } from './mockTools';
import { createMockSystem } from './mockSystem';
import { createMockRecovery } from './mockRecovery';
import { createMockSleep } from './mockSleep';
import { moveToGap, shuffledQueue } from '@/features/nowplaying/reorder';

type Listener = (p: unknown) => void;

import { mockExtraTracks } from './mockExtra';
export { mockExtraTracks };

const DEMO: Array<{ title: string; artist: string; year: number; fmt: [string, number, number | null]; tracks: Array<[string, number]> }> = [
  { title: 'Hybrid Theory', artist: 'Linkin Park', year: 2000, fmt: ['FLAC', 96000, 24], tracks: [['Papercut', 184], ['One Step Closer', 156], ['With You', 203], ['Points of Authority', 200], ['Crawling', 209], ['Runaway', 184], ['By Myself', 189], ['In the End', 216], ['A Place for My Head', 184], ['Forgotten', 194], ['Cure for the Itch', 157], ['Pushing Me Away', 191]] },
  { title: 'Around the Fur', artist: 'Deftones', year: 1997, fmt: ['FLAC', 44100, 16], tracks: [['My Own Summer (Shove It)', 215], ['Lhabia', 251], ['Mascara', 225], ['Around the Fur', 211], ['Rickets', 162], ['Be Quiet and Drive (Far Away)', 309]] },
  { title: 'With Teeth', artist: 'Nine Inch Nails', year: 2005, fmt: ['FLAC', 96000, 24], tracks: [['All the Love in the World', 315], ['You Know What You Are?', 222], ['The Collector', 187], ['The Hand That Feeds', 211], ['Love Is Not Enough', 221], ['Every Day Is Exactly the Same', 294], ['Only', 263]] },
  { title: 'Master of Puppets', artist: 'Metallica', year: 1986, fmt: ['FLAC', 96000, 24], tracks: [['Battery', 312], ['Master of Puppets', 515], ['The Thing That Should Not Be', 396], ['Welcome Home (Sanitarium)', 387]] },
  { title: 'Clancy', artist: 'Twenty One Pilots', year: 2024, fmt: ['FLAC', 48000, 24], tracks: [['Overcompensate', 236], ['Next Semester', 234], ['Backslide', 180], ['Midwest Indigo', 197], ['Routines in the Night', 202], ['Vignette', 202]] },
  { title: 'Post Human: Survival Horror', artist: 'Bring Me The Horizon', year: 2020, fmt: ['ALAC', 48000, 24], tracks: [['Dear Diary,', 166], ['Parasite Eve', 290], ['Teardrops', 235], ['Obey', 220], ['Kingslayer', 220], ['Ludens', 275]] },
  { title: 'Dig Your Own Hole', artist: 'The Chemical Brothers', year: 1997, fmt: ['MP3', 44100, null], tracks: [["Block Rockin' Beats", 313], ['Dig Your Own Hole', 327], ['Elektrobank', 498], ['Piku', 295], ['Setting Sun', 329]] },
];

/** Deterministic fake album correction: balanced / boomy / dull / bright / thin by album id (mirrors autoeq.rs output shape). */
function mockAlbumAutoEq(albumId: number, tracks: number, override: AutoEqOverride | null, strength: number): AlbumAutoEq {
  const shapes: number[][] = [
    [0.2, 0.4, 0.3, -0.2, 0, 0, 0.1, -0.3, -0.4, -0.2],
    [3.6, 3.9, 2.8, 1.2, 0, -0.3, -0.2, 0, -0.4, -0.6],
    [0.4, 0.6, 0.5, 0.2, 0, 0, -0.6, -2.2, -3.4, -3.9],
    [-0.5, -0.6, -0.3, 0, 0, 0.2, 0.6, 1.9, 2.8, 2.5],
    [-3.1, -2.9, -1.6, -0.4, 0, 0.1, 0, 0.2, 0, -0.1],
  ];
  const dev = shapes[albumId % shapes.length];
  const bands = dev.map((d) => Math.max(-4, Math.min(4, Math.round(-Math.sign(d) * Math.max(Math.abs(d) - 1, 0) * 10) / 10)) || 0);
  const preampDb = -Math.max(0, ...bands);
  const avg = (ks: number[]) => ks.reduce((a, k) => a + dev[k], 0) / ks.length;
  const reasons: string[] = [];
  const say = (v: number, hi: string, lo: string) => { const t = `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}`; if (v >= 1.5) reasons.push(`${hi} (${t} dB)`); else if (v <= -1.5) reasons.push(`${lo} (${t} dB)`); };
  say(avg([1, 2]), 'гулкий низ', 'тонкий низ');
  say(avg([7]), 'резкие верхние середины', 'мало присутствия');
  say(avg([8, 9]), 'яркий верх', 'тусклый верх');
  if (!reasons.length) reasons.push('тональный баланс в норме');
  const auto = { bandsDb: bands, preampDb };
  const flat = bands.every((b) => b === 0);
  const effective = override?.kind === 'off' ? null : override?.kind === 'curve' ? { bandsDb: override.bandsDb, preampDb: override.preampDb }
    : flat ? null : { bandsDb: bands.map((b) => Math.round(b * strength * 10) / 10), preampDb: Math.round(preampDb * strength * 10) / 10 };
  return { albumId, auto, override, effective, deviationDb: dev, reasons, reference: albumId % 3 ? 'рок / метал · 142 альбома' : 'вся библиотека · 343 альбома', bandLimitHz: null, tracksAnalyzed: tracks, tracksTotal: tracks };
}

const WORDS = ['Black', 'Static', 'Glass', 'Echo', 'Iron', 'Neon', 'Silent', 'Burning', 'Cold', 'Signal', 'Ghost', 'Riot', 'Velvet', 'Hollow', 'Electric', 'Paper', 'Crimson', 'Ashes', 'Wire', 'Satellite', 'Machine', 'Fever', 'Ocean', 'Gravity', 'Мгла', 'Пепел', 'Сигнал', 'Кровь', 'Зима'];
const ARTISTS = ['Breaking Benjamin', 'Chevelle', 'Disturbed', 'Evanescence', 'Arctic Monkeys', 'Aphex Twin', 'Daft Punk', 'Deftones', 'Coldplay', 'Depeche Mode', 'Bad Omens', 'Alice in Chains', 'Crossfade', 'Celldweller', 'Fatboy Slim', 'Кино', 'Сплин', 'Би-2', 'Ария', 'Florence and the Machine'];

function rng(seed: number) { return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }; }

function buildLibrary(big: boolean): LibrarySnapshot {
  const tracks: Track[] = [];
  const albums: Album[] = [];
  let tid = 1;
  const addAlbum = (title: string, artist: string, year: number, fmt: [string, number, number | null], list: Array<[string, number]>) => {
    const id = albums.length + 1;
    const ids: TrackId[] = [];
    list.forEach(([t, dur], i) => {
      const lossless = fmt[0] !== 'MP3' && fmt[0] !== 'AAC';
      tracks.push({
        id: tid, path: `E:\\music\\${artist}\\${year} - ${title}\\${String(i + 1).padStart(2, '0')} - ${t}.${fmt[0].toLowerCase()}`,
        title: t, artist, albumArtist: artist, album: title, albumId: id, trackNo: i + 1, discNo: 1, year, genre: 'Rock',
        duration: dur, codec: fmt[0], lossless, sampleRate: fmt[1], bitDepth: fmt[2], channels: 2,
        bitrate: lossless ? Math.round((fmt[1] * (fmt[2] ?? 16) * 2) / 1000 * 0.6) : 320, coverKey: mockCoverKey(id),
        rgTrackGain: -8.2, rgAlbumGain: -8.6, rgTrackPeak: 0.99, rgAlbumPeak: 1, playCount: (tid * 7) % 23,
        lastPlayed: (tid % 5 === 0) ? Date.now() - tid * 3600_000 : null, addedAt: Date.now() - tid * 86400_000 / 10,
        loved: tid % 17 === 0, missing: tid % 997 === 0,
      });
      ids.push(tid++);
    });
    albums.push({ id, title, artist, year, coverKey: mockCoverKey(id), trackIds: ids });
  };
  DEMO.forEach((a) => addAlbum(a.title, a.artist, a.year, a.fmt, a.tracks));
  if (big) {
    const r = rng(42);
    const fmts: Array<[string, number, number | null]> = [['FLAC', 44100, 16], ['FLAC', 96000, 24], ['FLAC', 192000, 24], ['ALAC', 44100, 16], ['AAC', 44100, null], ['MP3', 44100, null], ['WavPack', 44100, 16], ['DSD64', 2822400, 1]];
    for (let a = 0; a < 780; a++) {
      const artist = ARTISTS[Math.floor(r() * ARTISTS.length)];
      const title = `${WORDS[Math.floor(r() * WORDS.length)]} ${WORDS[Math.floor(r() * WORDS.length)]}`;
      const n = 6 + Math.floor(r() * 9);
      const list: Array<[string, number]> = [];
      for (let i = 0; i < n; i++) list.push([`${WORDS[Math.floor(r() * WORDS.length)]} ${WORDS[Math.floor(r() * WORDS.length)]}`, 120 + Math.floor(r() * 300)]);
      addAlbum(title, artist, 1985 + Math.floor(r() * 40), fmts[Math.floor(r() * fmts.length)], list);
    }
  }
  return { tracks, albums, roots: ['E:\\music'] };
}

export function createMockBackend(): Backend {
  const params = new URLSearchParams(location.search);
  const big = !params.has('small');
  // ?empty=1 → first run: no library roots; picking a folder "scans" the demo library in.
  const empty = params.has('empty');
  const full = buildLibrary(big);
  const lib: LibrarySnapshot = empty ? { tracks: [], albums: [], roots: [] } : full;
  const byId = new Map(full.tracks.map((t) => [t.id, t]));
  const libGet = byId.get.bind(byId);
  byId.get = (id: TrackId) => libGet(id) ?? mockExtraTracks.get(id);
  const listeners = new Map<string, Set<Listener>>();
  const emit = <K extends keyof BackendEvents>(k: K, p: BackendEvents[K]) => listeners.get(k)?.forEach((cb) => cb(p));

  const albumIds = (title: string) => lib.albums.find((a) => a.title === title)?.trackIds ?? [];
  let playlists: Playlist[] = [
    { id: 'all', name: 'Все треки', kind: 'auto', rule: 'all', trackIds: [] },
    { id: 'p-hybrid', name: 'Hybrid Theory', kind: 'normal', trackIds: albumIds('Hybrid Theory'), eqPreset: 'Rock' },
    { id: 'p-numetal', name: 'Nu-Metal', kind: 'normal', trackIds: [2, 13, 8, 18, 41, 5, 15, 38, 1] },
    { id: 'p-industrial', name: 'Industrial', kind: 'normal', trackIds: [...albumIds('With Teeth'), 26, 27] },
    { id: 'p-clancy', name: 'Clancy Era', kind: 'normal', trackIds: [...albumIds('Clancy'), 39, 41] },
    { id: 'p-bigbeat', name: 'Big Beat', kind: 'normal', trackIds: albumIds('Dig Your Own Hole'), eqPreset: 'Electronic' },
    { id: 'p-empty', name: 'Пустой', kind: 'normal', trackIds: [] },
    { id: 'hires', name: 'Hi-Res 24/96', kind: 'auto', rule: 'hires', trackIds: [] },
    { id: 'recent', name: 'Недавно добавленные', kind: 'auto', rule: 'recent', trackIds: [] },
    { id: 'most', name: 'Часто играю', kind: 'auto', rule: 'most-played', trackIds: [] },
  ];
  if (empty) playlists = playlists.filter((p) => p.kind === 'auto');

  let eq: EqState = { enabled: true, preamp: 0, bands: [...PRESETS.Flat], preset: 'Flat' };
  // Headphone correction: bundled DT 770 PRO preselected but off (like the real backend's first run).
  let hp: HeadphoneSettings = { enabled: false, profile: structuredClone(MOCK_DT770), strength: 1, bassStrength: 1, crossfeed: 'off' };
  let hpBypass = false;
  const downloaded = new Set<string>();
  const fakeProfile = (id: string): HeadphoneProfile => {
    const e = MOCK_INDEX.find((x) => x.id === id);
    if (!e) throw new Error('профиль не найден');
    if (e.name.includes('DT 770')) return { ...structuredClone(MOCK_DT770), id: `autoeq:${id}`, name: e.name, source: e.source };
    const r = rng([...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7));
    const g = () => Math.round((r() * 10 - 5) * 10) / 10;
    return {
      id: `autoeq:${id}`, name: e.name, source: e.source, curve: null,
      eq: { preampDb: -4, filters: [
        { kind: 'lowShelf', freqHz: 105, q: 0.7, gainDb: g() },
        ...[180, 420, 1200, 2800, 4500, 6800, 9500].map((f) => ({ kind: 'peaking' as const, freqHz: f, q: 1 + r() * 3, gainDb: g() })),
        { kind: 'highShelf', freqHz: 10000, q: 0.7, gainDb: g() },
      ] },
    };
  };
  const hpActive = () => hp.enabled && !hpBypass && !!hp.profile;
  let audio: AudioSettings = { deviceId: null, mode: 'shared', replayGain: 'album', rgPreamp: 0, rgPreampNoTags: 0, rgPreventClip: true, gapless: true, crossfadeMs: 0, shuffleMode: 'random', autoContinue: false };
  const devices: OutputDevice[] = [
    { id: 'default', name: 'Динамики (Realtek Audio)', isDefault: true, exclusiveRates: [44100, 48000, 96000] },
    { id: 'k11', name: 'FiiO K11 R2R', isDefault: false, exclusiveRates: [44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000] },
  ];

  const st: PlayerState = {
    status: 'stopped', trackId: null, position: 0, positionAt: Date.now(), duration: 0, volume: 0.8, muted: false,
    shuffle: false, repeat: 'off', stopAfterCurrent: false, queue: [], context: null, lastError: null,
    lastErrorKind: null, lastErrorTrackId: null, lastErrorPath: null, loading: false, upNext: [],
    output: { deviceId: 'default', deviceName: 'Динамики (Realtek Audio)', mode: 'shared', sampleRate: 48000, bitDepth: 32, bitPerfect: false },
  };
  // Play order like the engine (player.rs): a permutation of context indices built once per
  // context / shuffle change (current track first; album shuffle = whole albums in album order,
  // from the current track on), `orderPos` = where the context stands, `fromQueue` = the current
  // track came from the queue (the context does not move). `upNext` walks it — a promise.
  let order: number[] = [], orderPos = 0, fromQueue = false;
  let queue: { key: number; track: TrackId }[] = [], nextQueueKey = 1;
  const entries = (ids: TrackId[]) => ids.map((track) => ({ track, key: nextQueueKey++ }));
  const shuffleArr = <T,>(a: T[]) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const buildOrder = () => {
    const c = st.context; if (!c) { order = []; orderPos = 0; return; }
    const n = c.trackIds.length, cur = Math.min(c.index, Math.max(0, n - 1));
    if (!st.shuffle || !n) { order = Array.from({ length: n }, (_, i) => i); orderPos = cur; return; }
    if (audio.shuffleMode === 'albums') {
      const groups = new Map<number, number[]>();
      c.trackIds.forEach((id, i) => { const a = byId.get(id)?.albumId ?? -1 - i; const g = groups.get(a); if (g) g.push(i); else groups.set(a, [i]); });
      const key = (i: number) => { const t = byId.get(c.trackIds[i]); return (t?.discNo ?? 0) * 1000 + (t?.trackNo ?? 0); };
      const albums = shuffleArr([...groups.values()].map((g) => g.sort((a, b) => key(a) - key(b) || a - b)));
      const k = albums.findIndex((g) => g.includes(cur)); if (k > 0) [albums[0], albums[k]] = [albums[k], albums[0]];
      order = albums.flat(); orderPos = order.indexOf(cur);
      return;
    }
    order = [cur, ...shuffleArr(Array.from({ length: n }, (_, i) => i).filter((i) => i !== cur))]; orderPos = 0;
  };
  /** [trackId, order position | -1 = queue entry] of what follows: the queue, then UP_NEXT_LEN context tracks. */
  const upNextWalk = (): [TrackId, number][] => {
    if (st.trackId == null) return [];
    const out: [TrackId, number][] = st.queue.slice(0, UP_NEXT_QUEUE_MAX).map((id) => [id, -1]), c = st.context;
    if (st.queue.length > UP_NEXT_QUEUE_MAX) return out;
    let p = orderPos;
    for (let k = 0; c && order.length && k < UP_NEXT_LEN; k++) {
      if (p + 1 < order.length) p++; else if (st.repeat === 'all') p = 0; else break;
      out.push([c.trackIds[order[p]], p]);
    }
    return out;
  };
  const upNext = () => upNextWalk().map(([id]) => id);
  const pos = () => (st.status === 'playing' ? st.position + (Date.now() - st.positionAt) / 1000 : st.position);
  const push = () => {
    st.queue = queue.map((e) => e.track); st.queueKeys = queue.map((e) => e.key);
    st.positionAt = Date.now(); st.upNext = upNext(); syncViz(); emit('player:state', structuredClone(st));
  };
  const load = (id: TrackId | null, play = true) => {
    // Like the real backend: a play counts when ≥ 50 % or ≥ 4 min was heard (not at track start).
    const prev = st.trackId ? byId.get(st.trackId) : undefined;
    if (prev) {
      const heard = pos();
      if (heard >= 240 || (prev.duration > 0 && heard >= prev.duration * 0.5)) {
        prev.playCount++; prev.lastPlayed = Date.now(); emit('library:patch', { tracks: [structuredClone(prev)] }); tools.onPlay(prev);
      }
    }
    st.trackId = id; st.position = 0; st.duration = id ? byId.get(id)!.duration : 0;
    st.status = id ? (play ? 'playing' : 'paused') : 'stopped';
    push();
  };
  const advance = (manual: boolean) => {
    if (!manual && st.stopAfterCurrent) { st.stopAfterCurrent = false; st.status = 'stopped'; st.position = 0; push(); return; }
    if (!manual && st.repeat === 'one' && st.trackId) { load(st.trackId); return; }
    if (queue.length) { fromQueue = true; load(queue.shift()!.track); return; }
    const c = st.context; if (!c || !c.trackIds.length) { load(null); return; }
    let p = orderPos + 1;
    if (p >= order.length && st.repeat !== 'all' && audio.autoContinue) {
      // «Автопродолжение похожими»: the context ran out → append similar tracks and go on (like the real backend: in the given order, also when shuffling).
      const more = fakeSimilar(lib.tracks, st.trackId ? [st.trackId] : c.trackIds.slice(-1), 20, c.trackIds);
      if (more.length) { const n0 = c.trackIds.length; c.trackIds.push(...more); order.push(...more.map((_, k) => n0 + k)); c.sourceName = radioName(c.sourceName); }
    }
    if (p >= order.length) { if (st.repeat === 'all') p = 0; else { st.status = 'stopped'; st.position = 0; push(); return; } }
    orderPos = p; fromQueue = false; c.index = order[p]; load(c.trackIds[order[p]]);
  };
  setInterval(() => { if (st.status === 'playing' && st.trackId && pos() >= st.duration) advance(false); }, 250);

  const gapIndex = (at: QueueGap) => {
    if (at === 'front') return 0;
    if (at === 'end') return queue.length;
    if ('before' in at) return queue.findIndex((e) => e.key === at.before);
    const i = queue.findIndex((e) => e.key === at.after);
    return i < 0 ? -1 : i + 1;
  };
  const editQueue = (edit: QueueEdit): QueueEditResult => {
    const unchanged = { kind: 'unchanged' } as const;
    let result: QueueEditResult = { kind: 'applied' };
    switch (edit.kind) {
      case 'insert': {
        if (!edit.ids.length) return unchanged;
        const anchor = gapIndex(edit.at), gap = anchor < 0 ? queue.length : anchor;
        queue = queue.slice(0, gap).concat(entries(edit.ids), queue.slice(gap));
        break;
      }
      case 'move': {
        const from = queue.findIndex((e) => e.key === edit.key), gap = gapIndex(edit.at);
        if (from < 0 || gap < 0 || gap === from || gap === from + 1) return unchanged;
        queue = moveToGap(queue, from, gap);
        break;
      }
      case 'play':
      case 'remove': {
        const i = queue.findIndex((e) => e.key === edit.key);
        if (i < 0) return unchanged;
        const [entry] = queue.splice(i, 1);
        if (edit.kind === 'play') { fromQueue = true; load(entry.track); return result; }
        break;
      }
      case 'setQueued': {
        const { track, seen } = edit;
        if (seen === null) {
          if (queue.some((e) => e.track === track)) return unchanged;
          queue.push(...entries([track]));
        } else {
          const remaining = queue.filter((e) => e.track !== track || e.key > seen);
          if (remaining.length === queue.length) return unchanged;
          queue = remaining;
        }
        break;
      }
      case 'clear':
        result = { kind: 'cleared', ids: queue.map((e) => e.track) };
        queue = [];
        break;
      case 'shuffle': {
        if (!queue.some((e) => e.track !== queue[0].track)) return unchanged;
        const before = queue.map((e) => e.key);
        queue = shuffledQueue(queue, (a, b) => a.track === b.track);
        result = { kind: 'shuffled', before, after: queue.map((e) => e.key) };
        break;
      }
      case 'undoShuffle': {
        const { before, after } = edit;
        if (before.length !== after.length || !after.every((key, i) => queue[i]?.key === key)) return unchanged;
        const prefix = new Map(queue.slice(0, after.length).map((e) => [e.key, e]));
        if (new Set(before).size !== prefix.size || !before.every((key) => prefix.has(key))) return unchanged;
        queue = before.map((key) => prefix.get(key)!).concat(queue.slice(after.length));
        break;
      }
    }
    st.position = pos(); push();
    return result;
  };

  // synthetic viz shaped like the real engine output (auto-gained bands ≈0.45 mean with beat-driven motion,
  // 50 ms RMS ≈0.6 that pumps on kicks, sample peak a few dB above): kick on beats, snare on 2/4, hats on 8ths.
  let vizOn = false;
  let stopViz: (() => void) | undefined;
  let pendingFrame: VizFrame | undefined;
  const viz = (now: number) => {
    const t = now / 1000, bpm = 124, beat = (t * bpm) / 60;
    const ph = beat % 1, bar = Math.floor(beat) % 4, eighth = (beat * 2) % 1;
    const kick = Math.exp(-ph * 7), snare = bar % 2 === 1 ? Math.exp(-ph * 9) : 0, hat = Math.exp(-eighth * 14);
    const gain = st.muted ? 0 : 1; const bands: number[] = [];
    for (let i = 0; i < 36; i++) {
      const f = i / 35, eqg = eq.enabled ? eq.bands[Math.min(9, Math.floor(f * 10))] / 40 : 0;
      const body = 0.3 + 0.12 * Math.sin(t * (0.7 + i * 0.05) + i * 0.9) * Math.sin(t * 0.31 + i);
      const hit = kick * Math.max(0, 1 - f * 3.2) * 0.62 + snare * Math.exp(-((f - 0.5) ** 2) / 0.03) * 0.5 + hat * Math.max(0, f - 0.62) * 1.25;
      const band = Math.max(0, Math.min(1, (body + hit + eqg + (Math.random() - 0.5) * 0.16) * gain));
      bands.push(Math.round(band * 1000) / 1000);
    }
    const env = 0.5 + 0.18 * kick + 0.08 * snare + 0.04 * Math.sin(t * 0.4);
    const vol = gain * (0.55 + 0.45 * st.volume);
    const l = Math.min(1, (env + (Math.random() - 0.5) * 0.06) * vol), r = Math.min(1, (env + 0.02 * Math.sin(t * 3.1) + (Math.random() - 0.5) * 0.06) * vol);
    const frame: VizFrame = { heardAtMs: Math.round(now), bands, peakL: Math.min(1, l + 0.16 + 0.12 * kick), peakR: Math.min(1, r + 0.16 + 0.12 * kick), rmsL: l, rmsR: r };
    if (pendingFrame) {
      const first = pendingFrame;
      pendingFrame = undefined;
      emit('player:viz', first);
      emit('player:viz', frame);
    } else {
      pendingFrame = frame;
    }
  };
  function syncViz() {
    if (vizOn && st.status === 'playing') {
      stopViz ??= addTick(viz);
    } else {
      stopViz?.();
      stopViz = undefined;
      const tail = pendingFrame;
      pendingFrame = undefined;
      if (tail) emit('player:viz', tail);
    }
  }

  const ok = async () => { };
  const spectraTotal = full.tracks.length;
  // idle = everything analysed: the overall pair (done / total) covers all tracks, like the real backend
  let analyze: AnalyzeProgress = { running: false, done: spectraTotal, total: spectraTotal, currentAlbum: null, phase: 'idle', spectraDone: spectraTotal, spectraTotal, curves: full.albums.length, loudnessDone: 120, loudnessTotal: 120 };
  let autoEq: AutoEqSettings = { mode: 'off', strength: 0.6 };
  const eqOverrides = new Map<number, AutoEqOverride>();
  const scan = async () => {
    if (!lib.roots.length) return;
    const total = full.tracks.length;
    for (let d = 0; d <= total; d += Math.ceil(total / 20)) { emit('library:scan', { phase: 'reading', done: d, total, currentPath: full.tracks[Math.min(d, total - 1)].path }); await new Promise((r) => setTimeout(r, 60)); }
    if (!lib.tracks.length) { lib.tracks = full.tracks; lib.albums = full.albums; emit('library:changed', structuredClone(lib)); }
    emit('library:scan', { phase: 'done', done: total, total, currentPath: null });
  };
  const plChanged = () => emit('playlists:changed', structuredClone(playlists));
  // history / stats, duplicates, missing files, smart playlists (mockTools.ts)
  const tools = createMockTools({ lib, emit, getPlaylists: () => playlists, setPlaylists: (next) => { playlists = next; plChanged(); } });
  let uiState: unknown = null;
  try { uiState = JSON.parse(localStorage.getItem('riff-ui') ?? 'null'); } catch { /* ignore */ }

  return {
    kind: 'mock',
    getLibrary: async () => structuredClone(lib),
    // Like the real backend: changing roots restarts the watcher and starts an incremental scan.
    setLibraryRoots: async (roots) => { lib.roots = roots; void scan(); },
    rescan: async () => scan(),
    importPaths: async () => [],
    getTrackDetails: async (id) => { const t = byId.get(id)!; return { track: t, tags: { ARTIST: [t.artist], TITLE: [t.title], ALBUM: [t.album], DATE: [String(t.year ?? '')] }, fileSize: 31_457_280, modifiedAt: Date.now() }; },
    setLoved: async (id, loved) => { const t = byId.get(id)!; t.loved = loved; emit('library:patch', { tracks: [structuredClone(t)] }); },
    setCustomCovers: ok,
    analyzeLoudness: async () => {
      // 120 tracks pending (one counter for the whole pass), then the short curve pass
      const pending = 120, total = spectraTotal, base = Math.max(0, total - pending);
      for (let d = 0; d <= pending; d += 12) {
        const on = d < pending;
        analyze = { ...analyze, running: on, done: base + Math.round((total - base) * (d / pending)), total, phase: on ? 'tracks' : 'idle', spectraDone: base + Math.round((total - base) * (d / pending)), loudnessDone: d, loudnessTotal: pending, currentAlbum: on ? 'Linkin Park — Hybrid Theory' : null };
        if (!on) { emit('library:analyze', { ...analyze, running: true, phase: 'curves' }); await new Promise((r) => setTimeout(r, 300)); }
        emit('library:analyze', analyze); await new Promise((r) => setTimeout(r, 150));
      }
    },
    getAnalyzeProgress: async () => analyze,
    getAlbumAutoEq: async (albumId) => mockAlbumAutoEq(albumId, lib.albums.find((a) => a.id === albumId)?.trackIds.length ?? 0, eqOverrides.get(albumId) ?? null, autoEq.strength),
    setAlbumAutoEqOverride: async (albumId, value) => { if (value) eqOverrides.set(albumId, value); else eqOverrides.delete(albumId); },
    setTrackAutoEqOverride: ok,
    setAutoEqSettings: async (s) => { autoEq = { ...s }; },
    recomputeAutoEq: async (fullPass) => {
      analyze = { ...analyze, running: true, phase: 'curves' }; emit('library:analyze', analyze);
      await new Promise((r) => setTimeout(r, fullPass ? 900 : 250));
      analyze = { ...analyze, running: false, phase: 'idle', curves: lib.albums.length }; emit('library:analyze', analyze);
    },
    coverUrl: mockCoverUrl, // '' unless ?covers=1 (mockCovers.ts)
    getWaveform: async (id) => { const r = rng(id * 977); let v = 0.5; return Array.from({ length: 800 }, (_, i) => { v += (r() - 0.5) * 0.35; v = Math.max(0.15, Math.min(1, v)); return Math.min(1, v * (0.55 + 0.45 * Math.sin(i / 60) ** 2)); }); },

    getPlaylists: async () => structuredClone(playlists),
    createPlaylist: async (name, trackIds) => { const p: Playlist = { id: 'p-' + Math.random().toString(36).slice(2, 9), name, kind: 'normal', trackIds }; playlists.push(p); plChanged(); return p; },
    renamePlaylist: async (id, name) => { const p = playlists.find((x) => x.id === id); if (p) p.name = name; plChanged(); },
    deletePlaylist: async (id) => { playlists = playlists.filter((x) => x.id !== id); plChanged(); },
    setPlaylistTracks: async (id, ids) => { const p = playlists.find((x) => x.id === id); if (p) p.trackIds = [...ids]; plChanged(); },
    setPlaylistOrder: async (ids) => { playlists.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)); plChanged(); },
    setPlaylistEqPreset: async (id, preset) => { const p = playlists.find((x) => x.id === id); if (p) p.eqPreset = preset ?? undefined; plChanged(); },
    importPlaylistFiles: async () => [],
    exportPlaylist: async (_id, path) => path,
    ...tools,

    getPlayerState: async () => ({ ...structuredClone(st), position: pos(), positionAt: Date.now() }),
    playContext: async (ctx: PlayContext) => { st.context = structuredClone(ctx); fromQueue = false; buildOrder(); load(ctx.trackIds[ctx.index] ?? null); },
    togglePlay: async () => { if (st.status === 'playing') { st.position = pos(); st.status = 'paused'; push(); } else if (st.trackId) { st.status = 'playing'; push(); } else advance(true); },
    play: async () => { if (st.trackId) { st.status = 'playing'; push(); } },
    pause: async () => { st.position = pos(); st.status = 'paused'; push(); },
    stop: async () => { st.status = 'stopped'; st.position = 0; push(); },
    next: async () => advance(true),
    playUpNext: async (index, trackId) => {
      const e = upNextWalk()[index]; if (!e || e[0] !== trackId) return; // the list moved on
      const [id, p] = e, c = st.context;
      if (p < 0) { queue.splice(index, 1); fromQueue = true; load(id); return; }
      if (!c) return;
      orderPos = p; fromQueue = false; c.index = order[p]; load(id);
    },
    prev: async () => {
      // like the engine: a queued track goes back to where the context stands
      const c = st.context;
      const p = fromQueue ? orderPos : orderPos > 0 ? orderPos - 1 : st.repeat === 'all' ? order.length - 1 : -1;
      if (pos() > 3 || !c || p < 0 || p >= order.length) { st.position = 0; push(); return; }
      orderPos = p; fromQueue = false; c.index = order[p]; load(c.trackIds[order[p]]);
    },
    seek: async (s) => { st.position = Math.max(0, Math.min(st.duration, s)); push(); },
    setVolume: async (v) => { st.position = pos(); st.volume = Math.max(0, Math.min(1, v)); push(); },
    setMuted: async (m) => { st.position = pos(); st.muted = m; push(); },
    setShuffle: async (on) => { st.position = pos(); if (st.shuffle !== on) { st.shuffle = on; buildOrder(); } push(); },
    setRepeat: async (m) => { st.position = pos(); st.repeat = m; push(); },
    setStopAfterCurrent: async (on) => { st.position = pos(); st.stopAfterCurrent = on; push(); },
    setQueue: async (ids) => { st.position = pos(); queue = entries(ids); push(); },
    editQueue: async (edit) => editQueue(edit),
    playNext: async (ids) => { editQueue({ kind: 'insert', at: 'front', ids }); },
    enqueue: async (ids) => { editQueue({ kind: 'insert', at: 'end', ids }); },

    getEq: async () => structuredClone(eq),
    setEq: async (e) => { eq = structuredClone(e); },
    getAudioSettings: async () => structuredClone(audio),
    setAudioSettings: async (s) => {
      const reorder = st.shuffle && s.shuffleMode !== audio.shuffleMode;
      audio = structuredClone(s);
      if (reorder) buildOrder(); // new shuffle flavour: re-order what is left (the current track stays)
      const d = devices.find((x) => x.id === (s.deviceId ?? 'default')) ?? devices[0];
      st.output = { deviceId: d.id, deviceName: d.name, mode: s.mode, sampleRate: s.mode === 'exclusive' && st.trackId ? byId.get(st.trackId)!.sampleRate : 48000, bitDepth: s.mode === 'exclusive' ? 24 : 32, bitPerfect: s.mode === 'exclusive' && !eq.enabled && s.replayGain === 'off' };
      st.position = pos(); push();
    },
    listOutputDevices: async () => structuredClone(devices),
    setVizEnabled: async (on) => { vizOn = on; syncViz(); },
    similarTracks: async (seedIds, n, exclude) => fakeSimilar(lib.tracks, seedIds, n, exclude),

    getHeadphoneSettings: async () => structuredClone(hp),
    setHeadphoneSettings: async (s) => { hp = structuredClone(s); if (st.output && (hpActive() || hp.crossfeed !== 'off')) st.output.bitPerfect = false; },
    setHeadphoneBypass: async (on) => { hpBypass = on; },
    searchHeadphoneProfiles: async (query) => {
      await new Promise((r) => setTimeout(r, 120));
      const toks = query.toLowerCase().replace(/ом|ω/g, 'ohm').split(/\s+/).filter(Boolean);
      if (!toks.length) return [];
      const hit = (s: string) => { const h = s.toLowerCase(), t = h.replace(/\s+/g, ''); return toks.every((k) => h.includes(k) || t.includes(k)); };
      const bundled = hit(`${MOCK_DT770.name} oratory1990`) ? [{ id: MOCK_DT770.id, name: MOCK_DT770.name, source: 'oratory1990 · встроенный', rig: null, form: 'over-ear', cached: true }] : [];
      return [...bundled, ...MOCK_INDEX.filter((e) => hit(`${e.name} ${e.source}`)).map((e) => ({ ...e, cached: downloaded.has(e.id) }))];
    },
    downloadHeadphoneProfile: async (id) => {
      if (id.startsWith('bundled:')) return structuredClone(MOCK_DT770);
      await new Promise((r) => setTimeout(r, downloaded.has(id) ? 20 : 400));
      downloaded.add(id);
      return fakeProfile(id);
    },
    importHeadphoneProfile: async () => ({
      id: 'file:C:\\EQ\\My Headphones ParametricEQ.txt', name: 'My Headphones', source: 'файл', curve: null,
      eq: { preampDb: -3.2, filters: [{ kind: 'lowShelf', freqHz: 105, q: 0.7, gainDb: 3.0 }, { kind: 'peaking', freqHz: 2500, q: 2, gainDb: -3.2 }, { kind: 'highShelf', freqHz: 10000, q: 0.7, gainDb: -2 }] },
    }),

    loadUiState: async () => uiState,
    saveUiState: async (s) => { try { localStorage.setItem('riff-ui', JSON.stringify(s)); } catch { /* ignore */ } },
    revealInExplorer: ok,
    setWindowChrome: ok,
    setMiniMode: ok,
    pickFolder: async () => 'E:\\music',
    ...createMockSystem(emit),
    ...createMockRecovery(emit),
    ...createMockSleep(emit, {
      state: () => st,
      pause: async () => { if (st.status === 'playing') { st.position = pos(); st.status = 'paused'; push(); } },
      setVolume: async (v) => { st.position = pos(); st.volume = Math.max(0, Math.min(1, v)); push(); },
    }),

    on: (event, cb) => {
      let set = listeners.get(event); if (!set) listeners.set(event, (set = new Set()));
      set.add(cb as Listener); return () => set!.delete(cb as Listener);
    },
  };
}
