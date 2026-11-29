import { test } from '../lib/test.mjs';

async function setup(riff) {
  const ids = await riff.eval(async () => {
    const { api, useLibrary, useSettings } = window.__riffTest;
    const settings = useSettings.getState();
    settings.set({ panels: { ...settings.panels, right: true }, rightTab: 'queue', animations: false });
    const ids = [...useLibrary.getState().tracks.values()]
      .filter((t) => t.id > 0 && !t.missing && t.duration > 30).slice(0, 6).map((t) => t.id);
    if (ids.length !== 6) throw new Error('Expected six playable local tracks in the test library');
    await api.pause();
    await api.setRepeat('off');
    await api.setStopAfterCurrent(false);
    await api.setQueue([ids[1], ids[2], ids[3], ids[2]]);
    await api.playContext({ sourceId: 'all', sourceName: 'Queue test', trackIds: [ids[0]], index: 0 });
    return ids;
  });
  await riff.waitFor((ids) => {
    const s = window.__riffTest.usePlayer.getState();
    return s.trackId === ids[0] && !s.loading && s.status === 'playing' && s.queueKeys?.length === 4;
  }, { arg: ids, timeout: 15_000 });
  return ids;
}

const backend = (riff) => riff.eval(() => window.__riffTest.api.getPlayerState());

test('queue insert across a natural track end keeps the played head out and retains a concurrent append', async ({ riff, assert }) => {
  const [current, head, repeat, anchor, dropped, appended] = await setup(riff);
  // The drop was aimed before this row while the head was still on screen. Deliver it after
  // the transition and alongside another add, forcing the stale-view interleaving every run.
  const seen = await backend(riff);
  assert.equal(seen.trackId, current);
  await riff.eval((pos) => window.__riffTest.api.seek(pos), seen.duration - 1.5);
  await riff.waitFor((head) => window.__riffTest.usePlayer.getState().trackId === head, { arg: head, timeout: 15_000 });
  await riff.eval(async ({ key, dropped, appended }) => {
    const { api, actions } = window.__riffTest;
    await Promise.all([
      api.editQueue({ kind: 'insert', at: { before: key }, ids: [dropped] }),
      actions.enqueue([appended]),
    ]);
  }, { key: seen.queueKeys[2], dropped, appended });
  assert.deepEqual((await backend(riff)).queue, [repeat, dropped, anchor, repeat, appended]);
});

test('an open row menu removes the selected duplicate after the queue shifts', async ({ riff, page, assert }) => {
  const [, head, repeat, middle] = await setup(riff);
  const seen = await backend(riff);
  await page.locator(`[data-qkey="${repeat}#${seen.queueKeys[3]}"]`).click({ button: 'right' });
  const remove = page.getByRole('menuitem', { name: /Убрать из очереди/ });
  await remove.waitFor();
  await riff.eval(() => window.__riffTest.api.next());
  await riff.waitFor((id) => window.__riffTest.usePlayer.getState().trackId === id, { arg: head });
  await remove.click();
  const after = await riff.poll(() => backend(riff), (s) => s.queue.length === 2, { what: 'row menu removal' });
  assert.deepEqual(after.queue, [repeat, middle]);
  assert.deepEqual(after.queueKeys, seen.queueKeys.slice(1, 3));
});

test('clear undo puts the cleared entries ahead of a later add', async ({ riff, page, assert }) => {
  const [, head, repeat, middle, later] = await setup(riff);
  await riff.eval(() => window.__riffTest.api.pause());
  await page.locator('.np-actions').getByRole('button', { name: 'Очистить', exact: true }).click();
  const undo = page.locator('.toast').filter({ hasText: 'Очередь очищена' }).getByRole('button');
  await undo.hover();
  assert.deepEqual((await backend(riff)).queue, []);
  await riff.eval((id) => window.__riffTest.actions.enqueue([id]), later);
  await undo.click();
  const after = await riff.poll(() => backend(riff), (s) => s.queue.length === 5, { what: 'clear undo and later add' });
  assert.deepEqual(after.queue, [head, repeat, middle, repeat, later]);
});
