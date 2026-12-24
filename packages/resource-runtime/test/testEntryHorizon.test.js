import assert from "node:assert/strict";
import test from "node:test";
import { changeHorizonScopeOf, readChangeHorizon } from "@jskit-ai/resource-runtime/test";
import * as changeHorizon from "../src/server/changeHorizon.js";

test("the test entry gives an app's tests the change horizon its handles read", () => {
  assert.equal(readChangeHorizon, changeHorizon.readChangeHorizon);
  assert.equal(changeHorizonScopeOf, changeHorizon.changeHorizonScopeOf);
  assert.equal(changeHorizonScopeOf({}), "server");
  assert.equal(changeHorizonScopeOf({ DB_CHANGE_HORIZON: "database" }), "database");
});
