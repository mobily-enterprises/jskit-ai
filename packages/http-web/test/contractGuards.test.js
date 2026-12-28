import assert from "node:assert/strict";
import test from "node:test";
import { computed, ref, shallowRef } from "vue";
import { requireBoolean, requireFunction, requireRecord } from "../src/client/support/contractGuards.js";

test("each contract guard answers a valid value, read through a ref", () => {
  const record = { id: 7 };
  const handler = () => {};

  assert.equal(requireRecord(record), record);
  // A shallow ref, so the ref holds the object itself rather than a reactive copy of it.
  assert.equal(requireRecord(shallowRef(record)), record);
  assert.equal(requireBoolean(false), false);
  assert.equal(requireBoolean(computed(() => true)), true);
  assert.equal(requireFunction(handler), handler);
  assert.equal(requireFunction(ref(handler)), handler);
});

test("each contract guard refuses another kind of value, naming its owner and what it expected", () => {
  for (const value of [null, undefined, [], "record", ref([])]) {
    assert.throws(() => requireRecord(value, "screen", "CrudListScreen"), {
      name: "TypeError",
      message: "CrudListScreen expects screen to be an object."
    });
  }
  assert.throws(() => requireRecord(1), { name: "TypeError", message: "Contract expects value to be an object." });
  for (const value of ["true", 0, null, ref(1)]) {
    assert.throws(() => requireBoolean(value, "enabled", "useList"), {
      name: "TypeError",
      message: "useList expects enabled to be a boolean."
    });
  }
  for (const value of [{}, "submit", null, ref(null)]) {
    assert.throws(() => requireFunction(value, "submit", "CrudAddEditScreen"), {
      name: "TypeError",
      message: "CrudAddEditScreen expects submit to be a function."
    });
  }
});
