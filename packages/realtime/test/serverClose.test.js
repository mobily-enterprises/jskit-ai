import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { createInstalledRuntime } from "@jskit-ai/kernel/server/platform";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createSocketIoClient } from "../src/client/runtime.js";
import { RealtimeProvider } from "../src/server/RealtimeProvider.js";

// mobilynet's release 5 restart (1 Dec 2026) waited out its 75 s deadline with every request answered and no feature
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
