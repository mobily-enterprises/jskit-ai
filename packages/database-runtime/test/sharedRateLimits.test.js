import test from "node:test";
import { createPackageTestKnex } from "../src/server/testDatabases.js";
import {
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
