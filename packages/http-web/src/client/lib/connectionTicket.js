import { getHttpWebClient } from "./httpClient.js";
import { serverUrl } from "./serverUrl.js";

// A connection that cannot send headers (an EventSource, a WebSocket) signs in with a ticket in its address: auth-web's
// POST /api/session/ticket answers one, single use, for 30 seconds, carrying this page's credentials (an app's token,
// or the browser's cookies). Each connection, and each reconnection, asks for a fresh one.

const SESSION_TICKET_PATH = "/api/session/ticket";
const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 30_000;

/** @param {{ method: string, body: object }} options */
function requestWithPageClient(path, options) {
  return getHttpWebClient().request(path, options);
}

/**
 * A ticket for one connection of this purpose, or "" when the server gives none (signed out): the connection then
 * goes without one, as a public stream does.
 * @param {"events" | "socket"} purpose
 * @param {typeof requestWithPageClient} request
 */
async function requestConnectionTicket(purpose, request) {
  try {
    const answer = await request(SESSION_TICKET_PATH, { method: "POST", body: { purpose } });
    return String(answer?.ticket || "");
  } catch {
    return "";
  }
}

/** The server URL of `path`, with the ticket in its query when there is one. */
function ticketedUrl(path, ticket) {
  const url = serverUrl(path);
  return ticket ? `${url}${url.includes("?") ? "&" : "?"}jskit_ticket=${encodeURIComponent(ticket)}` : url;
}

/**
 * Keeps one connection open until closed: each connection asks for a fresh ticket, a dropped one reconnects after a
 * delay that doubles up to 30 seconds, and a page that comes back (an app's resume, a tab shown again, the network
 * back) reconnects at once. Listeners stay across reconnections. Without reconnect, its owner keeps the one connection:
 * nothing opens it again, and its listeners hear it drop.
 * @param {object} connection
 * @param {string} connection.path A server path.
 * @param {"events" | "socket"} connection.purpose
 * @param {(url: string) => EventTarget & { close(): void }} connection.open Opens one connection to the URL.
 * @param {string} connection.droppedEvent The event the connection raises when it is lost ("error", "close").
 * @param {typeof requestWithPageClient} connection.request
 * @param {{ hidden?: boolean, addEventListener: Function, removeEventListener: Function } | undefined} connection.document
 * @param {{ addEventListener: Function, removeEventListener: Function } | undefined} connection.window
 * @param {boolean} [connection.reconnect]
 */
function keepConnected({ path, purpose, open, droppedEvent, request, document, window, reconnect = true }) {
  const listeners = new Map();
  let current = null;
  let timer = null;
  let delay = FIRST_RETRY_MS;
  let attempt = 0;
  let closed = false;

  function onOpened() {
    delay = FIRST_RETRY_MS;
  }

  function onDropped() {
    if (!reconnect) {
      closed = true;
      return;
    }
    drop();
    if (timer !== null || closed) return;
    timer = setTimeout(() => {
      timer = null;
      void connect();
    }, delay);
    delay = Math.min(delay * 2, LAST_RETRY_MS);
  }

  function drop(code, reason) {
    if (!current) return;
    const lost = current;
    current = null;
    lost.removeEventListener("open", onOpened);
    lost.removeEventListener(droppedEvent, onDropped);
    for (const [event, handlers] of listeners) {
      for (const handler of handlers) lost.removeEventListener(event, handler);
    }
    lost.close(code, reason);
  }

  async function connect() {
    const mine = ++attempt;
    const ticket = await requestConnectionTicket(purpose, request);
    if (closed || mine !== attempt) return;
    drop();
    current = open(ticketedUrl(path, ticket));
    current.addEventListener("open", onOpened);
    current.addEventListener(droppedEvent, onDropped);
    for (const [event, handlers] of listeners) {
      for (const handler of handlers) current.addEventListener(event, handler);
    }
  }

  function onAvailable() {
    if (closed || timer === null || document?.hidden) return;
    clearTimeout(timer);
    timer = null;
    void connect();
  }

  if (reconnect) {
    document?.addEventListener("visibilitychange", onAvailable);
    window?.addEventListener("online", onAvailable);
  }
  void connect();

  return Object.freeze({
    /**
     * Listens to the connection's event, across reconnections; returns the function that stops.
     * @param {string} event
     * @param {(event: Event) => void} handler
     */
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(handler);
      current?.addEventListener(event, handler);
      return () => {
        listeners.get(event)?.delete(handler);
        current?.removeEventListener(event, handler);
      };
    },
    /** The open connection, or null while it reconnects. */
    get connection() {
      return current;
    },
    /**
     * Closes the connection for good, with a WebSocket's close code and reason when given.
     * @param {number} [code]
     * @param {string} [reason]
     */
    close(code, reason) {
      closed = true;
      clearTimeout(timer);
      timer = null;
      document?.removeEventListener("visibilitychange", onAvailable);
      window?.removeEventListener("online", onAvailable);
      drop(code, reason);
    }
  });
}

export { keepConnected, requestWithPageClient };
