import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { useUi } from '@/store/ui';
import { Overlays } from './Overlays';

test('a context menu request opens before idle warm-up runs', async () => {
  const idle = vi.fn();
  vi.stubGlobal('requestIdleCallback', idle);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const run = vi.fn();
  try {
    act(() => root.render(<Overlays />));
    expect(idle).toHaveBeenCalledOnce();
    act(() => useUi.setState({ menu: { kind: 'custom', x: 25, y: 20, items: [{ label: 'Action', run }] } }));
    await act(() => vi.dynamicImportSettled());

    const menu = host.querySelector('[role="menu"]');
    const item = menu?.querySelector<HTMLButtonElement>('[role="menuitem"]');
    expect(item?.textContent).toBe('Action');
    expect(document.activeElement).toBe(menu);
    act(() => item?.click());
    expect(run).toHaveBeenCalledOnce();
    expect(useUi.getState().menu).toBeNull();
  } finally {
    act(() => root.unmount());
    useUi.setState({ menu: null });
    host.remove();
    vi.unstubAllGlobals();
  }
});
