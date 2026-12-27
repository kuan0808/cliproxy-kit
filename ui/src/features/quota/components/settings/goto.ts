import { useEffect, useLayoutEffect, useRef } from 'react';
import type { QuotaPilotSnapshot } from '@/types';
import type { SettingsStore } from '../../settingsStore';
import type { RowKey } from '../../settingsFields';

/** A place on the page that a search hit or a link of another view leads to. */
export type Goto =
  /** `model` is a `provider:model` whose path is shown, or started. */
  { part: 'models'; model?: string } | { part: 'extra' } | { part: RowKey; field?: string };

/** What each part below the accounts works with. */
export interface PartProps {
  store: SettingsStore;
  /** The one the store has seen last; null while none could be read. */
  snapshot: QuotaPilotSnapshot | null;
  now: number;
  goto: Goto | null;
  /** The part has taken the reader there: the same way must not be gone twice. */
  onArrive: () => void;
  /** From one part to another. */
  onGo: (to: Goto) => void;
}

/** Goes there once it is `here`: a place of this part, and the part has what it needs to show it. */
export function useArrival(goto: Goto | null, here: boolean, go: () => void, done: () => void) {
  const act = useRef({ go, done });
  useLayoutEffect(() => {
    act.current = { go, done };
  });
  useEffect(() => {
    if (!goto || !here) return;
    // Once a layer that is closing has given the focus back.
    const timer = setTimeout(() => {
      act.current.done();
      act.current.go();
    }, 0);
    return () => clearTimeout(timer);
  }, [goto, here]);
}

/** Puts a heading or a row where it is seen, with the focus on it. */
export function show(el: HTMLElement | null | undefined, block: ScrollLogicalPosition = 'start') {
  el?.scrollIntoView({ block, behavior: 'instant' });
  el?.focus({ preventScroll: true });
}
