import test from "node:test";
import assert from "node:assert/strict";
import { createSchema } from "json-rest-schema";
import { createCursorListValidator } from "./createCursorListValidator.js";
import { validateSchemaPayload } from "./schemaPayloadValidation.js";

const listValidator = createCursorListValidator({
  schema: createSchema({
    id: {
      type: "integer",
      required: true,
      min: 1
    },
    label: {
      type: "string",
      required: true,
      minLength: 1
    }
  }),
  mode: "replace"
});

/**
 * The field errors validating payload as a list answer gives.
 * @param {unknown} payload
 */
function fieldErrorsOf(payload) {
  try {
    validateSchemaPayload(listValidator, payload, { phase: "output" });
  } catch (error) {
    return error.fieldErrors;
  }
  return assert.fail(`${JSON.stringify(payload)} was accepted`);
}

test("createCursorListValidator accepts a list of valid items, with or without a next cursor", () => {
  assert.equal(listValidator.mode, "replace");
  for (const payload of [
    { items: [{ id: 1, label: "First" }, { id: 2, label: "Second" }], nextCursor: "2" },
    { items: [{ id: 1, label: "First" }], nextCursor: null },
    { items: [] }
  ]) {
    assert.deepEqual(validateSchemaPayload(listValidator, payload, { phase: "output" }), payload);
  }
});

test("createCursorListValidator refuses a bad item, a missing items list and an empty next cursor", () => {
  assert.deepEqual(fieldErrorsOf({ items: [{ id: 1, label: "First" }, { id: 2 }] }), { "items.1.label": "Field is required" });
  assert.deepEqual(fieldErrorsOf({ nextCursor: "2" }), { items: "Field is required" });
  assert.deepEqual(fieldErrorsOf({ items: [{ id: 1, label: "First" }], nextCursor: "" }), {
    nextCursor: "Use at least 1 character."
  });
});
