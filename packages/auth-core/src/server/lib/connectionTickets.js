import { randomBytes } from "node:crypto";

// A connection that cannot send headers (an EventSource, a raw WebSocket) authenticates with a ticket in its address
// instead of its credentials: a random, single-use key, good for 30 seconds, that the server keeps in memory with the
// credentials of the request that asked for it. Tickets live in one process, so a deployment of several servers
// routes a stream to the server that issued its ticket (sticky routing).

const TICKET_TTL_MS = 30_000;
const PURPOSES = Object.freeze(["events", "socket"]);

/** @param {{ now?: () => number }} [options] */
function createConnectionTickets({ now = Date.now } = {}) {
  const tickets = new Map();

  function forgetExpired() {
    const at = now();
    for (const [ticket, entry] of tickets) {
      if (entry.expiresAt <= at) tickets.delete(ticket);
    }
  }

  /**
   * A ticket for one connection of this kind, carrying the request's credentials: an app's token, or a browser's
   * cookies.
   * @param {{ headers?: Record<string, unknown>, authCredentials?: string }} request
   * @param {string} purpose "events" or "socket".
   */
  function issue(request, purpose) {
    if (!PURPOSES.includes(purpose)) {
      throw new TypeError(`A connection ticket is for events or socket, not ${JSON.stringify(purpose)}.`);
    }
    forgetExpired();
    const app = request.authCredentials === "app";
    const ticket = randomBytes(24).toString("base64url");
    tickets.set(ticket, {
      purpose,
      expiresAt: now() + TICKET_TTL_MS,
      credentials: Object.freeze({
        app,
        authorization: app ? String(request.headers?.authorization || "") : "",
        cookie: app ? "" : String(request.headers?.cookie || "")
      })
    });
    return ticket;
  }

  /**
   * The credentials a ticket carries, once: null when it is unknown, used, expired or for another purpose.
   * @param {string} ticket
   * @param {string} purpose
   */
  function take(ticket, purpose) {
    const entry = tickets.get(ticket);
    tickets.delete(ticket);
    if (!entry || entry.expiresAt <= now() || entry.purpose !== purpose) {
      return null;
    }
    return entry.credentials;
  }

  return Object.freeze({
    issue,
    take
  });
}

export { createConnectionTickets };
