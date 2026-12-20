/**
 * Management API calls from this page. The page is served by the proxy, so the plugin's routes are
 * on this origin; each call carries the management key, and a 401 sends the page back to asking
 * for one. A call that takes over 30 seconds is given up, as the panel's own client does, so a
 * stuck request never holds a poll or the Refresh button.
 */

const REQUEST_TIMEOUT_MS = 30_000;

import { useSyncExternalStore } from 'react';
import { readManagementKey, refuseKey, saveOwnKey } from '@/host';

/** `fromPlugin`: the answer named its error, as quota-pilot's routes do; a bare status did not. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly fromPlugin = false
  ) {
    super(message);
  }
}

/**
 * Why a read failed: the proxy took over 30 seconds, quota-pilot is not there (its route answers
 * 404), the proxy cannot be reached, or it answered with another error.
 */
export type ReadFailure =
  | { kind: 'timeout' | 'forbidden' | 'unavailable' }
  | { kind: 'missing' }
  | { kind: 'unreachable' }
  | { kind: 'payer_field'; rule: number; field: string }
  | { kind: 'error'; message: string };

/**
 * The plugin settings hold a Claude extra usage rule (`rule`, counted from 1) with a field no rule
 * has. Settings never copies or overwrites a file whose field it would drop.
 */
export class UnexpectedPayerField extends Error {
  constructor(
    readonly rule: number,
    readonly field: string
  ) {
    super(`Claude extra usage rule ${rule} holds an unexpected field: ${field}`);
  }
}

export function failureOf(err: unknown): ReadFailure {
  if (err instanceof UnexpectedPayerField)
    return { kind: 'payer_field', rule: err.rule, field: err.field };
  if (err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return { kind: 'timeout' };
  }
  // A 404 with no error of the plugin's is the host's: no quota-pilot route there.
  if (err instanceof ApiError) {
    if (err.status === 403) return { kind: 'forbidden' };
    if (err.status === 503) return { kind: 'unavailable' };
    return err.status === 404 && !err.fromPlugin ? { kind: 'missing' } : { kind: 'error', message: err.message };
  }
  // fetch rejects with a TypeError when nothing answers.
  if (err instanceof TypeError) return { kind: 'unreachable' };
  return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
}

// The key in use; null until the page first looks, '' when there is none or it was refused.
let key: string | null = null;
// The last key tried was refused, so the page says so when it asks again.
let refused = false;
const listeners = new Set<() => void>();
const setKey = (next: string, wasRefused = false) => {
  key = next;
  refused = wasRefused;
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const currentKey = () => {
  if (key === null) key = readManagementKey();
  return key;
};

/** The key in use, '' when the page has to ask for one. */
export const useManagementKey = () => useSyncExternalStore(subscribe, currentKey, currentKey);

/** The last key tried was refused. */
export const useKeyRefused = () =>
  useSyncExternalStore(
    subscribe,
    () => refused,
    () => refused
  );

/** Takes a key typed into the page; it stays for this browser tab. */
export function submitKey(next: string) {
  saveOwnKey(next);
  setKey(next);
}

/** The error an answer names, '' for none. */
const errorOf = (body: string) => {
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
    const message = parsed.error ?? parsed.message;
    if (typeof message === 'string') return message.trim();
  } catch {
    // Not JSON: the status says enough.
  }
  return '';
};

/**
 * `answered`: statuses whose JSON body is the answer rather than an error, as a policy operation's
 * verdict on a draft it turns away (400, 413, 422).
 */
async function send(
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  json?: unknown,
  answered: readonly number[] = [],
  extra: Record<string, string> = {}
): Promise<{ data: unknown; headers: Headers }> {
  const used = currentKey();
  const response = await fetch(path, {
    method,
    headers:
      json === undefined
        ? { ...extra, Authorization: `Bearer ${used}` }
        : { ...extra, Authorization: `Bearer ${used}`, 'Content-Type': 'application/json' },
    body: json === undefined ? undefined : JSON.stringify(json),
    cache: 'no-store',
    // A redirect must never replay a draft or a conditional write at a different destination.
    redirect: 'error',
    // Covers reading the body too.
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await response.text();
  // A refused key is noted for the browser tab and never tried again, here or on a later visit:
  // five wrong keys ban the address for 30 minutes. Another key, one the panel saved since, is
  // tried next, else the page asks.
  if (response.status === 401) {
    refuseKey(used);
    if (used === currentKey()) setKey(readManagementKey(), true);
  }
  if (!response.ok && answered.includes(response.status)) {
    try {
      return { data: JSON.parse(body) as unknown, headers: response.headers };
    } catch {
      // Not the operation's answer: an error like any other.
    }
  }
  if (!response.ok) {
    const named = errorOf(body);
    throw new ApiError(named || `HTTP ${response.status}`, response.status, named !== '');
  }
  return { data: body ? JSON.parse(body) : null, headers: response.headers };
}

const call = async (...args: Parameters<typeof send>) => (await send(...args)).data;

export const apiClient = {
  get: (path: string) => call('GET', path),
  /** A read with the answer's headers, such as the proxy's `X-CPA-VERSION`. */
  getWithHeaders: (path: string) => send('GET', path),
  post: (path: string) => call('POST', path),
  /** Sends a JSON body; an `answered` status returns its JSON body instead of throwing. */
  postJson: (path: string, json: unknown, answered: readonly number[] = []) =>
    call('POST', path, json, answered),
  /**
   * Replaces what a path holds with a JSON body, only if the resource is still the one `ifMatch`
   * tags, with the answer's headers. Sent once: a failed or unanswered write is never repeated.
   */
  putIfMatch: (path: string, json: unknown, ifMatch: string) =>
    send('PUT', path, json, [], ifMatch ? { 'If-Match': ifMatch } : {}),
};
