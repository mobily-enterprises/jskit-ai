import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CODEX_APP_SERVER_ENDPOINT_STATUS } from "../src/server/conversation/codexProcess.js";
import { waitForCodexAppServerEndpoint } from "../src/server/conversation/codexRuntime.js";

/**
 * A Unix socket server whose `answer(connectionNumber)` says whether that connection is answered or dropped, as a
 * starting app-server drops the connections it is not yet ready for; it records how many came.
 */
async function startSocketServer(t, answer) {
  const dir = await mkdtemp(join(tmpdir(), "jskit-codex-ready-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socketPath = join(dir, "app-server.sock");
  const server = { socketPath, connections: 0 };
  const listener = createServer((socket) => {
    server.connections += 1;
    if (answer(server.connections)) {
      socket.end("ready");
    } else {
      socket.destroy();
    }
  });
  await new Promise((resolve) => listener.listen(socketPath, resolve));
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  return server;
}

/** A probe over the socket: responsive when the server answers, unreachable when it refuses or drops the connection. */
function socketProbe(socketPath) {
  return () => new Promise((resolve) => {
    const socket = createConnection(socketPath);
    socket.once("data", () => {
      socket.destroy();
      resolve(CODEX_APP_SERVER_ENDPOINT_STATUS.RESPONSIVE);
    });
    socket.once("error", () => resolve(CODEX_APP_SERVER_ENDPOINT_STATUS.UNREACHABLE));
    socket.once("close", () => resolve(CODEX_APP_SERVER_ENDPOINT_STATUS.UNREACHABLE));
  });
}

/**
 * The readiness wait on a fake clock: each real probe over the socket is recorded with the time it was given, and once
 * the wait has taken its pause after a probe that found no answer, the clock moves on by that pause.
 */
async function waitOnFakeClock(t, server, timeoutMs) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  // The wait pauses with node:timers/promises' setTimeout, bound when its module loaded: rebind it to the fake one.
  syncBuiltinESMExports();
  t.after(() => { t.mock.timers.reset(); syncBuiltinESMExports(); });
  const probes = [];
  let probed = Promise.withResolvers();
  const probe = socketProbe(server.socketPath);
  let outcome = null;
  const waiting = waitForCodexAppServerEndpoint(server.socketPath, { timeoutMs, probe: async (remainingMs) => {
    const status = await probe();
    probes.push({ at: Date.now(), remainingMs, status });
    probed.resolve();
    return status;
  } }).then((ready) => { outcome = { ready, at: Date.now() }; });
  while (!outcome) {
    await Promise.race([probed.promise, waiting]);
    probed = Promise.withResolvers();
    // The pause after a probe is taken in the same turn of the event loop that the probe's answer settles.
    await new Promise((resolve) => setImmediate(resolve));
    if (!outcome) t.mock.timers.tick(100);
  }
  return { ...outcome, probes };
}

test("a Codex app-server whose socket refuses its first connection is ready once it answers, one pause later", async (t) => {
  const server = await startSocketServer(t, (connection) => connection > 1);
  const { ready, at, probes } = await waitOnFakeClock(t, server, 10_000);
  assert.equal(ready, true);
  assert.equal(server.connections, 2);
  assert.deepEqual(probes, [
    { at: 0, remainingMs: 10_000, status: CODEX_APP_SERVER_ENDPOINT_STATUS.UNREACHABLE },
    { at: 100, remainingMs: 9_900, status: CODEX_APP_SERVER_ENDPOINT_STATUS.RESPONSIVE }
  ]);
  assert.equal(at, 100, "the second probe follows the first after one 100 ms pause, not at the deadline");
});

test("a Codex app-server whose socket never answers is not ready at the deadline, probed after a pause each time, not in a busy loop", async (t) => {
  const server = await startSocketServer(t, () => false);
  const { ready, at, probes } = await waitOnFakeClock(t, server, 600);
  assert.equal(ready, false);
  assert.equal(at, 600, "the wait ends exactly at its deadline");
  // A probe every 100 ms; the last, at the deadline, is still given at least a millisecond.
  assert.deepEqual(probes.map(({ at: probedAt, remainingMs }) => [probedAt, remainingMs]),
    [[0, 600], [100, 500], [200, 400], [300, 300], [400, 200], [500, 100], [600, 1]]);
  assert.equal(server.connections, 7);
});
