import test from "node:test";
import assert from "node:assert/strict";
import { mergeObjectSchemas } from "./mergeObjectSchemas.js";

test("mergeObjectSchemas merges disjoint object schemas", () => {
  const mergedSchema = mergeObjectSchemas([
    {
      type: "object",
      additionalProperties: false,
      properties: {
        cursor: {
          type: "string",
          minLength: 1
        }
      }
    },
    {
      type: "object",
      additionalProperties: false,
      properties: {
        search: {
          type: "string",
          minLength: 1
        }
      }
    }
  ]);

  assert.deepEqual(mergedSchema, {
    type: "object",
    properties: {
      cursor: { type: "string", minLength: 1 },
      search: { type: "string", minLength: 1 }
    },
    additionalProperties: false
  });
  assert.equal(Object.hasOwn(mergedSchema, "required"), false);
});

test("mergeObjectSchemas preserves required fields through merged property definitions", () => {
  const mergedSchema = mergeObjectSchemas([
    {
      type: "object",
      additionalProperties: false,
      properties: {
        workspaceSlug: {
          type: "string",
          minLength: 1
        }
      },
      required: ["workspaceSlug"]
    },
    {
      type: "object",
      additionalProperties: false,
      properties: {
        inviteId: {
          type: "string",
          minLength: 1
        }
      },
      required: ["inviteId"]
    }
  ]);

  assert.deepEqual(mergedSchema.required, ["workspaceSlug", "inviteId"]);
});

test("mergeObjectSchemas rejects duplicate properties with different schema objects", () => {
  assert.throws(
    () =>
      mergeObjectSchemas([
        {
          type: "object",
          additionalProperties: false,
          properties: {
            workspaceSlug: {
              type: "string",
              minLength: 1
            }
          }
        },
        {
          type: "object",
          additionalProperties: false,
          properties: {
            workspaceSlug: {
              type: "string",
              minLength: 2
            }
          }
        }
      ]),
    /duplicate property "workspaceSlug"/
  );
});

test("mergeObjectSchemas accepts the same property schema object under two schemas, and answers a copy", () => {
  const workspaceSlug = { type: "string", minLength: 1 };
  const mergedSchema = mergeObjectSchemas([
    { type: "object", properties: { workspaceSlug }, required: ["workspaceSlug"] },
    { type: "object", properties: { workspaceSlug, inviteId: { type: "string" } }, required: ["workspaceSlug"] }
  ]);

  assert.deepEqual(mergedSchema, {
    type: "object",
    properties: { workspaceSlug: { type: "string", minLength: 1 }, inviteId: { type: "string" } },
    additionalProperties: false,
    required: ["workspaceSlug"]
  });
  assert.notEqual(mergedSchema.properties.workspaceSlug, workspaceSlug);
});

test("mergeObjectSchemas refuses anything but an array of object schemas with properties", () => {
  for (const schemas of [undefined, { type: "object", properties: {} }, "object"]) {
    assert.throws(() => mergeObjectSchemas(schemas), { message: "mergeObjectSchemas requires an array of object schemas." });
  }
  for (const schema of [null, [], "object", { type: "string" }, { properties: { a: { type: "string" } } }]) {
    assert.throws(() => mergeObjectSchemas([schema]), { message: "mergeObjectSchemas only supports object schemas." });
  }
  for (const schema of [{ type: "object" }, { type: "object", properties: [] }, { type: "object", properties: null }]) {
    assert.throws(() => mergeObjectSchemas([schema]), { message: "mergeObjectSchemas only supports object schemas with properties." });
  }
});
