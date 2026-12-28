import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { WebSocketServer } from "ws";
import { CodexAppServerJsonRpcClient } from "../src/server/conversation/codexClient.js";

test("unexpected WebSocket closure reports observation loss; explicit close does not", async () => {
  const server = new WebSocketServer({ port: 0 });
  const connected = new Promise((resolve) => server.once("connection", resolve));
  const lost = Promise.withResolvers();
  const errors = [];
  const client = new CodexAppServerJsonRpcClient({
    endpoint: `ws://127.0.0.1:${server.address().port}`,
    onDisconnect(error) { errors.push(error); lost.resolve(); }
  });
  try {
    await client.connect();
    (await connected).terminate();
    await lost.promise;
    assert.equal(client.isOpen(), false);
    assert.equal(errors.length, 1);
    await client.connect();
    client.close();
    assert.equal(errors.length, 1);
  } finally {
    client.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  }
});

class Socket extends EventEmitter {
  constructor() { super(); queueMicrotask(() => this.emit("open")); }
  close() { this.emit("close"); }
  send() {}
}

test("obsolete socket messages, errors and closure cannot affect its replacement", async () => {
  const errors = [];
  const notifications = [];
  const client = new CodexAppServerJsonRpcClient({
    endpoint: "ws://fixture", WebSocketImpl: Socket, onDisconnect: (error) => errors.push(error)
  });
  try {
    await client.connect();
    const old = client.socket;
    client.close();
    await client.connect();
    client.subscribe((event) => notifications.push(event));
    const pending = client.request("read");
    old.emit("message", JSON.stringify({ id: 1, result: "obsolete" }));
    old.emit("message", JSON.stringify({ method: "obsolete" }));
    old.emit("error", new Error("obsolete"));
    old.emit("close");
    client.socket.emit("message", JSON.stringify({ id: 1, result: "current" }));
    assert.equal(await pending, "current");
    assert.deepEqual(notifications, []);
    assert.deepEqual(errors, []);
  } finally { client.close(); }
});

for (const message of ["invalid JSON", "null"]) test(`unreadable output (${message}) disconnects instead of silently losing observation`, async () => {
  const errors = [];
  const client = new CodexAppServerJsonRpcClient({
    endpoint: "ws://fixture", WebSocketImpl: Socket, onDisconnect: (error) => errors.push(error)
  });
  await client.connect();
  client.socket.emit("message", message);
  assert.equal(errors.length, 1);
  assert.equal(client.isOpen(), false);
});

 test("closing during connection rejects readiness instead of leaving it pending", async () => {
  class PendingSocket extends EventEmitter {
    close() { this.emit("close"); }
  }
  const client = new CodexAppServerJsonRpcClient({ endpoint: "ws://fixture", WebSocketImpl: PendingSocket });
  const connected = client.connect();
  client.close();
  await assert.rejects(connected, /closed before it opened/);
  assert.equal(client.isOpen(), false);
});

test("transport failure preserves its error code for pending requests", async () => {
  const client = new CodexAppServerJsonRpcClient({ endpoint: "ws://fixture", WebSocketImpl: Socket, maxMessageBytes: 100 });
  await client.connect();
  const result = client.request("read");
  client.socket.emit("message", "x".repeat(101));
  await assert.rejects(result, { code: "assistant_codex_app_server_message_too_large" });
  assert.equal(client.isOpen(), false);
});

test("outgoing messages over the limit fail with the transport-limit code", async () => {
  const client = new CodexAppServerJsonRpcClient({ endpoint: "ws://fixture", WebSocketImpl: Socket, maxMessageBytes: 10 });
  await client.connect();
  assert.throws(() => client.send({ payload: "x".repeat(20) }), {
    code: "assistant_codex_app_server_message_too_large",
    message: "Codex app-server message exceeded the configured transport limit."
  });
});

