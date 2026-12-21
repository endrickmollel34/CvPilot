/** @jest-environment jsdom */
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { useAutosave } from './useAutosave';

(global as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('skips Strict Mode mount and saves an edit and a later revert once each', async () => {
  jest.useFakeTimers();
  const root = createRoot(document.createElement('div'));
  const save = jest.fn(async (_value: string) => undefined);
  function Editor({ value }: { value: string }) {
    const state = useAutosave(value, save, true);
    return <span>{state}</span>;
  }
  async function render(value: string) {
    await act(async () =>
      root.render(
        <StrictMode>
          <Editor value={value} />
        </StrictMode>,
      ),
    );
    await act(async () => jest.advanceTimersByTimeAsync(2000));
  }
  try {
    await render('original');
    expect(save).not.toHaveBeenCalled();
    await render('edited');
    await render('original');
    expect(save.mock.calls).toEqual([['edited'], ['original']]);
  } finally {
    act(() => root.unmount());
    jest.useRealTimers();
  }
});
