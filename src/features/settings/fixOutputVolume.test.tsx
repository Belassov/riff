import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Modal } from '@/features/overlays/Modal';
import { deferred } from '@/lib/testDeferred';
import { usePlayer } from '@/store/player';
import { dismissToast, useUi } from '@/store/ui';
import { fixOutputVolume } from './fixOutputVolume';

const { setVolume, setMuted } = vi.hoisted(() => ({ setVolume: vi.fn(), setMuted: vi.fn() }));
vi.mock('@/api', () => ({ api: { on: () => () => {}, setVolume, setMuted } }));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setVolume.mockReset().mockResolvedValue(undefined);
  setMuted.mockReset().mockResolvedValue(undefined);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root.render(<Modal />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useUi.setState({ modal: null });
  for (const { id } of useUi.getState().toasts) dismissToast(id);
  usePlayer.setState(usePlayer.getInitialState(), true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('makes cancel the safe default and sends nothing when cancelled', async () => {
  usePlayer.setState({ volume: 0.4, muted: false });
  act(() => { void fixOutputVolume(); });
  const cancel = host.querySelector<HTMLButtonElement>('.dlg-foot [type="button"]')!;
  expect(cancel.textContent).toBe('Отмена');
  expect(document.activeElement).toBe(cancel);
  expect(host.querySelector('.dlg-text')?.textContent).toBe('Громкость станет 100 %. Сначала убавьте громкость на усилителе или ЦАПе.');
  expect(host.querySelector('[type="submit"]')?.textContent).toBe('Сделать 100 %');
  await act(async () => cancel.click());
  expect(setVolume).not.toHaveBeenCalled();
  expect(setMuted).not.toHaveBeenCalled();
});

it('waits for confirmation and sets the volume before unmuting', async () => {
  usePlayer.setState({ volume: 0.4, muted: true });
  const raised = deferred<void>();
  setVolume.mockReturnValueOnce(raised.promise);
  act(() => { void fixOutputVolume(); });
  expect(setVolume).not.toHaveBeenCalled();
  expect(setMuted).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLButtonElement>('[type="submit"]')!.click());
  expect(setVolume).toHaveBeenCalledWith(1);
  expect(setMuted).not.toHaveBeenCalled();
  raised.resolve(undefined);
  await vi.waitFor(() => expect(setMuted).toHaveBeenCalledWith(false));
});

it('unmutes at full volume without opening a confirmation or setting the level', async () => {
  usePlayer.setState({ volume: 1, muted: true });
  await act(fixOutputVolume);
  expect(useUi.getState().modal).toBeNull();
  expect(setVolume).not.toHaveBeenCalled();
  expect(setMuted).toHaveBeenCalledExactlyOnceWith(false);
});

it('leaves audio muted if the confirmed volume write fails', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  usePlayer.setState({ volume: 0.4, muted: true });
  setVolume.mockRejectedValueOnce(new Error('volume IPC failed'));
  act(() => { void fixOutputVolume(); });
  await act(async () => host.querySelector<HTMLButtonElement>('[type="submit"]')!.click());
  expect(setMuted).not.toHaveBeenCalled();
  expect(useUi.getState().toasts.at(-1)?.action?.label).toBe('Повторить');
});
