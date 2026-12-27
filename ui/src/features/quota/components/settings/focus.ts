import { useLayoutEffect, useRef } from 'react';

/** The tab of the view that is open: where the focus goes when what had it is gone. */
export const toTab = () =>
  document
    .querySelector<HTMLElement>('[id^="view-"][aria-pressed="true"]')
    ?.focus({ preventScroll: true });

/** For a block that can go away by itself: the focus in it goes to the tab. */
export function useHandOver<T extends HTMLElement>() {
  const block = useRef<T>(null);
  useLayoutEffect(() => {
    const el = block.current!;
    return () => {
      if (!el.contains(document.activeElement)) return;
      setTimeout(() => {
        if (document.activeElement === document.body) toTab();
      });
    };
  }, []);
  return block;
}
