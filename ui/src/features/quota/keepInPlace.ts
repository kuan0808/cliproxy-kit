/** What a reader does to move the page or leave the element: the page then stays where they put it. */
const TAKEN_OVER = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

/**
 * Runs `place` now and after every change under `root` while what is above an element still loads,
 * so the element stays where `place` puts it. Ends once the reader scrolls, presses or types, or
 * after `ms`. Returns the way to end it sooner.
 */
export function keepInPlace(root: Element, place: () => void, ms: number): () => void {
  const observer = new MutationObserver(place);
  const stop = () => {
    observer.disconnect();
    window.clearTimeout(timer);
    TAKEN_OVER.forEach((event) => root.removeEventListener(event, stop));
  };
  const timer = window.setTimeout(stop, ms);
  TAKEN_OVER.forEach((event) => root.addEventListener(event, stop, { passive: true }));
  place();
  observer.observe(root, { childList: true, subtree: true, characterData: true });
  return stop;
}
