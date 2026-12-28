import assert from "node:assert/strict";
import test from "node:test";
import { createTurnLeases } from "../src/server/support/turnLeases.js";
import { createMemoryTurnLeases } from "./support/memoryTurnLeases.js";

// A turn lease's timing is whole milliseconds above zero: a beat, a lease or a poll of none would spin or never free.

test("a turn lease's heartbeat, lease and poll must each be a positive whole number of milliseconds", () => {
  const repository = createMemoryTurnLeases();
  for (const name of ["heartbeatMs", "leaseMs", "pollMs"]) {
    for (const value of [0, -250, 2.5, Number.NaN, "250"]) {
      assert.throws(() => createTurnLeases({ repository, timing: { [name]: value } }),
        { name: "TypeError", message: `The turn lease's ${name} must be a positive whole number.` }, `${name}: ${value}`);
    }
  }
  assert.doesNotThrow(() => createTurnLeases({ repository, timing: { heartbeatMs: 1, leaseMs: 2, pollMs: 1 } }));
});
