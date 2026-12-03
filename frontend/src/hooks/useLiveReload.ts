import { useEffect, useRef, useState } from 'react';
import { clearSession, getToken } from '../api';

export type LiveEventType =
  | 'assignment.updated'
  | 'driver.updated'
  | 'request.updated'
  | 'notification'
  /** a subscriber messaged the bot — the announcement Messages tab refetches */
  | 'message.new';

export interface LiveEvent {
  type: LiveEventType;
  requestId?: string;
  driverId?: string;
  at: string;
}

const RECONNECT_MS = 10_000; // fetches retry on hard errors; the server keeps the stream open otherwise

type Subscription = { wanted: { current: LiveEventType[] }; cb: (e: LiveEvent) => void };

/**
 * ONE shared SSE stream per tab.
 *
 * Every panel used to open its own stream — with a request detail, its Car
 * panel and the bell that is three long-lived connections PER TAB, and Chrome
 * allows only six per host over HTTP/1.1. Two open tabs therefore hit the cap
 * and every other request on the page queued behind the streams, which never
 * finish: polling stalled, clicks never reached the server. A single stream
 * with a subscriber list keeps one tab at one connection regardless of how
 * many panels listen.
 *
 * The stream is read with fetch + a streaming body rather than EventSource so
 * the session travels in an `Authorization: Bearer` header. EventSource cannot
 * set headers, so the old code put the JWT in `?token=` — a URL that ends up in
 * nginx access logs, browser history and Referer headers.
 *
 * Payloads are lightweight signals (ids only): each subscriber decides whether
 * the event concerns it and refetches through the normal API, so the API stays
 * the truth and the 15s polling stays as the fallback.
 */
const subs = new Set<Subscription>();
const statusListeners = new Set<(live: boolean) => void>();

let conn: AbortController | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let docListeners = false;

function setStatus(live: boolean) {
  for (const fn of statusListeners) fn(live);
}

function teardown() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (conn) {
    conn.abort();
    conn = null;
  }
  setStatus(false);
}

/** One SSE frame (the text before a blank line): join its `data:` lines and deliver it. */
function dispatchFrame(frame: string) {
  const data = frame
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).replace(/^ /, ''))
    .join('\n');
  if (!data) return;
  try {
    const evt = JSON.parse(data) as LiveEvent;
    if (!evt?.type) return;
    for (const s of subs) if (s.wanted.current.includes(evt.type)) s.cb(evt);
  } catch {
    /* ignore malformed frames */
  }
}

function scheduleReconnect() {
  if (subs.size === 0 || document.hidden || conn || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, RECONNECT_MS);
}

function connect() {
  const token = getToken();
  if (conn || reconnectTimer) return;
  if (!token || typeof fetch === 'undefined') return; // polling fallback only
  if (subs.size === 0 || document.hidden) return;

  const ctrl = new AbortController();
  conn = ctrl;
  void (async () => {
    try {
      // Authorization header, never a token in the URL
      const res = await fetch('/api/events', {
        headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
        cache: 'no-store',
        signal: ctrl.signal,
      });
      if (res.status === 401) {
        // session is gone — retrying with the same token would just loop
        clearSession();
        return;
      }
      if (!res.ok || !res.body) throw new Error(`events ${res.status}`);
      setStatus(true);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        // SSE frames are separated by a blank line
        let sep = buf.indexOf('\n\n');
        while (sep >= 0) {
          dispatchFrame(buf.slice(0, sep));
          buf = buf.slice(sep + 2);
          sep = buf.indexOf('\n\n');
        }
      }
      throw new Error('events stream ended');
    } catch {
      // aborted on purpose (teardown / hidden tab) — the reconnect below is skipped
    } finally {
      if (conn === ctrl) conn = null;
      if (!ctrl.signal.aborted) {
        setStatus(false);
        scheduleReconnect();
      }
    }
  })();
}

/** hidden tabs drop the connection; a visible tab re-establishes immediately */
function onVisibility() {
  if (document.hidden) teardown();
  else connect();
}

function ensureDocListeners() {
  if (docListeners) return;
  docListeners = true;
  document.addEventListener('visibilitychange', onVisibility);
}

function releaseDocListeners() {
  if (!docListeners) return;
  docListeners = false;
  document.removeEventListener('visibilitychange', onVisibility);
}

/**
 * Live updates over SSE (GET /events, bearer token in the header).
 *
 * - `onEvent` runs whenever the server pushes a type listed in `types`.
 *   Treat the event as a "data changed" SIGNAL: refetch via the normal API.
 * - While disconnected nothing breaks: the existing 15s polling keeps the view
 *   fresh, and the shared stream reconnects.
 * - Pauses while the tab is hidden; hidden tabs reconnect on visibility.
 */
export function useLiveReload(types: LiveEventType[], onEvent: (e: LiveEvent) => void) {
  const [live, setLive] = useState(false);
  // keep the latest callback without resubscribing on every re-render
  const handler = useRef(onEvent);
  handler.current = onEvent;
  const wanted = useRef(types);
  wanted.current = types;

  useEffect(() => {
    const sub: Subscription = {
      wanted,
      cb: (e) => handler.current(e),
    };
    subs.add(sub);
    statusListeners.add(setLive);
    ensureDocListeners();
    connect();

    return () => {
      subs.delete(sub);
      statusListeners.delete(setLive);
      if (subs.size === 0) {
        releaseDocListeners();
        teardown();
      }
    };
  }, []);

  return live;
}
