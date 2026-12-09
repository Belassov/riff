// Headphone correction: on/off and the Ctrl+B A/B bypass change what the engine reports (bit-perfect).
import { test } from '../lib/test.mjs';

const output = (riff) => riff.eval(() => window.__riffTest.usePlayer.getState().output);
const hp = (riff) => riff.eval(() => { const s = window.__riffTest.useHeadphones.getState(); return { enabled: !!s.s?.enabled, profile: s.s?.profile?.name ?? null, bypass: s.bypass }; });
const toasts = (riff) => riff.eval(() => window.__riffTest.useUi.getState().toasts.map((t) => t.text));

test('headphone correction: toggle and Ctrl+B (A/B) flip bit-perfect', async ({ riff, page, assert, note }) => {
  // A signal path with nothing else in it: EQ off, ReplayGain off, Auto-EQ off, volume 100 %, playing.
  await riff.eval(async () => {
    const { api, useSettings, usePlaylists, useEq, actions } = window.__riffTest;
    useSettings.getState().set({ autoEqMode: 'off', view: 'playlist' }); // the copied live settings may open the library view (no .tt-scroll)
    useEq.getState().set({ enabled: false });
    await api.setAudioSettings({ ...(await api.getAudioSettings()), mode: 'exclusive', replayGain: 'off' });
    await api.setVolume(1);
    await api.setMuted(false);
    const pl = usePlaylists.getState().list.find((p) => p.kind === 'normal' && p.trackIds.length >= 3);
    await actions.playTracks(pl.trackIds, 0, pl.id, pl.name);
  });
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().status === 'playing', { timeout: 10_000 });
  await riff.eval(() => window.__riffTest.useHeadphones.getState().load());
  // crossfeed is another DSP stage: the copied live data may have it on — switch it off explicitly
  await riff.command('headphones.crossfeed.off');
  await riff.poll(() => riff.eval(() => window.__riffTest.api.getHeadphoneSettings()), (s) => s.crossfeed === 'off', { what: 'crossfeed off' });
  let st = await hp(riff);
  note('profile', st.profile ?? 'none');
  assert.ok(st.profile, 'a headphone profile is selected (bundled DT 770 PRO by default)');
  if (st.enabled) { await riff.command('headphones.toggle'); await riff.poll(() => hp(riff), (s) => !s.enabled, { what: 'correction off' }); }

  // correction off → bit-perfect
  const clean = await riff.poll(() => output(riff), (o) => o?.bitPerfect === true, { what: 'bit-perfect with every DSP stage off' });
  assert.equal(clean.deviceName, 'Null output');

  // Ctrl+B while the correction is off only explains itself
  await page.locator('.tt-scroll').focus();
  await riff.press('Ctrl+B');
  await riff.poll(() => toasts(riff), (t) => t.includes('Коррекция наушников выключена'), { what: 'toast «Коррекция наушников выключена»' });
  assert.equal((await hp(riff)).bypass, false);

  // on → not bit-perfect any more
  await riff.command('headphones.toggle');
  await riff.poll(() => hp(riff), (s) => s.enabled, { what: 'correction on' });
  await riff.poll(() => output(riff), (o) => o?.bitPerfect === false, { what: 'not bit-perfect with the correction on' });
  assert.equal((await riff.eval(() => window.__riffTest.api.getHeadphoneSettings())).enabled, true, 'backend settings say enabled');

  // Ctrl+B = A/B: bypass → bit-perfect again; Ctrl+B again → correction back
  await riff.press('Ctrl+B');
  await riff.poll(() => hp(riff), (s) => s.bypass, { what: 'A/B bypass on' });
  await riff.poll(() => output(riff), (o) => o?.bitPerfect === true, { what: 'bit-perfect while bypassed' });
  await riff.poll(() => toasts(riff), (t) => t.includes('A/B: без коррекции'), { what: 'toast «A/B: без коррекции»' });
  await riff.press('Ctrl+B');
  await riff.poll(() => hp(riff), (s) => !s.bypass, { what: 'A/B bypass off' });
  await riff.poll(() => output(riff), (o) => o?.bitPerfect === false, { what: 'correction audible again' });

  // off again → bit-perfect
  await riff.command('headphones.toggle');
  await riff.poll(() => output(riff), (o) => o?.bitPerfect === true, { what: 'bit-perfect after switching the correction off' });
  await riff.eval(() => window.__riffTest.api.pause());
});
