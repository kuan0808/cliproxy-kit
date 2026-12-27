/** What the last change did, and the way back. */

import { useCallback, useEffect, useRef, useState } from 'react';
import { accountOf, comeBack } from '../../accountChoice';
import { useClients, type Clients } from '../../hooks/usePayerSelectors';
import { still } from '../../motion';
import { useSettingsState, type Note } from '../../settingsStore';
import { noteLines, OFFERS, useSay } from '../../settingsWords';
import { useDesk } from './context';
import { toTab } from './focus';
import { askWords, resetOf } from './rows';
import styles from './settings.module.scss';

const STAYS_MS = 9000;
/** Until the rows lie where the change has put them. */
const SETTLED_MS = 320;
const SPACE_PX = 14;

/** A change that does not count, as against one that does or an account that is back. */
const failed = ({ kind }: Note) =>
  !['done', 'undone', 'elsewhere', 'unpaid', 'back'].includes(kind);

export function Pill({ clients }: { clients: Clients }) {
  const { store, now } = useDesk();
  const { note, schema, world, policy } = useSettingsState(store);
  const v = useSay(now);
  const [busy, setBusy] = useState(false);
  const pill = useRef<HTMLDivElement>(null);

  /** What was pressed or moved last. The message must not lie on it, so the page moves up just enough. */
  const touched = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const mark = (event: Event) => {
      if (!(event.target instanceof Element) || event.target.closest('dialog')) return;
      const part = event.target.closest<HTMLElement>('[data-flip], [data-part]');
      if (part) touched.current = part;
    };
    window.addEventListener('pointerdown', mark, true);
    window.addEventListener('focusin', mark);
    return () => {
      window.removeEventListener('pointerdown', mark, true);
      window.removeEventListener('focusin', mark);
    };
  }, []);
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => {
      if (!touched.current?.isConnected || !pill.current) return;
      const thing = touched.current.getBoundingClientRect();
      const words = pill.current.getBoundingClientRect();
      const by = Math.min(thing.bottom - words.top, thing.top - 2 * SPACE_PX) + SPACE_PX;
      if (thing.top >= words.bottom || by <= SPACE_PX) return;
      const root = document.getElementById('root');
      root?.scrollBy?.({ top: by, behavior: still() ? 'instant' : 'smooth' });
    }, SETTLED_MS);
    return () => clearTimeout(timer);
  }, [note]);

  useEffect(() => {
    if (!note || busy || failed(note)) return;
    const listening = new AbortController();
    const { signal } = listening;
    const end = () => store.hush(note.id);
    const timer = setTimeout(() => {
      const top = document.getElementById('view-settings')?.getBoundingClientRect();
      if (note.offers !== 'undo' || !top || top.bottom > 0) {
        end();
        return;
      }
      // While the other "Undo", at the top, is out of sight, this one stays until he goes on.
      const away = (event: Event) => {
        if (!(event.target instanceof Node && pill.current?.contains(event.target))) end();
      };
      for (const type of ['scroll', 'pointerdown', 'keydown'])
        window.addEventListener(type, away, { capture: true, signal });
    }, STAYS_MS);
    return () => {
      clearTimeout(timer);
      listening.abort();
    };
  }, [note, busy, store]);
  // It has been read by whoever leaves the page.
  useEffect(
    () => () => {
      const { note: last } = store.get();
      if (last && !failed(last)) store.hush(last.id);
    },
    [store]
  );

  /** The message goes away with its buttons: the focus goes back to where it came from. */
  const came = useRef<HTMLElement | null>(null);
  const inside = useRef(false);
  const back = useCallback(() => {
    inside.current = false;
    setBusy(false);
    const to = came.current;
    if (to?.isConnected) to.focus({ preventScroll: true });
    if (!to || document.activeElement !== to) toTab();
  }, []);
  useEffect(() => {
    if (inside.current && !pill.current?.contains(document.activeElement)) back();
  }, [note, back]);
  const act = (run: () => void) => () => {
    run();
    back();
  };

  const shown = note && (note.offers === 'undo' ? 'undo' : note.id);
  // The pointer cannot leave what is not there any more.
  useEffect(() => () => setBusy(false), [shown]);

  const left = note?.kind === 'done' ? note.left : undefined;
  const day = left && world && policy ? resetOf(accountOf(world, policy, left), '7d', now) : null;
  const press = { undo: store.undo, again: store.retry, check: store.recheck };
  return (
    <div role="status">
      {note && (
        <div
          ref={pill}
          key={shown}
          className={styles.note}
          data-tone={failed(note) ? 'stop' : undefined}
          onPointerEnter={(event) => {
            if (event.pointerType === 'mouse') setBusy(true);
          }}
          onPointerLeave={() => setBusy(false)}
          onFocus={(event) => {
            inside.current = true;
            if (event.target.matches(':focus-visible')) setBusy(true);
            const from = event.relatedTarget;
            if (from instanceof HTMLElement && !event.currentTarget.contains(from))
              came.current = from;
          }}
          onBlur={(event) => {
            if (event.currentTarget.contains(event.relatedTarget)) return;
            inside.current = false;
            setBusy(false);
          }}
        >
          <p>
            {noteLines(v, note, schema, clients, now).map((line) => (
              <span key={line.key}>{line.text}</span>
            ))}
          </p>
          {(note.offers || day !== null) && (
            <div>
              {left && day !== null && (
                <button
                  type="button"
                  data-also=""
                  onClick={act(() => {
                    const { world: w, policy: p } = store.get();
                    if (w && p) store.amend(comeBack(w, p, left, day, now));
                  })}
                >
                  {v.words('quota_accounts')('come_back', { when: v.short(day) })}
                </button>
              )}
              {note.offers && (
                <button type="button" onClick={act(press[note.offers])}>
                  {v.t(OFFERS[note.offers])}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** The same step back, at the top of the page, while no message offers it. */
export function UndoButton() {
  const { store } = useDesk();
  const { before, note, writing } = useSettingsState(store);
  const { t, say } = useSay(0);
  if (!before || writing || note?.offers) return null;
  return (
    <button
      type="button"
      data-undo=""
      className={styles.help}
      title={say('undo_last')}
      onClick={() => {
        // It goes with the press.
        toTab();
        store.undo();
      }}
    >
      <svg viewBox="0 0 18 18" width="17" height="17" aria-hidden="true">
        <path
          d="M6.2 3.6L3 6.8 6.2 10M3.4 6.8h7a4.2 4.2 0 0 1 0 8.4H7"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      {t('quota_settings.undo')}
    </button>
  );
}

interface TroubleProps {
  className: string;
  onSettings: () => void;
}

/**
 * On another view: a change made here that did not get through, that nobody could confirm, or that
 * waits for his answer on Settings.
 */
export function Trouble({ className, onSettings }: TroubleProps) {
  const { store, now } = useDesk();
  const { note, schema, asking, world } = useSettingsState(store);
  const v = useSay(now);
  const clients = useClients(
    !!asking && !!schema?.options.claude_extra_usage,
    schema?.bootId ?? '',
    null
  );
  if (asking && world) {
    const { title, lines } = askWords(v, world, asking, clients, now);
    return (
      <p className={className} role="status">
        <span>
          <strong>{title}</strong> {lines.join(' ')}
        </span>
        <button
          type="button"
          onClick={() => {
            // The question gives the focus back to what had it before.
            document.getElementById('view-settings')?.focus({ preventScroll: true });
            onSettings();
          }}
        >
          {v.t('quota_ledger.view_settings')}
        </button>
      </p>
    );
  }
  // A file that somebody else broke is told on Settings and by the Ledger.
  const his = note && (note.offers || note.repair || note.from !== note.to);
  if (!note || !failed(note) || !his) return null;
  const { offers } = note;
  return (
    <p className={className} role="status">
      {noteLines(v, note, schema, clients, now)
        .map((line) => line.text)
        .join(' ')}
      {(offers === 'again' || offers === 'check') && (
        <button
          type="button"
          onClick={() => {
            // The banner goes with the press.
            toTab();
            if (offers === 'again') store.retry();
            else store.recheck();
          }}
        >
          {v.t(OFFERS[offers])}
        </button>
      )}
    </p>
  );
}
