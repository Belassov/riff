// Mini player: the native window shrinks to 400×330 (frameless) and comes back to its size.
import { test } from '../lib/test.mjs';

test('mini player on/off resizes the window to 400×330 and back', async ({ riff, page, assert, note }) => {
  await riff.eval(() => window.__riffTest.useSettings.getState().set({ miniVariant: 'card' }));
  const full = await riff.windowSize();
  assert.ok(full.width >= 480 && full.height >= 420, `normal window: ${full.width}×${full.height}`);

  await riff.press('Ctrl+M');
  await riff.waitFor(() => window.__riffTest.useUi.getState().mini === true);
  const mini = await riff.poll(() => riff.windowSize(), (s) => s.width === 400 && s.height === 330, { what: 'window 400×330', timeout: 5000 });
  await page.locator('.mini-stage').waitFor();
  assert.equal(await page.locator('.hd').count(), 0, 'full-view header is gone in mini mode');
  await riff.screenshot('shots/mini');

  // the mini transport works
  const status = await riff.eval(() => window.__riffTest.usePlayer.getState().status);
  await page.locator('.mini-stage .tr-play').click();
  await riff.waitFor((s) => window.__riffTest.usePlayer.getState().status !== s, { arg: status, timeout: 10_000 });
  await page.locator('.mini-stage .tr-play').click();
  await riff.waitFor((s) => window.__riffTest.usePlayer.getState().status === s || window.__riffTest.usePlayer.getState().status === 'paused', { arg: status, timeout: 10_000 });

  // back via the expand button
  await page.locator('.mini-expand').click();
  await riff.waitFor(() => window.__riffTest.useUi.getState().mini === false);
  const back = await riff.poll(() => riff.windowSize(), (s) => s.width === full.width && s.height === full.height, { what: `window back to ${full.width}×${full.height}`, timeout: 5000 });
  await page.locator('.hd').waitFor();
  note('sizes', `${full.width}×${full.height} → ${mini.width}×${mini.height} → ${back.width}×${back.height}`);

  // and once more with the hotkey both ways (state must not get stuck)
  await riff.press('Ctrl+M');
  await riff.poll(() => riff.windowSize(), (s) => s.width === 400 && s.height === 330, { what: 'window 400×330 (second time)' });
  await riff.press('Ctrl+M');
  await riff.poll(() => riff.windowSize(), (s) => s.width === full.width && s.height === full.height, { what: 'window restored (second time)' });
  await riff.eval(() => window.__riffTest.api.pause());
});
