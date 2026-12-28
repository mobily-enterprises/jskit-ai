import test from "node:test";
import assert from "node:assert/strict";
import { cursorPaginationQueryValidator } from "./cursorPaginationQueryValidator.js";
import { validateSchemaPayload } from "./schemaPayloadValidation.js";

test("cursorPaginationQueryValidator normalizes numeric strings through schema casting", () => {
  assert.deepEqual(validateSchemaPayload(cursorPaginationQueryValidator, { cursor: "12", limit: "25" }), {
    cursor: 12,
    limit: 25
  });
});

test("cursorPaginationQueryValidator rejects opaque and non-positive cursor strings", () => {
  for (const cursor of ["abc", "0", "-3", "1.5", "eyJpZCI6MTJ9"]) {
    assert.throws(
      () => validateSchemaPayload(cursorPaginationQueryValidator, { cursor }),
      { fieldErrors: { cursor: "Value could not be cast to the required type." } },
      cursor
    );
  }
  const transportSchema = cursorPaginationQueryValidator.schema.toJsonSchema({ mode: "patch" });
  assert.deepEqual(transportSchema.properties.cursor.type, ["integer", "string"]);
  assert.equal(transportSchema.properties.cursor.pattern, "^[1-9][0-9]*$");
});

test("cursorPaginationQueryValidator rejects a limit under 1", () => {
  for (const limit of ["0", "-1"]) {
    assert.throws(
      () => validateSchemaPayload(cursorPaginationQueryValidator, { limit }),
      { fieldErrors: { limit: "Value must be at least 1." } },
      limit
    );
  }
});

test("cursorPaginationQueryValidator keeps absent keys absent", () => {
  assert.deepEqual(validateSchemaPayload(cursorPaginationQueryValidator, {}), {});
});

test("cursorPaginationQueryValidator rejects unsupported query fields", () => {
  assert.throws(
    () => validateSchemaPayload(cursorPaginationQueryValidator, { q: "  to  " }),
    (error) => {
      assert.deepEqual(error.fieldErrors, {
        q: "Field not allowed"
      });
      return true;
    }
  );
});