test("message and timeout limits accept only positive integers", () => {
  for (const invalid of [0, -1, 1.5, "abc", Number.NaN]) {
    const client = new CodexAppServerJsonRpcClient({ maxMessageBytes: invalid, requestTimeoutMs: invalid });
    assert.equal(client.maxMessageBytes, Number.POSITIVE_INFINITY);
    assert.equal(client.requestTimeoutMs, 60_000);
  }
  const client = new CodexAppServerJsonRpcClient({ maxMessageBytes: 512, requestTimeoutMs: 25 });
  assert.equal(client.maxMessageBytes, 512);
  assert.equal(client.requestTimeoutMs, 25);
});

/** A socket that keeps what the client sends, parsed. */
class RecordingSocket extends Socket {
  constructor() { super(); this.sent = []; }
  send(text) { this.sent.push(JSON.parse(text)); }
}

test("a request Codex never answers times out, and a cancelled one stops waiting, each leaving nothing pending", async (t) => {
  const client = new CodexAppServerJsonRpcClient({ endpoint: "ws://fixture", WebSocketImpl: RecordingSocket, requestTimeoutMs: 25 });
  await client.connect();
  t.after(() => client.close());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const unanswered = client.request("thread/read");
  t.mock.timers.tick(24);
  assert.equal(client.pendingRequests.size, 1, "still waiting within its time");
  t.mock.timers.tick(1);
  await assert.rejects(unanswered, { message: "Codex app-server request timed out: thread/read" });
  assert.equal(client.pendingRequests.size, 0);
  // Codex's late answer to the timed-out request is ignored: no notification, and the connection stays open.
  const notifications = [];
  client.subscribe((event) => notifications.push(event));
  client.socket.emit("message", JSON.stringify({ id: client.socket.sent[0].id, result: "late" }));
  assert.deepEqual(notifications, []);
  assert.equal(client.isOpen(), true);

  const controller = new AbortController();
  const cancelled = client.request("turn/start", {}, { signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError", code: "ABORT_ERR", method: "turn/start",
    message: "Codex app-server request was cancelled: turn/start" });
  assert.equal(client.pendingRequests.size, 0);
  t.mock.timers.tick(25);
  await assert.rejects(client.request("model/list", {}, { signal: AbortSignal.abort() }), { code: "ABORT_ERR", method: "model/list" },
    "an already cancelled request is not sent");
  assert.deepEqual(client.socket.sent.map((message) => message.method), ["thread/read", "turn/start"]);
});

test("a server request is answered with the handler's result, -32601 with no handler, or the handler's error", async () => {
  const client = new CodexAppServerJsonRpcClient({ endpoint: "ws://fixture", WebSocketImpl: RecordingSocket });
  await client.connect();
  const answered = async (message) => {
    const before = client.socket.sent.length;
    client.socket.emit("message", JSON.stringify(message));
    while (client.socket.sent.length === before) await new Promise((resolve) => setImmediate(resolve));
    return client.socket.sent.at(-1);
  };
  try {
    assert.deepEqual(await answered({ id: "a", method: "item/tool/requestUserInput", params: {} }), { id: "a", error: { code: -32601,
      message: "Codex app-server client does not handle server request: item/tool/requestUserInput" } });
    client.setRequestHandler(async ({ id, method, params }) => ({ handled: [id, method, params] }));
    assert.deepEqual(await answered({ id: 2, method: "item/tool/call", params: { tool: "search" } }),
      { id: 2, result: { handled: [2, "item/tool/call", { tool: "search" }] } });
    client.setRequestHandler(async () => { throw Object.assign(new Error("The tool is unavailable."), { code: "tool_missing" }); });
    assert.deepEqual(await answered({ id: 3, method: "item/tool/call" }), { id: 3, error: { code: -32000, message: "The tool is unavailable." } },
      "a handler error without a JSON-RPC code is a server error");
    client.setRequestHandler(async () => { throw Object.assign(new Error(""), { code: -32602 }); });
    assert.deepEqual(await answered({ id: 4, method: "item/tool/call" }), { id: 4, error: { code: -32602,
      message: "Codex app-server client request failed." } });
  } finally { client.close(); }
});
