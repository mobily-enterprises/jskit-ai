import assert from "node:assert/strict";
import test from "node:test";
import { createConnectionTickets } from "../src/server/lib/connectionTickets.js";

test("a connection ticket carries the issuing request's credentials once, for its purpose, for 30 seconds", () => {
  let clock = 1_000_000;
  const tickets = createConnectionTickets({ now: () => clock });
  const app = { headers: { authorization: "Bearer a1" }, authCredentials: "app" };
  const browser = { headers: { cookie: "session=s1" }, authCredentials: "cookies" };

  const appTicket = tickets.issue(app, "events");
  assert.deepEqual(tickets.take(appTicket, "events"), { app: true, authorization: "Bearer a1", cookie: "" });
  assert.equal(tickets.take(appTicket, "events"), null, "single use");

  const browserTicket = tickets.issue(browser, "socket");
  assert.equal(tickets.take(browserTicket, "events"), null, "another purpose is refused, and spends the ticket");
  assert.equal(tickets.take(browserTicket, "socket"), null);

  const late = tickets.issue(browser, "events");
  clock += 30_001;
  assert.equal(tickets.take(late, "events"), null, "expired");
  assert.equal(tickets.take("made-up", "events"), null);
  assert.throws(() => tickets.issue(browser, "anything"), /events or socket/u);
});
