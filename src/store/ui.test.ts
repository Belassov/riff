import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast, useUi } from './ui';

const texts = () => useUi.getState().toasts.map((t) => t.text);

describe('toasts', () => {
  beforeEach(() => { vi.useFakeTimers(); useUi.setState({ toasts: [] }); });
  afterEach(() => { vi.runAllTimers(); vi.useRealTimers(); });

  it('a «Topic: value» readout replaces the previous one about the same topic', () => {
    toast('A/B: без коррекции');
    toast('A/B: коррекция DT 770 PRO');
    expect(texts()).toEqual(['A/B: коррекция DT 770 PRO']);
    toast('Таймер сна: пауза через 15 мин');
    toast('Таймер сна: ещё 30 мин');
    expect(texts()).toEqual(['A/B: коррекция DT 770 PRO', 'Таймер сна: ещё 30 мин']);
  });

  it('a «Настроить» link does not stop the replacement, a real action does', () => {
    const noop = () => {};
    toast('Crossfeed: лёгкий', { label: 'Настроить', run: noop });
    toast('Crossfeed: сильный', { label: 'Настроить', run: noop });
    expect(texts()).toEqual(['Crossfeed: сильный']);
    // an undo toast is never thrown away by a look-alike
    toast('Радио: Linkin Park — Numb · 50 треков', { label: 'В плейлист', run: noop });
    toast('Радио: Muse — Uprising · 50 треков', { label: 'В плейлист', run: noop });
    expect(texts()).toHaveLength(3);
  });

  it('unrelated toasts stack (last three stay) and expire', () => {
    toast('Путь скопирован'); toast('Добавлено в любимые'); toast('Очередь уже пуста'); toast('Оформление сброшено');
    expect(texts()).toEqual(['Добавлено в любимые', 'Очередь уже пуста', 'Оформление сброшено']);
    vi.advanceTimersByTime(4000);
    expect(texts()).toEqual([]);
  });
});
