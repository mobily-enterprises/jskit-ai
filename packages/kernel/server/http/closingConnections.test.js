import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { createInstalledRuntime } from "@jskit-ai/kernel/server/platform";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

// mobilynet's release 5 restart (1 Dec 2026) waited out its 75 s deadline with every request answered and no feature
// stopped: a keep-alive connection answered after the close began stayed open Fastify's keepAliveTimeout (72 s), and
// the server's close, which runs before every feature's shutdown, waited for it.
test("an answer sent after the server's close began says Connection: close, so the close ends once it is sent", async (t) => {
  const appRoot = await mkdtemp(path.join(tmpdir(), "jskit-closing-connections-"));
  t.after(() => rm(appRoot, { recursive: true, force: true }));
  await writeFile(path.join(appRoot, "package.json"), JSON.stringify({ name: "fixture-app", private: true }));
  const fastify = Fastify();
  const installed = await createInstalledRuntime({ appRoot, env: { APP_ENV: "test" }, fastify, logger: silentLogger });
  let reached;
  const underWay = new Promise((resolve) => { reached = resolve; });
  let answer;
  const answering = new Promise((resolve) => { answer = resolve; });
  // A request under way when the stop begins, such as a host's long poll.
  fastify.get("/api/long-poll", async () => {
    reached();
    await answering;
    return { ok: true };
  });
  await fastify.listen({ port: 0, host: "127.0.0.1" });

  const connection = net.connect(fastify.server.address().port, "127.0.0.1");
  const closed = once(connection, "close");
  let received = "";
  connection.on("data", (data) => { received += data; });
  connection.write("GET /api/long-poll HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n");
  await underWay;
  const closing = fastify.close();
  t.after(async () => {
    connection.destroy();
    await closing;
  });
  // The close has begun once the server takes no new connection: its preClose hooks ran, and server.close() closed
  // the connections idle then. An answer sent in that same instant can be cut off with its connection.
  while (fastify.server.listening) await new Promise((resolve) => setImmediate(resolve));
  answer();
  const outcome = await Promise.race([
    closing.then(() => "closed"),
    once(AbortSignal.timeout(5_000), "abort").then(() => "still waiting after 5 s for the keep-alive connection")
  ]);
  assert.equal(outcome, "closed");
  // The client reads the answer before its connection's close, which can come after the server's close has ended.
  await closed;
  assert.match(received, /^HTTP\/1\.1 200 /u);
  assert.match(received, /\r\nconnection: close\r\n/iu);
  assert.equal(installed.runtime.diagnostics().lifecycleState, "stopped", "every feature stopped");
});
