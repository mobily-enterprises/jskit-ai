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

// One window for each route and client address: the process keeps at most 5000, forgetting the oldest first, so a
// stream of new addresses cannot grow it without bound.
test("the process keeps at most 5000 windows, forgetting the oldest first", async () => {
  const limits = createProcessRateLimits({ now: () => 1_000 });
  for (let client = 0; client < 5000; client += 1) {
    await limits.hit(`GET /api/x 10.0.${client >> 8}.${client & 255}`, 60_000);
  }
  assert.equal((await limits.hit("GET /api/x 10.0.0.0", 60_000)).hits, 2, "5000 windows are all kept");
  await limits.hit("GET /api/x 10.1.0.0", 60_000);
  assert.equal((await limits.hit("GET /api/x 10.0.0.0", 60_000)).hits, 1, "the oldest window was forgotten");
  assert.equal((await limits.hit("GET /api/x 10.0.19.135", 60_000)).hits, 2, "the newest windows are kept");
});
