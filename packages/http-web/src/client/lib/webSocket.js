import { keepConnected, requestWithPageClient } from "./connectionTicket.js";

/** The ws: or wss: address of a server URL, or of a path on the page's own server. */
function webSocketAddress(url) {
  const address = new URL(url, globalThis.location?.href);
  address.protocol = address.protocol === "https:" ? "wss:" : "ws:";
  return address.toString();
}

/**
 * A WebSocket to one of the server's paths that stays open: it signs in with a fresh ticket on each connection (inside
 * an app as on the web), reconnects when it closes and when the app resumes. `send` sends on the open socket.
 * @param {string} path A server path such as "/api/things/live".
 * @param {object} [options]
 * @param {(url: string) => WebSocket} [options.createWebSocket]
 * @param {typeof requestWithPageClient} [options.request] Asks the server for the ticket.
 */
function openWebSocket(path, {
  // readable-check: allow no-raw-network - platform object: the browser's WebSocket each socket opens, at the ticketed server address keepConnected builds
  createWebSocket = (url) => new globalThis.WebSocket(url),
  request = requestWithPageClient
} = {}) {
  const connection = keepConnected({
    path,
    purpose: "socket",
    open: (url) => createWebSocket(webSocketAddress(url)),
    droppedEvent: "close",
    request,
    document: globalThis.document,
    window: globalThis.window
  });
  return Object.freeze({
    on: connection.on,
    close: connection.close,
    get connection() {
      return connection.connection;
    },
    /**
     * Sends on the open socket; false while it reconnects, when nothing is sent.
     * @param {string | ArrayBufferLike | Blob | ArrayBufferView} data
     */
    send(data) {
      const socket = connection.connection;
      if (!socket || socket.readyState !== 1) return false;
      socket.send(data);
      return true;
    }
  });
}

export { openWebSocket };
