import { keepConnected, requestWithPageClient } from "./connectionTicket.js";

/**
 * An EventSource to one of the server's paths that stays open: it signs in with a fresh ticket on each connection
 * (inside an app as on the web), reconnects when it drops and when the app resumes. EventSource's own retry would
 * present a spent ticket, so a dropped stream is closed and opened again here.
 * @param {string} path A server path such as "/api/things/events".
 * @param {object} [options]
 * @param {(url: string, init: EventSourceInit) => EventSource} [options.createEventSource]
 * @param {typeof requestWithPageClient} [options.request] Asks the server for the ticket.
 */
function openEventStream(path, {
  // readable-check: allow no-raw-network - platform object: the browser's EventSource each stream opens, at the ticketed server address keepConnected builds
  createEventSource = (url, init) => new globalThis.EventSource(url, init),
  request = requestWithPageClient
} = {}) {
  return keepConnected({
    path,
    purpose: "events",
    open: (url) => createEventSource(url, { withCredentials: true }),
    droppedEvent: "error",
    request,
    document: globalThis.document,
    window: globalThis.window
  });
}

export { openEventStream };
