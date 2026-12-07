// readable-check: allow no-direct-knex - infrastructure: a ticket is taken once across servers by one DELETE whose count of removed rows says which take won, which a table resource's delete (it reads the row first and answers it) does not say

import { createHash } from "node:crypto";

const CONNECTION_TICKETS_TABLE = "auth_local_connection_tickets";

/**
 * auth-core's connection ticket store (`auth.connection-tickets`) in the database, so a ticket asked for on one server
 * signs its stream in on any server sharing the database. A row is keyed by the SHA-256 of its ticket, so the table
 * never holds a ticket that works. Its credentials stay on the server: they are the cookie or token of the request that
 * asked, kept only until the stream spends the ticket or it expires (30 seconds); each new ticket first deletes the
 * expired rows, by the expiry's index. Of two takes of one ticket at once, on one server or two, only the one whose
 * DELETE removed the row answers it.
 * @param {object} dependencies
 * @param {import("@jskit-ai/database-runtime/server/types").RuntimeDatabase} dependencies.database
 * @returns {import("@jskit-ai/auth-core/server/types").ConnectionTicketStore}
 */
function connectionTicketStore({ database }) {
  const { knex } = database;
  const key = (ticket) => createHash("sha256").update(String(ticket)).digest("hex");
  return Object.freeze({
    async put(ticket, entry) {
      await knex(CONNECTION_TICKETS_TABLE).where("expires_at", "<=", Date.now()).delete();
      await knex(CONNECTION_TICKETS_TABLE).insert({
        id: key(ticket),
        purpose: entry.purpose,
        credentials: JSON.stringify(entry.credentials),
        expires_at: entry.expiresAt
      });
    },
    async take(ticket) {
      const id = key(ticket);
      const row = await knex(CONNECTION_TICKETS_TABLE).where({ id }).first();
      if (!row || Number(await knex(CONNECTION_TICKETS_TABLE).where({ id }).delete()) !== 1) {
        return null;
      }
      return { purpose: row.purpose, expiresAt: Number(row.expires_at), credentials: JSON.parse(row.credentials) };
    }
  });
}

export { connectionTicketStore };
