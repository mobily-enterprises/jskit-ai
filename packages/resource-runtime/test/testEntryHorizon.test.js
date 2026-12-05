import assert from "node:assert/strict";
import test from "node:test";
import { changeHorizonScopeOf, readChangeHorizon } from "@jskit-ai/resource-runtime/test";

test("the test entry gives an app's tests the change horizon its handles read", () => {
  assert.equal(typeof readChangeHorizon, "function");
  assert.equal(changeHorizonScopeOf({}), changeHorizonScopeOf({}));
});
