import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { authPolicyPlugin } from "@jskit-ai/auth-core/server/lib/plugin";
import { requireTestDatabase } from "@jskit-ai/database-runtime/server/testDatabases";
import { startLocalAuthRecords } from "./localAuthRuntime.js";

const TABLE = "auth_local_connection_tickets";

/**
 * One server of a deployment: auth-core's auth policy with the ticket store a start of local sign-in's database backend
 * on `knex` provides, as AuthPolicyProvider takes it, and a route that asks for a ticket and a stream that spends one.
 * @param {import("node:test").TestContext} context
 * @param {import("knex").Knex} knex
 */
async function server(context, knex) {
  const { connectionTickets } = await startLocalAuthRecords(knex);
  const app = Fastify();
  context.after(() => app.close());
  await authPolicyPlugin({
    async resolveActor(request) {
      return request.cookies.sid === "s1"
        ? { authenticated: true, actor: { id: "u1" }, credentials: "cookies", sessionId: "s1" }
        : { authenticated: false, actor: null };
    },
    hasPermission() {
      return true;
    }
  }, { appEnv: "test", connectionTicketStore: connectionTickets })(app);
  app.get("/api/ticket", { config: { authPolicy: "required" } }, async (request) => ({
    ticket: await request.issueConnectionTicket("events")
  }));
  app.get("/api/events", { config: { authPolicy: "required" } }, (request) => ({ user: request.user.id }));
  return Object.freeze({
    app,
    connectionTickets,
    async issue() {
      return (await app.inject({ method: "GET", url: "/api/ticket", cookies: { sid: "s1" } })).json().ticket;
    },
    open(ticket) {
      return app.inject({ method: "GET", url: `/api/events?jskit_ticket=${ticket}` });
    }
  });
}

/**
 * Registers the tests on the migrated database `open(context, suffix)` answers (`{ knex }`).
 * @param {(context: import("node:test").TestContext, suffix: string) => Promise<{ knex: import("knex").Knex }>} open
 * @param {{ database?: boolean, skip?: string | false }} [options] `database`: the records need TEST_DB_NAME.
 */
function connectionTicketCases(open, { database = false, skip = false } = {}) {
  test("two servers on one database: a ticket asked for on one opens a stream on the other, once, and never once expired", { skip }, async (context) => {
    if (database) requireTestDatabase(process.env);
    const { knex } = await open(context, "da_local_tickets");
    const [first, second] = [await server(context, knex), await server(context, knex)];

    const ticket = await first.issue();
    const [row] = await knex(TABLE).select("id", "purpose", "credentials");
    assert.match(row.id, /^[0-9a-f]{64}$/u, "the row is keyed by the ticket's hash");
    assert.notEqual(row.id, ticket);
    assert.equal(row.purpose, "events");
    assert.deepEqual(JSON.parse(row.credentials), { app: false, authorization: "", cookie: "sid=s1" });

    const stream = await second.open(ticket);
    assert.equal(stream.statusCode, 200, stream.body);
    assert.deepEqual(stream.json(), { user: "u1" });
    for (const again of [await second.open(ticket), await first.open(ticket)]) {
      assert.equal(again.statusCode, 401);
      assert.equal(again.json().code, "auth.ticket.invalid", "spent on every server");
    }
    assert.equal((await knex(TABLE).count({ count: "*" }))[0].count * 1, 0, "a spent ticket leaves no row");

    const late = await first.issue();
    await knex(TABLE).update({ expires_at: Date.now() - 1000 });
    const expired = await second.open(late);
    assert.equal(expired.statusCode, 401);
    assert.equal(expired.json().code, "auth.ticket.invalid");
  });

  test("of two takes of one ticket at once, on two servers, only one answers it", { skip }, async (context) => {
    if (database) requireTestDatabase(process.env);
    const { knex } = await open(context, "da_local_ticket_race");
    const [first, second] = [await server(context, knex), await server(context, knex)];
    for (let round = 0; round < 5; round += 1) {
      const ticket = await first.issue();
      const statuses = (await Promise.all([first.open(ticket), second.open(ticket)])).map((reply) => reply.statusCode).sort();
      assert.deepEqual(statuses, [200, 401], `round ${round}`);
    }
  });

  test("each new ticket clears the expired ones, and only those, by their expiry's index", { skip }, async (context) => {
    if (database) requireTestDatabase(process.env);
    const { knex } = await open(context, "da_local_ticket_sweep");
    const first = await server(context, knex);
    const kept = await first.issue();
    await first.issue();
    await first.issue();
    const [live] = await knex(TABLE).pluck("id");
    await knex(TABLE).whereNot("id", live).update({ expires_at: Date.now() - 1000 });

    await first.issue();
    const left = await knex(TABLE).pluck("id");
    assert.equal(left.length, 2, "the two expired rows are gone; the live one and the new one stay");
    assert.ok(left.includes(live));
    // The sweep is one DELETE on expires_at, which the table indexes, so it reads the expired rows, not the history.
    const indexed = await knex.raw(
      knex.client.config.client === "pg"
        ? "SELECT indexname AS name FROM pg_indexes WHERE tablename = ?"
        : knex.client.config.client === "better-sqlite3" ? "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?"
          : "SELECT INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?",
      [TABLE]
    );
    const names = (indexed.rows ?? (Array.isArray(indexed[0]) ? indexed[0] : indexed)).map((index) => index.name);
    assert.ok(names.includes("idx_auth_local_connection_tickets_expires"), names.join());
    assert.ok(kept);
  });
}

export { connectionTicketCases };
