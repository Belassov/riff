// Round 6 perf (docs/audit/round6-perf.md ★1–★4): a window hidden to the tray stops rendering (WebView2 told through
// SetIsVisible → `document.hidden`, no rAF, no viz stream) and still pauses on the sleep timer, which now runs in the
// backend; the viz stream goes quiet while paused; the «now playing» bars are not a CSS animation any more.
// The hidden test window is not "in the tray" (it renders for CDP): `test_window` drives the real hide-to-tray path.
import { launchOptions, test } from '../lib/test.mjs';

// Playwright's default focus emulation would keep the page «visible» whatever WebView2 is told (lib/riff.mjs)
launchOptions({ realVisibility: true });

const tray = (riff, action) => riff.eval((a) => window.__TAURI_INTERNALS__.invoke('test_window', { action: a }), action);
/** Counters for viz events and the page's own animation frames since the last `reset`. */
const counts = (riff) => riff.eval(() => ({ viz: window.__hid.viz, frames: window.__hid.frames, vis: document.visibilityState }));
const reset = (riff) => riff.eval(() => { window.__hid.viz = 0; window.__hid.frames = 0; });
const player = (riff) => riff.eval(() => { const s = window.__riffTest.usePlayer.getState(); return { status: s.status, volume: s.volume }; });

test('setup: right panel with the spectrum, something plays', async ({ riff }) => {
  await riff.eval(async () => {
    const { api, usePlaylists, useSettings, actions } = window.__riffTest;
    const H = window.__hid = { viz: 0, frames: 0, sleep: [] };
    api.on('player:viz', () => { H.viz++; });
    api.on('sleep:state', (s) => { H.sleep.push(s.ended); });
    const loop = () => { H.frames++; requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
    const s = useSettings.getState();
    useSettings.setState({ panels: { ...s.panels, right: true, viz: true } });
    await api.setMuted(false);
    await api.setVolume(0.5);
    const pl = usePlaylists.getState().list.find((p) => p.kind === 'normal' && p.trackIds.length >= 10);
    await actions.playTracks(pl.trackIds, 0, pl.id, pl.name);
  });
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().status === 'playing', { timeout: 15_000 });
  await riff.poll(() => counts(riff), (c) => c.viz > 20 && c.frames > 20, { what: 'viz events and frames while visible', timeout: 10_000 });
});

test('hidden to the tray: document hidden, no frames, no viz stream; shown again: all back', async ({ riff, assert }) => {
  assert.ok(['unknown', 'visible'].includes(await tray(riff, 'state')), 'nothing hidden yet');
  assert.equal(await tray(riff, 'tray'), 'tray');
  await riff.poll(() => counts(riff), (c) => c.vis === 'hidden', { what: 'document.visibilityState = hidden' });
  await riff.sleep(600); // a frame / viz event in flight, the stream being switched off
  await reset(riff);
  await riff.sleep(1500);
  const c = await counts(riff);
  assert.equal(c.frames, 0, 'no animation frames while hidden');
  assert.equal(c.viz, 0, 'no viz events while hidden');
  assert.equal((await player(riff)).status, 'playing', 'still playing');
  assert.equal(await tray(riff, 'show'), 'visible');
  await riff.poll(() => counts(riff), (x) => x.vis === 'visible' && x.frames > 10 && x.viz > 10, { what: 'frames + viz again after show', timeout: 10_000 });
});

test('sleep timer runs in the backend: hidden window, the fade and the pause on time, volume restored', async ({ riff, assert }) => {
  await tray(riff, 'tray');
  await riff.poll(() => counts(riff), (c) => c.vis === 'hidden', { what: 'hidden' });
  const t0 = Date.now();
  const st = await riff.eval(() => window.__riffTest.api.sleepStart(0.05)); // 3 s: the fade starts at once
  assert.ok(st.endsAt > t0 && st.endsAt - t0 < 4000, `endsAt ${st.endsAt - t0} ms from now`);
  await riff.poll(() => player(riff), (p) => p.volume < 0.2, { what: 'the fade lowers the volume', timeout: 3000 });
  await riff.poll(() => player(riff), (p) => p.status === 'paused', { what: 'paused by the sleep timer', timeout: 8000 });
  const late = Date.now() - st.endsAt;
  assert.ok(late < 1500, `paused ${late} ms after the end`);
  await riff.poll(() => player(riff), (p) => Math.abs(p.volume - 0.5) < 0.001, { what: 'volume back to 50 %', timeout: 3000 });
  await riff.poll(() => riff.eval(() => window.__hid.sleep.slice(-1)[0]), (e) => e === 'stopped', { what: '«stopped» event' });
  assert.equal(await riff.eval(() => window.__riffTest.api.getSleepTimer().then((s) => s.endsAt)), null);
  await tray(riff, 'show');
});

