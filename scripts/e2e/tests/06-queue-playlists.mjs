// Queue add/remove; playlist create / edit + undo / rename / delete — all on the copy of the data.
import { test } from '../lib/test.mjs';

const queue = (riff) => riff.eval(() => window.__riffTest.usePlayer.getState().queue);
const playlist = (riff, id) => riff.eval((i) => { const p = window.__riffTest.usePlaylists.getState().byId(i); return p ? { id: p.id, name: p.name, kind: p.kind, trackIds: p.trackIds } : null; }, id);
const NAME = 'E2E плейлист';
const RENAMED = 'E2E renamed';
let createdId = null;

test('queue: add from the table, remove from the queue tab and from the table', async ({ riff, page, assert }) => {
  await riff.eval(() => window.__riffTest.api.setQueue([]));
  const pl = await riff.eval(() => window.__riffTest.usePlaylists.getState().list.find((p) => p.kind === 'normal' && p.trackIds.length >= 10)?.id);
  await riff.click(`.sb-item[data-pid="${pl}"]`);
  await riff.waitFor(() => document.querySelectorAll('.tt-row').length >= 8);

  await page.locator('.tt-row[data-i="4"] [data-act="queue"]').click();
  await page.locator('.tt-row[data-i="5"] [data-act="queue"]').click();
  const q = await riff.poll(() => queue(riff), (v) => v.length === 2, { what: '2 tracks queued' });
  assert.equal(await page.locator('.tt-row[data-i="4"] .rb-q.queued').innerText(), '1', 'row shows its queue position');

  await riff.command('view.rightQueue');
  await riff.waitFor(() => document.querySelectorAll('.np-qrow').length === 2);
  const firstTitle = await riff.eval((id) => window.__riffTest.useLibrary.getState().tracks.get(id).title, q[0]);
  assert.equal((await page.locator('.np-qrow .np-qtitle').first().innerText()).trim(), firstTitle, 'queue tab lists the queued track first');
  await riff.screenshot('shots/queue');

  // remove the first one with the × in the queue tab
  await page.locator('.np-qrow').first().hover();
  await page.locator('.np-qrow .np-qx').first().click();
  await riff.poll(() => queue(riff), (v) => v.length === 1 && v[0] === q[1], { what: 'first queued track removed' });
  // un-queue the other from the table button
  await page.locator('.tt-row[data-i="5"] [data-act="queue"]').click();
  await riff.poll(() => queue(riff), (v) => v.length === 0, { what: 'queue empty' });
  await riff.waitFor(() => document.querySelectorAll('.np-qrow').length === 0);
});

test('playlist: create with Ctrl+N', async ({ riff, page, assert }) => {
  const before = await riff.eval(() => window.__riffTest.usePlaylists.getState().list.length);
  await page.locator('.tt-scroll').focus();
  await riff.press('Ctrl+N');
  await page.locator('.dlg input').waitFor();
  await riff.type(NAME);
  await riff.press('Enter');
  await riff.waitFor((n) => window.__riffTest.usePlaylists.getState().list.length === n + 1, { arg: before });
  createdId = await riff.eval((name) => window.__riffTest.usePlaylists.getState().list.find((p) => p.name === name)?.id, NAME);
  assert.ok(createdId, 'the new playlist is in the store');
  await riff.waitFor((id) => window.__riffTest.useUi.getState().activePlaylistId === id, { arg: createdId }); // opened right after the store reloads
  await page.locator(`.sb-item[data-pid="${createdId}"]`).waitFor();
  assert.ok((await page.locator(`.sb-item[data-pid="${createdId}"]`).innerText()).includes(NAME));
  await riff.waitFor(() => !document.querySelector('.dlg'));
  // persisted in the (test) database
  const saved = await riff.eval(() => window.__riffTest.api.getPlaylists());
  assert.ok(saved.some((p) => p.id === createdId && p.name === NAME), 'backend has the playlist');
});

