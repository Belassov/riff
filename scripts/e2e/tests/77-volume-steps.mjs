// Volume steps (docs/audit/round5-code.md M1, L1, L3): quick ↑ / ↓ and wheel notches in fullscreen add up even
// though the engine sends volume states at most every 50 ms; a step while muted keeps the mute and says so; Esc in
// a narrow fullscreen closes the volume popover first; «Далее» says when playback stops after this track.
import { test } from '../lib/test.mjs';

const vol = (riff) => riff.eval(() => { const s = window.__riffTest.usePlayer.getState(); return { volume: s.volume, muted: s.muted }; });
const osd = (riff) => riff.eval(() => document.querySelector('.npf-osd')?.textContent ?? '');
const setVolume = async (riff, v) => {
  await riff.eval((x) => window.__riffTest.api.setVolume(x), v);
  await riff.poll(() => vol(riff), (s) => Math.abs(s.volume - v) < 0.001, { what: `volume ${v}` });
};
/** Wheel notches over the fullscreen backdrop (synthetic events on the view root, as many as asked, at once). */
const wheel = (riff, deltaY, n) => riff.eval(([d, k]) => {
  const el = document.querySelector('.npf-stage');
  for (let i = 0; i < k; i++) el.dispatchEvent(new WheelEvent('wheel', { deltaY: d, deltaMode: 0, bubbles: true, cancelable: true }));
}, [deltaY, n]);

test('setup: something plays, fullscreen open', async ({ riff }) => {
  await riff.eval(async () => {
    const { api, usePlaylists, actions } = window.__riffTest;
    await api.setMuted(false);
    await api.setStopAfterCurrent(false);
    await api.setRepeat('off');
    const pl = usePlaylists.getState().list.find((p) => p.kind === 'normal' && p.trackIds.length >= 10);
    await actions.playTracks(pl.trackIds, 0, pl.id, pl.name);
  });
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().status === 'playing', { timeout: 15_000 });
  await riff.command('view.nowPlaying');
  await riff.waitFor(() => !!document.querySelector('.npf'));
});

test('4 × ↑ 15 ms apart: 50 % → 70 %, the readout agrees', async ({ riff, page, assert }) => {
  await setVolume(riff, 0.5);
  for (let i = 0; i < 4; i++) { await page.keyboard.press('ArrowUp'); await riff.sleep(15); }
  const s = await riff.poll(() => vol(riff), (v) => Math.abs(v.volume - 0.7) < 0.001, { what: 'volume 70 %', timeout: 2000 });
  assert.equal(Math.round(s.volume * 100), 70);
  assert.match(await osd(riff), /70\s?%/, 'the OSD shows the value the engine got');
  for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowDown'); // no pause at all
  await riff.poll(() => vol(riff), (v) => Math.abs(v.volume - 0.4) < 0.001, { what: 'volume 40 %', timeout: 2000 });
});

test('wheel: 4 notches at once = 4 steps; touchpad slices add up', async ({ riff }) => {
  await setVolume(riff, 0.5);
  await wheel(riff, -100, 4);
  await riff.poll(() => vol(riff), (v) => Math.abs(v.volume - 0.7) < 0.001, { what: 'volume 70 % after 4 notches', timeout: 2000 });
  await wheel(riff, 10, 30); // 300 units of touchpad = 3 steps, not 30
  await riff.poll(() => vol(riff), (v) => Math.abs(v.volume - 0.55) < 0.001, { what: 'volume 55 % after a touchpad swipe', timeout: 2000 });
});

test('a step while muted: the level moves, mute stays, the readout says «без звука»', async ({ riff, page, assert }) => {
  await setVolume(riff, 0.5);
  await riff.eval(() => window.__riffTest.api.setMuted(true));
  await riff.poll(() => vol(riff), (v) => v.muted, { what: 'muted' });
  await page.keyboard.press('ArrowUp');
  const s = await riff.poll(() => vol(riff), (v) => Math.abs(v.volume - 0.55) < 0.001, { what: 'volume 55 %', timeout: 2000 });
  assert.ok(s.muted, 'still muted (like the transport slider)');
  assert.match(await osd(riff), /без звука/, 'the OSD says muted');
  await riff.eval(() => window.__riffTest.api.setMuted(false));
});

test('«Далее» with «стоп после текущего»: a note instead of the next track', async ({ riff, assert }) => {
  await riff.eval(() => window.__riffTest.api.setStopAfterCurrent(true));
  const text = await riff.poll(() => riff.eval(() => document.querySelector('.npf-next')?.textContent ?? ''), (t) => /останов/i.test(t), { what: 'the stop-after note' });
  assert.equal(await riff.eval(() => document.querySelectorAll('.npf-next-row:not(.npf-next-note)').length), 0, `no upcoming rows: ${text}`);
  await riff.eval(() => window.__riffTest.api.setStopAfterCurrent(false));
  await riff.waitFor(() => document.querySelectorAll('.npf-next-row:not(.npf-next-note)').length > 0);
});

test('narrow fullscreen: Esc closes the volume popover first, the second Esc the view', async ({ riff, page, assert }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 600, height: 640, deviceScaleFactor: 0, mobile: false });
  try {
    await riff.waitFor(() => window.innerWidth === 600 && !!document.querySelector('.npf .tr-vol-compact'));
    await riff.click('.npf .tr-vol-compact .tr-mute');
    await riff.waitFor(() => !!document.querySelector('.tr-vol-pop'));
    await riff.screenshot('shots/npf-narrow-volume');
    await page.keyboard.press('Escape');
    await riff.waitFor(() => !document.querySelector('.tr-vol-pop'));
    assert.ok(await riff.eval(() => !!document.querySelector('.npf')), 'fullscreen is still open');
    await page.keyboard.press('Escape');
    await riff.waitFor(() => !document.querySelector('.npf'));
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await cdp.detach().catch(() => {});
  }
});
