import { randomBytes } from "node:crypto";

// A connection that cannot send headers (an EventSource, a raw WebSocket) authenticates with a ticket in its address
// instead of its credentials: a random, single-use key, good for 30 seconds, that the server keeps with the credentials
// of the request that asked for it. Where they are kept is the ticket store's: by default this process's memory, which
// serves one server only. A deployment of several servers without sticky routing gives every server one shared store
// (the `auth.connection-tickets` capability, such as local auth's database backend provides), or a stream's request
// that reaches another server than its ticket's is refused.

const TICKET_TTL_MS = 30_000;
const PURPOSES = Object.freeze(["events", "socket"]);

/**
 * Tickets kept in this process's memory: one server's only.
 * @param {{ now?: () => number }} [options]
 * @returns {import("../types.js").ConnectionTicketStore}
 */
function createMemoryTicketStore({ now = () => Date.now() } = {}) {
  const tickets = new Map();

  function put(ticket, entry) {
    const at = now();
    for (const [key, kept] of tickets) {
      if (kept.expiresAt <= at) tickets.delete(key);
    }
    tickets.set(ticket, entry);
  }

  function take(ticket) {
    const entry = tickets.get(ticket) || null;
    tickets.delete(ticket);
    return entry;
  }

  return Object.freeze({
    put,
    take
  });
}

/**
 * Tickets kept in `store`: a shared one (`auth.connection-tickets`) for several servers, or createMemoryTicketStore().
 * @param {{ store: import("../types.js").ConnectionTicketStore, now?: () => number }} options
 */
function createConnectionTickets({ store, now = () => Date.now() }) {
  const tickets = store;

  /**
   * A ticket for one connection of this kind, carrying the request's credentials: an app's token, or a browser's
   * cookies.
   * @param {{ headers?: Record<string, unknown>, authCredentials?: string }} request
   * @param {string} purpose "events" or "socket".
   * @returns {Promise<string>}
   */
  async function issue(request, purpose) {
    if (!PURPOSES.includes(purpose)) {
      throw new TypeError(`A connection ticket is for events or socket, not ${JSON.stringify(purpose)}.`);
    }
    const app = request.authCredentials === "app";
    const ticket = randomBytes(24).toString("base64url");
    await tickets.put(ticket, {
      purpose,
      expiresAt: now() + TICKET_TTL_MS,
      credentials: {
        app,
        authorization: app ? String(request.headers?.authorization || "") : "",
        cookie: app ? "" : String(request.headers?.cookie || "")
      }
    });
    return ticket;
  }

  /**
   * The credentials a ticket carries, once: null when it is unknown, used, expired or for another purpose.
   * @param {string} ticket
   * @param {string} purpose
   */
  async function take(ticket, purpose) {
    const entry = ticket ? await tickets.take(ticket) : null;
    if (!entry || entry.expiresAt <= now() || entry.purpose !== purpose) {
      return null;
    }
    return Object.freeze({ ...entry.credentials });
  }

  return Object.freeze({
    issue,
    take
  });
}

export { createConnectionTickets, createMemoryTicketStore };
