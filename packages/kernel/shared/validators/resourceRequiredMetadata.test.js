import test from "node:test";
import assert from "node:assert/strict";
import { createSchema } from "json-rest-schema";
import {
  normalizeRequiredFieldList,
  deriveRequiredFieldsFromSchema,
  deriveResourceRequiredMetadata
} from "./resourceRequiredMetadata.js";

test("normalizeRequiredFieldList trims, dedupes, and drops empty entries", () => {
  assert.deepEqual(
    normalizeRequiredFieldList([" name ", "color", "name", "", null]),
    ["name", "color"]
  );
  assert.deepEqual(normalizeRequiredFieldList(undefined), []);
});

test("deriveRequiredFieldsFromSchema reads schema.required", () => {
  const schema = {
    type: "object",
    properties: {
      name: { type: "string" },
      color: { type: "string" },
      optionalField: { type: "string" }
    },
    required: ["name", "color"]
  };

  assert.deepEqual(deriveRequiredFieldsFromSchema(schema), ["name", "color"]);
  assert.deepEqual(deriveRequiredFieldsFromSchema({
    ...schema,
    required: []
  }), []);
});

test("deriveResourceRequiredMetadata reads create/replace/patch operation body schemas", () => {
  const fullSchema = {
    type: "object",
    properties: {
      name: { type: "string" },
      color: { type: "string" },
      invitesEnabled: { type: "boolean" }
    },
    required: ["name", "color", "invitesEnabled"]
  };
  const patchSchema = {
    ...fullSchema,
    required: []
  };
  const resource = {
    operations: {
      create: { body: { schema: fullSchema } },
      replace: { body: { schema: fullSchema } },
      patch: { body: { schema: patchSchema } }
    }
  };

  assert.deepEqual(deriveResourceRequiredMetadata(resource), {
    create: ["name", "color", "invitesEnabled"],
    replace: ["name", "color", "invitesEnabled"],
    patch: []
  });
});

test("deriveResourceRequiredMetadata reads the required fields of a contract's json-rest-schema bodies", () => {
  const fields = () => createSchema({
    name: { type: "string", required: true },
    color: { type: "string", required: true },
    note: { type: "string" }
  });
  const resource = {
    operations: {
      create: { body: { schema: fields(), mode: "create" } },
      replace: { body: { schema: fields(), mode: "replace" } },
      patch: { body: { schema: fields(), mode: "patch" } }
    }
  };

  assert.deepEqual(deriveResourceRequiredMetadata(resource), {
    create: ["name", "color"],
    replace: ["name", "color"],
    patch: []
  });
  // A body without a mode is read in its operation's mode.
  assert.deepEqual(deriveResourceRequiredMetadata({ operations: { create: { body: { schema: fields() } } } }).create, ["name", "color"]);
});
