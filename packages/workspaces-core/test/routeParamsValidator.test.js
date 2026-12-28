import test from "node:test";
import assert from "node:assert/strict";
import { createSchema } from "json-rest-schema";
import { compileRouteValidator } from "@jskit-ai/kernel/_testable";
import { routeParamsValidator } from "../src/server/common/validators/routeParamsValidator.js";

function composeSchemaDefinition(...definitions) {
  return Object.freeze({
    schema: createSchema(
      Object.assign({}, ...definitions.map((definition) => definition.schema.getFieldDefinitions()))
    ),
    mode: "patch"
  });
}

// The field errors a refused input names.
function refusedFields(transform, payload) {
  try {
    transform(payload);
  } catch (error) {
    assert.equal(error.statusCode, 400, error.stack);
    return Object.keys(error.fieldErrors).sort();
  }
  return assert.fail(`${JSON.stringify(payload)} was accepted`);
}

test("routeParamsValidator takes an optional workspace slug, member user id, invite id and provider, and nothing else", () => {
  assert.equal(routeParamsValidator.mode, "patch");
  const compiled = compileRouteValidator({ params: routeParamsValidator });
  assert.equal(compiled.schema.params.type, "object");
  assert.equal(compiled.schema.params.additionalProperties, false);
  assert.deepEqual(Object.keys(compiled.schema.params.properties), ["workspaceSlug", "memberUserId", "inviteId", "provider"]);
  assert.deepEqual(compiled.schema.params.required ?? [], []);

  assert.deepEqual(compiled.input.params({}), {});
  assert.deepEqual(
    compiled.input.params({ workspaceSlug: "ACME", memberUserId: "12", inviteId: "7", provider: "github" }),
    { workspaceSlug: "acme", memberUserId: 12, inviteId: 7, provider: "github" }
  );
  assert.deepEqual(refusedFields(compiled.input.params, { workspaceSlug: "" }), ["workspaceSlug"]);
  assert.deepEqual(refusedFields(compiled.input.params, { memberUserId: "not-an-id" }), ["memberUserId"]);
  assert.deepEqual(refusedFields(compiled.input.params, { inviteId: "not-an-id" }), ["inviteId"]);
  assert.deepEqual(refusedFields(compiled.input.params, { provider: "" }), ["provider"]);
  assert.deepEqual(refusedFields(compiled.input.params, { workspaceSlug: "acme", other: "x" }), ["other"]);
});

test("workspace route validator pipeline uses the shared params validator with a composed query schema", () => {
  const paginationQueryValidator = Object.freeze({
    schema: createSchema({
      cursor: {
        type: "string",
        required: false,
        minLength: 1
      },
      limit: {
        type: "string",
        required: false,
        pattern: "^[0-9]+$"
      }
    }),
    mode: "patch"
  });
  const searchQueryValidator = Object.freeze({
    schema: createSchema({
      search: {
        type: "string",
        required: false,
        minLength: 1
      }
    }),
    mode: "patch"
  });

  const compiled = compileRouteValidator({
    params: routeParamsValidator,
    query: composeSchemaDefinition(paginationQueryValidator, searchQueryValidator)
  });

  assert.deepEqual(Object.keys(compiled.schema.params.properties), ["workspaceSlug", "memberUserId", "inviteId", "provider"]);
  assert.deepEqual(compiled.input.params({ workspaceSlug: "ACME" }), { workspaceSlug: "acme" });

  assert.equal(compiled.schema.querystring.type, "object");
  assert.equal(compiled.schema.querystring.additionalProperties, false);
  assert.deepEqual(Object.keys(compiled.schema.querystring.properties), ["cursor", "limit", "search"]);
  assert.deepEqual(compiled.input.query({ cursor: "c1", limit: "20", search: "ada" }), { cursor: "c1", limit: "20", search: "ada" });
  assert.deepEqual(refusedFields(compiled.input.query, { limit: "twenty" }), ["limit"]);
  assert.deepEqual(refusedFields(compiled.input.query, { page: "2" }), ["page"]);
});