test('playlist: add tracks, remove one with Delete, Ctrl+Z restores it, Ctrl+Y redoes', async ({ riff, page, assert }) => {
  assert.ok(createdId, 'needs the playlist from the previous test');
  const ids = await riff.eval(() => window.__riffTest.useLibrary.getState().allIds.slice(10, 13));
  await riff.eval(([id, tracks]) => window.__riffTest.actions.addToPlaylist(id, tracks), [createdId, ids]);
  await riff.poll(() => playlist(riff, createdId), (p) => p.trackIds.length === 3, { what: '3 tracks in the playlist' });
  await riff.waitFor(() => document.querySelectorAll('.tt-row').length === 3);

  // select the second row and delete it
  await page.locator('.tt-row[data-i="1"] .c-title').click();
  await riff.waitFor(() => !!document.querySelector('.tt-row[data-i="1"].sel'));
  await riff.press('Delete');
  await riff.poll(() => playlist(riff, createdId), (p) => p.trackIds.length === 2 && !p.trackIds.includes(ids[1]), { what: 'track removed' });
  await riff.waitFor(() => document.querySelectorAll('.tt-row').length === 2);

  await riff.press('Ctrl+Z');
  await riff.poll(() => playlist(riff, createdId), (p) => JSON.stringify(p.trackIds) === JSON.stringify(ids), { what: 'undo restored the track in place' });
  await riff.waitFor(() => document.querySelectorAll('.tt-row').length === 3);
  await riff.waitFor(() => window.__riffTest.useUi.getState().toasts.some((t) => t.text.startsWith('Отменено')));

  await riff.press('Ctrl+Y');
  await riff.poll(() => playlist(riff, createdId), (p) => p.trackIds.length === 2, { what: 'redo removed it again' });
  await riff.press('Ctrl+Z');
  await riff.poll(() => playlist(riff, createdId), (p) => p.trackIds.length === 3, { what: 'second undo' });
  // the backend agrees with the store
  const saved = (await riff.eval(() => window.__riffTest.api.getPlaylists())).find((p) => p.id === createdId);
  assert.deepEqual(saved.trackIds, ids, 'backend playlist = store');
});

test('playlist: rename with F2', async ({ riff, page, assert }) => {
  assert.ok(createdId, 'needs the playlist from the previous tests');
  await page.locator(`.sb-item[data-pid="${createdId}"]`).click();
  await riff.press('F2');
  const input = page.locator('.dlg input');
  await input.waitFor();
  assert.equal(await input.inputValue(), NAME, 'the dialog is prefilled with the current name');
  await input.fill(RENAMED);
  await riff.press('Enter');
  await riff.poll(() => playlist(riff, createdId), (p) => p.name === RENAMED, { what: 'renamed in the store' });
  await riff.waitFor(([id, name]) => document.querySelector(`.sb-item[data-pid="${id}"]`)?.textContent.includes(name), { arg: [createdId, RENAMED] });
  assert.equal(await page.locator('.pl-h1').getAttribute('title'), RENAMED, 'header shows the new name');
});

test('playlist: delete (confirm dialog) returns to «Все треки»', async ({ riff, page, assert }) => {
  assert.ok(createdId, 'needs the playlist from the previous tests');
  await riff.command('playlist.delete');
  await page.locator('.dlg').waitFor();
  assert.ok((await page.locator('.dlg-title').innerText()).toLowerCase().includes(RENAMED.toLowerCase()), 'the confirm names the playlist');
  // cancel first: nothing happens
  await page.locator('.dlg button', { hasText: 'Отмена' }).click();
  await riff.waitFor(() => !document.querySelector('.dlg'));
  assert.ok(await playlist(riff, createdId), 'cancel keeps the playlist');

  await riff.command('playlist.delete');
  await page.locator('.dlg').waitFor();
  await page.locator('.dlg button', { hasText: 'Удалить' }).click();
  await riff.poll(() => playlist(riff, createdId), (p) => p === null, { what: 'playlist removed from the store' });
  assert.equal(await riff.eval(() => window.__riffTest.useUi.getState().activePlaylistId), 'all');
  assert.equal(await page.locator(`.sb-item[data-pid="${createdId}"]`).count(), 0, 'sidebar item is gone');
  const saved = await riff.eval(() => window.__riffTest.api.getPlaylists());
  assert.ok(!saved.some((p) => p.id === createdId), 'backend no longer has it');
});
