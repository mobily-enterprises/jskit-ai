import assert from "node:assert/strict";
import test from "node:test";
import { sortStrings } from "./sorting.js";

test("sortStrings trims, drops empty entries and duplicates, and sorts", () => {
  assert.deepEqual(sortStrings([" beta", "alpha", "", null, "beta ", "Gamma", undefined, "alpha", "   ", 3]), [
    "3",
    "alpha",
    "beta",
    "Gamma"
  ]);
  assert.deepEqual(sortStrings("alpha"), []);
  assert.deepEqual(sortStrings(), []);
});
