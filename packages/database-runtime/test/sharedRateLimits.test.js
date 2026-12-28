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

// The cleanup's schedule, its failures and its stop, over a Knex double whose deletes the test answers.
function deletingKnex() {
  const deletes = [];
  function knex(table) {
    return {
      where(column, operator, value) {
        return {
          delete() {
            return new Promise((resolve, reject) => deletes.push({ table, column, operator, value, resolve, reject }));
          }
        };
      }
    };
  }
  return { knex, deletes };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("each server deletes the ended windows every 5 minutes, logs a failed run and carries on, and stop waits for a run in progress", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { knex, deletes } = deletingKnex();
  const warnings = [];
  const logger = { ...silentLogger, warn: (fields, message) => warnings.push({ fields, message }) };
  let clock = 1_000;
  const limits = createDatabaseRateLimits({ knex, logger, now: () => clock });
  limits.start();

  t.mock.timers.tick(5 * 60_000 - 1);
  assert.equal(deletes.length, 0, "no run before 5 minutes");
  clock = 2_000;
  t.mock.timers.tick(1);
  assert.deepEqual(deletes.map(({ table, column, operator, value }) => ({ table, column, operator, value })),
    [{ table: "http_rate_limits", column: "expires_at_ms", operator: "<=", value: 2_000 }]);
  const failure = new Error("connect ECONNREFUSED");
  deletes[0].reject(failure);
  await settle();
  assert.deepEqual(warnings, [{ fields: { error: failure }, message: "Deleting the rate-limit windows that ended failed; the next run retries it." }]);

  clock = 3_000;
  t.mock.timers.tick(5 * 60_000);
  assert.equal(deletes.length, 2, "the next run retries after a failed one");
  assert.equal(deletes[1].value, 3_000);
  let stopped = false;
  const stopping = limits.stop().then(() => { stopped = true; });
  await settle();
  assert.equal(stopped, false, "stop waits for the run in progress");
  deletes[1].resolve(4);
  await stopping;
  assert.equal(warnings.length, 1);

  t.mock.timers.tick(15 * 60_000);
  assert.equal(deletes.length, 2, "no run after stop");
});
