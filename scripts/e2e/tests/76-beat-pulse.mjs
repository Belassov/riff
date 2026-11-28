// Beat pulse end to end: the engine streams onset strength with every viz frame, the shared detector
// (features/transport/beat.ts) sees every frame and finds beats in time, the waveform pulses.
import { test } from '../lib/test.mjs';

test('viz frames carry onsets; the shared beat state finds the beat and the waveform pulses', async ({ riff, page, assert, note }) => {
  // a rhythmic track from the live library copy (hip-hop / electronic / rock), else any track ≥ 60 s
  const id = await riff.eval(() => {
    const ts = [...window.__riffTest.useLibrary.getState().tracks.values()];
    const want = ['02 - DNA.flac', 'Omen.flac', 'Dreams.flac'];
    for (const w of want) { const t = ts.find((x) => x.path.endsWith(w)); if (t) return t.id; }
    return ts.find((x) => x.duration > 60)?.id ?? null;
  });
  assert.ok(id != null, 'a track to play');
  await riff.eval(() => window.__riffTest.useSettings.setState({ wavePulse: 'strong', animations: true }));
  await riff.eval((i) => window.__riffTest.api.playContext({ sourceId: 'search', sourceName: 'e2e', trackIds: [i], index: 0 }), id);
  await riff.waitFor(() => { const s = window.__riffTest.usePlayer.getState(); return s.status === 'playing' && !s.loading; }, { timeout: 20_000 });
  await riff.eval(() => window.__riffTest.api.seek(30));
  await riff.sleep(1000);
  const r = await riff.eval(() => new Promise((done) => {
    const rec = { frames: 0, withOnset: 0, maxGap: 0, beats: 0, envMax: 0, kickMax: 0, kickFrames: 0, kickFalls: [], ticks: 0, levelMax: 0, levelJump: 0, last: 0 };
    const prevLv = new Float32Array(36);
    const un = window.__riffTest.api.on('player:viz', (f) => {
      const now = performance.now();
      if (rec.last) rec.maxGap = Math.max(rec.maxGap, now - rec.last);
      rec.last = now; rec.frames++;
      if (typeof f.onset === 'number' && Number.isFinite(f.onset)) rec.withOnset++;
    });
    let b0 = -1;
    let prevKick = 0, riseAt = 0;
    const t0 = performance.now();
    const tick = (now) => {
      const b = window.riffBeat.beatState(now);
      if (b0 < 0) b0 = b.beats;
      rec.beats = b.beats - b0; rec.envMax = Math.max(rec.envMax, b.env);
      rec.ticks++; rec.kickMax = Math.max(rec.kickMax, b.kick); if (b.kick > 0) rec.kickFrames++;
      // how long one kick stays up: from its rise (a beat) to zero, unless the next beat comes first
      if (b.kick > prevKick) riseAt = now; else if (prevKick > 0 && b.kick === 0) rec.kickFalls.push(now - riseAt);
      prevKick = b.kick;
      rec.levelMax = Math.max(rec.levelMax, b.level);
      // the fast band levels follow the music like the spectrum bars: biggest one-frame rise of any band
      for (let i = 0; i < 36; i++) { if (rec.ticks > 1) rec.levelJump = Math.max(rec.levelJump, b.levels[i] - prevLv[i]); prevLv[i] = b.levels[i]; }
      if (now - t0 < 6000) requestAnimationFrame(tick); else { un(); done(rec); }
    };
    requestAnimationFrame(tick);
  }));
  note('6 s of playback', { ...r, kickFalls: r.kickFalls.length });
  assert.ok(r.frames > 300, `viz frames at ~60 Hz (${r.frames} in 6 s)`);
  assert.equal(r.withOnset, r.frames, 'every frame carries the engine onset strength');
  assert.ok(r.maxGap < 120, `no long gaps in the viz stream (max ${r.maxGap.toFixed(0)} ms)`);
  // 6 s of music with a beat: 0.8–5 pulses per second
  assert.ok(r.beats >= 5 && r.beats <= 30, `beats: ${r.beats}`);
  assert.ok(r.envMax > 0.4, `the envelope rose on beats (max ${r.envMax.toFixed(2)})`);
  // the kick is short: full strength on the beat, gone in ≈0.15 s → up on well under half of the frames
  assert.ok(r.kickMax > 0.4, `the kick rose on beats (max ${r.kickMax.toFixed(2)})`);
  // (a share of frames depends on the tempo — a fast track with 3–4 beats a second keeps it up half the time)
  const falls = r.kickFalls.slice().sort((a, b) => a - b);
  const fall = falls.length ? falls[falls.length >> 1] : Infinity;
  assert.ok(falls.length >= 3 && fall < 260, `the kick is short (median ${fall.toFixed(0)} ms from a beat to zero, ${falls.length} falls)`);
  assert.ok(r.kickFrames < 0.85 * r.ticks, `the kick is not up all the time (${r.kickFrames} of ${r.ticks} frames)`);
  assert.ok(r.levelMax > 0.2, `fast band levels present (max mean ${r.levelMax.toFixed(2)})`);
  assert.ok(r.levelJump > 0.1, `fast band levels snap up (max one-frame rise ${r.levelJump.toFixed(2)})`);
  // the waveform repaints with the pulse while playing
  const shot = () => riff.eval(() => document.querySelector('.tr-wave .wf-canvas').toDataURL());
  // (a few looks over ≈0.6 s: on a loaded machine one 120 ms window can fall between two repaints / into a quiet bar)
  const a = await shot();
  let repainted = false;
  for (let i = 0; i < 5 && !repainted; i++) { await riff.sleep(120); repainted = (await shot()) !== a; }
  assert.ok(repainted, 'waveform canvas repaints');
  const box = await page.locator('.tr-wave').boundingBox();
  if (box) await riff.screenshot('shots/beat-pulse', { clip: { x: Math.max(0, box.x - 10), y: Math.max(0, box.y - 12), width: box.width + 20, height: box.height + 24 } });
  await riff.eval(() => window.__riffTest.api.pause());
});
