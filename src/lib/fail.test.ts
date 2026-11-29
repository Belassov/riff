import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dismissToast, useUi } from '@/store/ui';
import { reportFailure } from './fail';

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => {
  for (const { id } of useUi.getState().toasts) dismissToast(id);
  vi.restoreAllMocks();
});

it('localizes the save failure and logs the private diagnostic detail', () => {
  const error = new Error('permission denied at private path');
  reportFailure('settings.failureTopics.audio', error);
  expect(console.warn).toHaveBeenCalledWith('settings.failureTopics.audio', error);
  expect(useUi.getState().toasts.at(-1)).toMatchObject({ text: 'Не удалось сохранить: настройки звука', action: undefined });
});

it('offers a localized retry and reports a rejected retry again', async () => {
  const error = new Error('still offline');
  const retry = vi.fn().mockRejectedValue(error);
  reportFailure('settings.failureTopics.devices', new Error('offline'), retry, 'load');
  const { action, text } = useUi.getState().toasts.at(-1)!;
  expect(text).toBe('Не удалось загрузить: устройства вывода');
  expect(action?.label).toBe('Повторить');
  action?.run();
  await vi.waitFor(() => expect(console.warn).toHaveBeenLastCalledWith('settings.failureTopics.devices', error));
  expect(retry).toHaveBeenCalledOnce();
  expect(useUi.getState().toasts.at(-1)?.action?.label).toBe('Повторить');
});
