import test from "node:test";
import { createPackageTestKnex } from "../src/server/testDatabases.js";
import {
  proveAlternatingHitsShareOneCount,
  proveConcurrentHitsCountExactly,
  proveEndedWindowsRestartAndAreDeleted
} from "./support/sharedRateLimitServers.js";

// sharedRateLimits.test.js on PostgreSQL, where hits count through INSERT ... ON CONFLICT ... RETURNING: CI's
// PostgreSQL job runs it (DB_CLIENT=pg, each test in a schema of its own). A run for another database, such as the
// MariaDB run, leaves it to that job.
const POSTGRES_ELSEWHERE = process.env.DB_CLIENT !== "pg"
  ? `a PostgreSQL test, on a ${process.env.DB_CLIENT || "SQLite"} run`
  : false;
const environment = process.env;

test("on PostgreSQL, hits alternating between two servers share one count", { skip: POSTGRES_ELSEWHERE }, async (t) => {
  await proveAlternatingHitsShareOneCount(t, await createPackageTestKnex(t, { environment }));
});

test("on PostgreSQL, hits sent to two servers at once all count exactly", { skip: POSTGRES_ELSEWHERE }, async (t) => {
  await proveConcurrentHitsCountExactly(t, await createPackageTestKnex(t, { environment }));
});

test("on PostgreSQL, a window that ended restarts and the cleanup deletes it", { skip: POSTGRES_ELSEWHERE }, async (t) => {
  await proveEndedWindowsRestartAndAreDeleted(await createPackageTestKnex(t, { environment }));
});
