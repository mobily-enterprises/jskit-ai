// Two servers of one application behind a router that sends each request to either, sharing the application's
// database, as Mercbot's instances share PostgreSQL. Each server starts the kernel's HTTP runtime with the providers
// this package declares (package.json `jskit.runtime.server.providers`), as an installed runtime loads them, less
// DatabaseProvider itself: the test's own Knex stands for `runtime.database`. The database first runs the migrations
// this package declares (`jskit.migrations.directories`), as an application's setup runs them.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { HttpProvider } from "@jskit-ai/kernel/server/http";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { RATE_LIMITS_TABLE, createDatabaseRateLimits } from "../../src/server/rateLimits.js";

const PACKAGE_ROOT = new URL("../../", import.meta.url);
const LIMIT = Object.freeze({ max: 3, timeWindow: 60_000 });

async function packageManifest() {
  return JSON.parse(await readFile(new URL("package.json", PACKAGE_ROOT), "utf8")).jskit;
}

/** The server providers this package declares, less the one that opens the database. */
async function declaredProviders() {
  const providers = [];
  for (const { entrypoint, export: exportName } of (await packageManifest()).runtime.server.providers) {
    const provider = (await import(new URL(entrypoint, PACKAGE_ROOT).href))[exportName];
    if (provider.id !== "runtime.database") providers.push(provider);
  }
  return providers;
}

/**
 * Runs the migrations this package declares on `knex`, if it declares any.
 * @param {import("knex").Knex} knex
 */
async function migrateDeclaredTables(knex) {
  const directories = (await packageManifest()).migrations?.directories ?? [];
  if (directories.length > 0) {
    await knex.migrate.latest({
      directory: directories.map((directory) => fileURLToPath(new URL(directory, PACKAGE_ROOT))),
      loadExtensions: [".cjs"]
    });
  }
}

const LimitedRoutesFeature = defineProvider({
  id: "feature.shared-rate-limit-proof",
  requires: { http: "runtime.http" },
  /** @param {{ http: import("@jskit-ai/kernel/server/types").RuntimeHttp }} capabilities */
  setup({ http }) {
    http.router.post("/api/limited", { rateLimit: LIMIT }, async () => ({ ok: true }));
    http.router.post("/api/also-limited", { rateLimit: LIMIT }, async () => ({ ok: true }));
    return {};
  }
});

/**
 * One server of the application, started on `knex` as its database, and stopped after the test.
 * @param {import("node:test").TestContext} t
 * @param {import("knex").Knex} knex
 */
async function startServer(t, knex) {
  const app = Fastify();
  const runtime = createCapabilityRuntime({
    inputs: {
      "runtime.logger": silentLogger,
      "runtime.fastify": app,
      "runtime.env": Object.freeze({ APP_ENV: "test" }),
      "runtime.database": Object.freeze({ driver: Object.freeze({ DIALECT_ID: knex.client.config.client }), knex })
    },
    providers: [EventProvider, ActionProvider, HttpProvider, LimitedRoutesFeature, ...(await declaredProviders())]
  });
  await runtime.start();
  t.after(async () => {
    await runtime.shutdown();
    await app.close();
  });
  return app;
}

/**
 * Two servers sharing `knex`, its tables migrated.
 * @param {import("node:test").TestContext} t
 * @param {import("knex").Knex} knex
 */
async function startTwoServers(t, knex) {
  await migrateDeclaredTables(knex);
  return [await startServer(t, knex), await startServer(t, knex)];
}

function post(server, url, remoteAddress) {
  return server.inject({ method: "POST", url, remoteAddress }).then((response) => response.statusCode);
}

/**
 * Hits from one address alternate between the servers: the fourth overall is refused on whichever server takes it,
 * while another address and another limited route keep counts of their own.
 * @param {import("node:test").TestContext} t
 * @param {import("knex").Knex} knex
 */
async function proveAlternatingHitsShareOneCount(t, knex) {
  const [first, second] = await startTwoServers(t, knex);
  const statuses = [];
  for (const server of [first, second, first, second, first]) {
    statuses.push(await post(server, "/api/limited", "203.0.113.10"));
  }
  assert.deepEqual(statuses, [200, 200, 200, 429, 429], "max 3 across both servers, not 3 on each");
  assert.equal(await post(second, "/api/limited", "203.0.113.11"), 200, "another address has its own count");
  assert.equal(await post(first, "/api/also-limited", "203.0.113.10"), 200, "another route has its own count");
}

/**
 * Hits from one address sent to both servers at once all count: exactly the limit is let through.
 * @param {import("node:test").TestContext} t
 * @param {import("knex").Knex} knex
 */
async function proveConcurrentHitsCountExactly(t, knex) {
  const [first, second] = await startTwoServers(t, knex);
  const servers = [first, second, first, second, first, second, first, second, first, second];
  const statuses = await Promise.all(servers.map((server) => post(server, "/api/limited", "198.51.100.20")));
  assert.equal(statuses.filter((status) => status === 200).length, LIMIT.max, `statuses ${statuses.join(", ")}`);
  assert.equal(statuses.filter((status) => status === 429).length, servers.length - LIMIT.max);
}

/**
 * A window that ended starts again at its next hit, and the cleanup deletes the windows that ended, only those.
 * @param {import("knex").Knex} knex
 */
async function proveEndedWindowsRestartAndAreDeleted(knex) {
  await migrateDeclaredTables(knex);
  let current = 1_000_000;
  const rateLimits = createDatabaseRateLimits({ knex, logger: silentLogger, now: () => current });
  assert.deepEqual(await rateLimits.hit("POST /api/limited 192.0.2.1", 60_000), { hits: 1, ttlMs: 60_000 });
  assert.deepEqual(await rateLimits.hit("POST /api/limited 192.0.2.2", 120_000), { hits: 1, ttlMs: 120_000 });
  current += 59_999;
  assert.deepEqual(await rateLimits.hit("POST /api/limited 192.0.2.1", 60_000), { hits: 2, ttlMs: 1 });
  current += 1;
  assert.deepEqual(await rateLimits.hit("POST /api/limited 192.0.2.1", 60_000), { hits: 1, ttlMs: 60_000 });

  current += 60_000;
  assert.equal(await rateLimits.deleteExpired(), 2, "both windows have ended");
  assert.equal(Number((await knex(RATE_LIMITS_TABLE).count({ rows: "*" }))[0].rows), 0);
  await rateLimits.hit("POST /api/limited 192.0.2.3", 60_000);
  assert.equal(await rateLimits.deleteExpired(), 0, "a window still open is kept");
}

export { migrateDeclaredTables, proveAlternatingHitsShareOneCount, proveConcurrentHitsCountExactly, proveEndedWindowsRestartAndAreDeleted };
