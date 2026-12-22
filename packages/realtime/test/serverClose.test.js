import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { createInstalledRuntime } from "@jskit-ai/kernel/server/platform";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createSocketIoClient } from "../src/client/runtime.js";
import { RealtimeProvider } from "../src/server/RealtimeProvider.js";

// An app's restart with an open page waited out its 75 s deadline with every request answered and no feature
// stopped: an open page's Socket.IO WebSocket held the server's close, which runs before every feature's shutdown, and
// realtime closed its WebSockets only at its own shutdown.
test("a JSKIT app with realtime closes at once with a page's WebSocket open, and the page sees its transport close", async (t) => {
  const appRoot = await mkdtemp(path.join(tmpdir(), "jskit-realtime-close-"));
  t.after(() => rm(appRoot, { recursive: true, force: true }));
  await writeFile(path.join(appRoot, "package.json"), JSON.stringify({ name: "fixture-app", private: true }));
  const fastify = Fastify();
  const installed = await createInstalledRuntime({
    appRoot, env: { APP_ENV: "test" }, fastify, logger: silentLogger, providers: [RealtimeProvider]
  });
  await fastify.listen({ port: 0, host: "127.0.0.1" });
  const url = `http://127.0.0.1:${fastify.server.address().port}`;
  const page = createSocketIoClient({ url, options: { transports: ["websocket"], reconnection: false } });
  await once(page, "connect", { signal: AbortSignal.timeout(5_000) });
  const disconnected = once(page, "disconnect");

  const closing = fastify.close();
  t.after(async () => {
    page.disconnect();
    await closing;
  });
  const outcome = await Promise.race([
    closing.then(() => "closed"),
    once(AbortSignal.timeout(5_000), "abort").then(() => "still waiting after 5 s for the page's WebSocket")
  ]);
  assert.equal(outcome, "closed");
  // A transport close, not a server disconnect, so the browser's own Socket.IO reconnection reaches the next server.
  assert.equal((await disconnected)[0], "transport close");
  assert.equal(installed.runtime.diagnostics().lifecycleState, "stopped", "every feature stopped");
});

test("an app's own upgrade route is declared in config.realtime.upgradePaths, and keeps the upgrades it takes after a check", async (t) => {
  const appRoot = await mkdtemp(path.join(tmpdir(), "jskit-realtime-upgrade-paths-"));
  t.after(() => rm(appRoot, { recursive: true, force: true }));
  await writeFile(path.join(appRoot, "package.json"), JSON.stringify({ name: "fixture-app", private: true }));
  const fastify = Fastify();
  await createInstalledRuntime({ appRoot, config: { realtime: { upgradePaths: ["/vnc"] } }, env: { APP_ENV: "test" }, fastify,
    logger: silentLogger, providers: [RealtimeProvider] });
  // A route that answers only once its access check ends, without touching the connection before.
  fastify.server.on("upgrade", (request, socket) => {
    if (request.url !== "/vnc") return;
    setTimeout(() => socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"), 50);
  });
  await fastify.listen({ port: 0, host: "127.0.0.1" });
  t.after(() => fastify.close());
  const client = connect(fastify.server.address().port, "127.0.0.1");
  client.setEncoding("utf8");
  let answer = "";
  client.on("data", (chunk) => { answer += chunk; });
  await once(client, "connect");
  client.write("GET /vnc HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  await once(client, "end");
  client.destroy();
  assert.match(answer, /^HTTP\/1\.1 101 /u);
});
