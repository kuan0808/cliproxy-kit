import { afterAll, beforeAll } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';

/**
 * Gives a test file a document, for what happens when someone points, clicks or presses a key;
 * markup alone is read with `renderToStaticMarkup`, without one.
 */
export function withDom() {
  beforeAll(() => {
    GlobalRegistrator.register();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });
  afterAll(() => GlobalRegistrator.unregister());
}

/** Renders into the document; `act` runs what the element starts before the test reads it. */
export async function mount(element: ReactElement) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(element));
  return {
    host,
    /** Runs a user's action, then lets React finish what it set off. */
    run: (action: () => void) => act(async () => action()),
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}
