import assert from "node:assert/strict";
import test from "node:test";
import { openEventStream } from "../src/client/lib/eventStream.js";
import { frameUrl, signedUrl, signedUrls } from "../src/client/lib/signedUrl.js";
import { openWebSocket } from "../src/client/lib/webSocket.js";

/** A connection that records its address and whether it was closed. */
class FakeConnection extends EventTarget {
  constructor(url) {
    super();
    this.url = url;
    this.closed = false;
    this.readyState = 1;
    this.sent = [];
  }

  close() {
    this.closed = true;
  }

  send(data) {
    this.sent.push(data);
  }
}

/** A ticket route that answers t1, t2, … and records each purpose. */
function ticketRoute() {
  const asked = [];
  return {
    asked,
    request: async (path, options) => {
      asked.push([path, options.body.purpose]);
      return { ticket: `t${asked.length}` };
    }
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("an event stream signs in with a fresh ticket on every connection, keeps its listeners, and reconnects when dropped", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const opened = [];
  const tickets = ticketRoute();
  const stream = openEventStream("/api/things/events?since=4", {
    createEventSource: (url, init) => {
      assert.deepEqual(init, { withCredentials: true });
      const source = new FakeConnection(url);
      opened.push(source);
      return source;
    },
    request: tickets.request
  });
  const received = [];
  stream.on("message", (event) => received.push(event.data));
  await settle();
  assert.equal(opened[0].url, "/api/things/events?since=4&jskit_ticket=t1");
  opened[0].dispatchEvent(Object.assign(new Event("message"), { data: "one" }));

  opened[0].dispatchEvent(new Event("error"));
  assert.equal(opened[0].closed, true, "EventSource's own retry would present the spent ticket");
  assert.equal(stream.connection, null);
  t.mock.timers.tick(1_000);
  await settle();
  assert.equal(opened[1].url, "/api/things/events?since=4&jskit_ticket=t2");
  opened[1].dispatchEvent(Object.assign(new Event("message"), { data: "two" }));
  assert.deepEqual(received, ["one", "two"]);
  assert.deepEqual(tickets.asked, [["/api/session/ticket", "events"], ["/api/session/ticket", "events"]]);

  stream.close();
  assert.equal(opened[1].closed, true);
  opened[1].dispatchEvent(new Event("error"));
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(opened.length, 2, "a closed stream never reconnects");
});

test("a page that comes back reconnects at once, without waiting out the delay", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = new EventTarget();
  page.hidden = false;
  const previous = globalThis.document;
  globalThis.document = page;
  t.after(() => {
    globalThis.document = previous;
  });
  const opened = [];
  const stream = openEventStream("/api/feed", {
    createEventSource: (url) => opened.push(new FakeConnection(url)) && opened.at(-1),
    request: ticketRoute().request
  });
  t.after(() => stream.close());
  await settle();
  opened[0].dispatchEvent(new Event("error"));
  page.dispatchEvent(new Event("visibilitychange"));
  await settle();
  assert.equal(opened.length, 2);
  assert.equal(opened[1].url, "/api/feed?jskit_ticket=t2");
});

test("a signed-out page's stream goes without a ticket", async () => {
  const opened = [];
  const stream = openEventStream("/api/public/events", {
    createEventSource: (url) => opened.push(new FakeConnection(url)) && opened.at(-1),
    request: async () => {
      throw Object.assign(new Error("Authentication required."), { status: 401 });
    }
  });
  await settle();
  stream.close();
  assert.equal(opened[0].url, "/api/public/events");
});