test('sleep timer: moving the volume during the fade cancels it; cancel puts the volume back', async ({ riff, assert }) => {
  await riff.eval(() => window.__riffTest.api.play());
  await riff.poll(() => player(riff), (p) => p.status === 'playing', { what: 'playing' });
  await riff.eval(() => window.__riffTest.api.sleepStart(0.25)); // 15 s: inside the fade at once
  await riff.poll(() => player(riff), (p) => p.volume < 0.45, { what: 'fading', timeout: 3000 });
  await riff.eval(() => window.__riffTest.api.setVolume(0.8)); // «I'm awake»
  await riff.poll(() => riff.eval(() => window.__hid.sleep.slice(-1)[0]), (e) => e === 'cancelled', { what: '«cancelled» event', timeout: 3000 });
  await riff.sleep(600);
  const p = await player(riff);
  assert.equal(p.status, 'playing');
  assert.ok(Math.abs(p.volume - 0.8) < 0.001, `the user's volume stays (${p.volume})`);
  // cancel during a fade → the volume from before it
  await riff.eval(() => window.__riffTest.api.sleepStart(0.25));
  await riff.poll(() => player(riff), (x) => x.volume < 0.75, { what: 'fading again', timeout: 3000 });
  await riff.eval(() => window.__riffTest.api.sleepCancel());
  await riff.poll(() => player(riff), (x) => Math.abs(x.volume - 0.8) < 0.001, { what: 'volume back after cancel', timeout: 3000 });
  assert.equal(await riff.eval(() => window.__riffTest.api.getSleepTimer().then((s) => s.endsAt)), null);
  await riff.eval(() => window.__riffTest.api.setVolume(0.5));
});

test('viz stream goes quiet while paused, comes back with play', async ({ riff, assert }) => {
  await riff.poll(() => player(riff), (p) => p.status === 'playing', { what: 'playing' });
  await riff.poll(() => counts(riff), (c) => c.viz > 10, { what: 'viz while playing', timeout: 5000 });
  await riff.eval(() => window.__riffTest.api.pause());
  await riff.sleep(1200); // ½ s of decay frames + slack
  await reset(riff);
  await riff.sleep(1500);
  assert.equal((await counts(riff)).viz, 0, 'no viz events while paused');
  await reset(riff);
  await riff.eval(() => window.__riffTest.api.play());
  await riff.poll(() => counts(riff), (c) => c.viz > 10, { what: 'viz again after play', timeout: 5000 });
});

test('«now playing» bars: no CSS animation, they move from the 12 fps driver', async ({ riff, page, assert }) => {
  await riff.poll(() => riff.eval(() => document.querySelectorAll('.bars i').length), (n) => n >= 3, { what: 'a playing indicator' });
  const sample = () => riff.eval(() => [...document.querySelectorAll('.bars:not(.paused) i')].map((i) => i.style.transform).join());
  const anims = await riff.eval(() => [...document.querySelectorAll('.bars i')].reduce((n, i) => n + i.getAnimations().length, 0));
  assert.equal(anims, 0, 'no CSS / Web animations on the bars');
  // this file runs without Playwright's default emulation, so the system's «reduce motion» would apply: set both ways
  const cdp = await page.context().newCDPSession(page);
  const reduce = (v) => cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: v }] });
  try {
    await reduce('no-preference');
    const a = await sample();
    await riff.sleep(400);
    assert.notEqual(await sample(), a, 'the bars moved');
    await reduce('reduce');
    await riff.sleep(200);
    const b = await sample();
    const parts = b.split(',');
    assert.ok(parts.length >= 3 && parts.every((x, i) => x === ['scaleY(0.55)', 'scaleY(1)', 'scaleY(0.75)'][i % 3]), `reduce motion: a static mark (${b})`);
    await riff.sleep(300);
    assert.equal(await sample(), b, 'and it stays');
  } finally {
    await cdp.detach();
  }
});
