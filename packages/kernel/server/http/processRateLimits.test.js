import assert from "node:assert/strict";
import test from "node:test";
import { createProcessRateLimits } from "./processRateLimits.js";

// An application's tests move time with node:test's mock timers, which replace Date after the limiter is made.
test("a limiter made before the test mocks Date measures its windows by the mocked clock", async (t) => {
  const limits = createProcessRateLimits();
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  assert.deepEqual({ ...(await limits.hit("GET /api/x 10.0.0.1", 60_000)) }, { hits: 1, ttlMs: 60_000 });
  t.mock.timers.tick(11_000);
  assert.deepEqual({ ...(await limits.hit("GET /api/x 10.0.0.1", 60_000)) }, { hits: 2, ttlMs: 49_000 });
  t.mock.timers.tick(50_000);
  assert.deepEqual({ ...(await limits.hit("GET /api/x 10.0.0.1", 60_000)) }, { hits: 1, ttlMs: 60_000 }, "the window ended by the mocked clock");
});
