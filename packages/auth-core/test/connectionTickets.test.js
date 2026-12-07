import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { createConnectionTickets, createMemoryTicketStore } from "../src/server/lib/connectionTickets.js";
import { authPolicyPlugin } from "../src/server/lib/plugin.js";

test("a connection ticket carries the issuing request's credentials once, for its purpose, for 30 seconds", async () => {
  let clock = 1_000_000;
  const now = () => clock;
  const tickets = createConnectionTickets({ store: createMemoryTicketStore({ now }), now });
  const app = { headers: { authorization: "Bearer a1" }, authCredentials: "app" };
  const browser = { headers: { cookie: "session=s1" }, authCredentials: "cookies" };

  const appTicket = await tickets.issue(app, "events");
  assert.deepEqual(await tickets.take(appTicket, "events"), { app: true, authorization: "Bearer a1", cookie: "" });
  assert.equal(await tickets.take(appTicket, "events"), null, "single use");

  const browserTicket = await tickets.issue(browser, "socket");
  assert.equal(await tickets.take(browserTicket, "events"), null, "another purpose is refused, and spends the ticket");
  assert.equal(await tickets.take(browserTicket, "socket"), null);

  const late = await tickets.issue(browser, "events");
  clock += 30_001;
  assert.equal(await tickets.take(late, "events"), null, "expired");
  assert.equal(await tickets.take("made-up", "events"), null);
  await assert.rejects(tickets.issue(browser, "anything"), /events or socket/u);
});

// A store kept elsewhere, as a database is: entries go in and come out as copies, never the same object.
function sharedStore() {
  const rows = new Map();
  return {
    async put(ticket, entry) {
      rows.set(ticket, JSON.stringify(entry));
    },
    async take(ticket) {
      const row = rows.get(ticket);
      rows.delete(ticket);
      return row ? JSON.parse(row) : null;
    }
  };
}

// Several servers without sticky routing: the ticket is asked for on one and its stream reaches another.
test("servers sharing a ticket store sign a stream in on any of them, with its ticket once", async (t) => {
  const store = sharedStore();
  const server = async () => {
    const app = Fastify();
    t.after(() => app.close());
    await authPolicyPlugin({
      async resolveActor(request) {
        return request.cookies.sid === "s1"
          ? { authenticated: true, actor: { id: "u1" }, credentials: "cookies", sessionId: "s1" }
          : { authenticated: false, actor: null };
      },
      hasPermission() {
        return true;
      }
    }, { appEnv: "test", connectionTicketStore: store })(app);
    app.get("/api/ticket", { config: { authPolicy: "required" } }, async (request) => ({
      ticket: await request.issueConnectionTicket("events")
    }));
    app.get("/api/events", { config: { authPolicy: "required" } }, (request) => ({ user: request.user.id }));
    return app;
  };
  const [first, second] = [await server(), await server()];

  const { ticket } = (await first.inject({ method: "GET", url: "/api/ticket", cookies: { sid: "s1" } })).json();
  const stream = await second.inject({ method: "GET", url: `/api/events?jskit_ticket=${ticket}` });
  assert.equal(stream.statusCode, 200);
  assert.deepEqual(stream.json(), { user: "u1" });
  for (const app of [first, second]) {
    const again = await app.inject({ method: "GET", url: `/api/events?jskit_ticket=${ticket}` });
    assert.equal(again.json().code, "auth.ticket.invalid", "spent on every server");
  }
  const socket = await second.inject({ method: "GET", url: "/api/ticket", cookies: { sid: "s1" } });
  assert.equal(await second.takeConnectionTicket(socket.json().ticket, "events").then((credentials) => credentials?.cookie), "sid=s1");
});
