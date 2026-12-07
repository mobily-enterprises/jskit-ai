import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createDatabaseRateLimits } from "../src/server/rateLimits.js";
import { createPackageTestKnex } from "../src/server/testDatabases.js";
import {
  migrateDeclaredTables,
  proveAlternatingHitsShareOneCount,
  proveConcurrentHitsCountExactly,
  proveEndedWindowsRestartAndAreDeleted
} from "./support/sharedRateLimitServers.js";

// Two servers of one application share its database, so a route's rateLimit holds across them: N servers behind a
// router that sends each request to either never let through N times the limit. On the run's DB_CLIENT: SQLite,
// MySQL or MariaDB, and PostgreSQL in CI's PostgreSQL job.

test("hits alternating between two servers share one count: the fourth is refused on either", async (t) => {
  await proveAlternatingHitsShareOneCount(t, await createPackageTestKnex(t, { environment: process.env }));
});

test("hits sent to two servers at once all count, and exactly the limit is let through", async (t) => {
  await proveConcurrentHitsCountExactly(t, await createPackageTestKnex(t, { environment: process.env }));
});

test("a window that ended starts again at its next hit, and the cleanup deletes only the windows that ended", async (t) => {
  await proveEndedWindowsRestartAndAreDeleted(await createPackageTestKnex(t, { environment: process.env }));
});

// An application's tests move time with node:test's mock timers, which replace Date after the limiter is made.
test("a limiter made before the test mocks Date measures its windows by the mocked clock", async (t) => {
  const knex = await createPackageTestKnex(t, { environment: process.env });
  await migrateDeclaredTables(knex);
  const limits = createDatabaseRateLimits({ knex, logger: silentLogger });
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  assert.deepEqual({ ...(await limits.hit("GET /api/x 10.0.0.1", 60_000)) }, { hits: 1, ttlMs: 60_000 });
  t.mock.timers.tick(11_000);
  assert.deepEqual({ ...(await limits.hit("GET /api/x 10.0.0.1", 60_000)) }, { hits: 2, ttlMs: 49_000 });
  t.mock.timers.tick(50_000);
  assert.deepEqual({ ...(await limits.hit("GET /api/x 10.0.0.1", 60_000)) }, { hits: 1, ttlMs: 60_000 }, "the window ended by the mocked clock");
});