test("a WebSocket asks for a socket ticket, connects over ws or wss, sends only while open and reconnects on close", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const previous = globalThis.location;
  globalThis.location = { href: "https://app.example.com/home" };
  t.after(() => {
    globalThis.location = previous;
  });
  const opened = [];
  const tickets = ticketRoute();
  const socket = openWebSocket("/api/live", {
    createWebSocket: (url) => opened.push(new FakeConnection(url)) && opened.at(-1),
    request: tickets.request
  });
  t.after(() => socket.close());
  assert.equal(socket.send("early"), false, "nothing is sent before the socket opens");
  await settle();
  assert.equal(opened[0].url, "wss://app.example.com/api/live?jskit_ticket=t1");
  assert.equal(socket.send("hello"), true);
  assert.deepEqual(opened[0].sent, ["hello"]);
  opened[0].dispatchEvent(new Event("close"));
  t.mock.timers.tick(1_000);
  await settle();
  assert.equal(opened[1].url, "wss://app.example.com/api/live?jskit_ticket=t2");
  assert.deepEqual(tickets.asked.map(([, purpose]) => purpose), ["socket", "socket"]);
});

test("a WebSocket without reconnect is its caller's one socket: its close listeners hear the drop and nothing reopens it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const previous = globalThis.location;
  globalThis.location = { href: "https://app.example.com/home" };
  t.after(() => {
    globalThis.location = previous;
  });
  const opened = [];
  const tickets = ticketRoute();
  const socket = openWebSocket("/api/voice", {
    createWebSocket: (url) => opened.push(new FakeConnection(url)) && opened.at(-1),
    request: tickets.request,
    reconnect: false
  });
  const drops = [];
  socket.on("close", () => drops.push("close"));
  await settle();
  assert.equal(opened[0].url, "wss://app.example.com/api/voice?jskit_ticket=t1");
  opened[0].readyState = 3;
  opened[0].dispatchEvent(new Event("close"));
  assert.deepEqual(drops, ["close"]);
  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(opened.length, 1, "the caller recovers it, not the helper");
  socket.close(1000, "done");
  assert.equal(opened[0].closed, true);
});

test("signedUrl asks the server to sign a path, with its lifetime when given", async () => {
  const asked = [];
  const request = async (path, options) => {
    asked.push([path, options.body]);
    return { url: `${options.body.path}?jskit_link=abc.def` };
  };
  assert.equal(await signedUrl("/api/invoices/7/pdf", { request }), "/api/invoices/7/pdf?jskit_link=abc.def");
  await signedUrl("/api/invoices/7/pdf", { ttl: 600, request });
  await frameUrl("/reports/7?tab=a", { request });
  assert.deepEqual(asked, [
    ["/api/session/link", { path: "/api/invoices/7/pdf" }],
    ["/api/session/link", { path: "/api/invoices/7/pdf", ttlSeconds: 600 }],
    ["/api/session/link", { path: "/api/session/frame?to=%2Freports%2F7%3Ftab%3Da" }]
  ]);
});

test("signedUrls signs many paths in one request per 100, whatever their number, and answers each path's link", async () => {
  const asked = [];
  const request = async (path, options) => {
    asked.push([path, options.body.paths.length, options.body.ttlSeconds]);
    return { urls: Object.fromEntries(options.body.paths.map((each) => [each, `${each}?jskit_link=s`])) };
  };
  const paths = (count) => Array.from({ length: count }, (_, index) => `/api/pictures/${index}`);
  const three = await signedUrls(paths(3), { request });
  assert.equal(three.get("/api/pictures/2"), "/api/pictures/2?jskit_link=s");
  assert.equal(asked.length, 1);
  asked.length = 0;
  const ninety = await signedUrls([...paths(90), ...paths(90)], { ttl: 600, request });
  assert.equal(ninety.size, 90, "each path once");
  assert.deepEqual(asked, [["/api/session/links", 90, 600]], "the same one request as for 3");
  asked.length = 0;
  assert.equal((await signedUrls(paths(120), { request })).size, 120);
  assert.deepEqual(asked.map(([, count]) => count), [100, 20], "at most 100 to a request");
  asked.length = 0;
  assert.equal((await signedUrls([], { request })).size, 0);
  assert.deepEqual(asked, [], "none for none");
});
