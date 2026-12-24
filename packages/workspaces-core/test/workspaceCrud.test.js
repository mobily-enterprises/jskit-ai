import assert from "node:assert/strict";
import test from "node:test";
import { resolveSchemaTransportSchemaDefinition, validateSchemaPayload } from "@jskit-ai/kernel/shared/validators";
import { WORKSPACE_CRUD_SCOPE } from "../src/server/support/workspaceCrud.js";
import { workspaceCrud } from "../src/shared/resources/workspaceResource.js";
import { WORKSPACE_ROUTE_BASE_PATH, resolveWorkspaceRoutePath } from "../src/server/support/workspaceRoutePaths.js";
import { routeParamsValidator, workspaceSlugParamsValidator } from "../src/server/common/validators/routeParamsValidator.js";

test("the workspace CRUD scope routes under the workspace slug and reads it from the route", () => {
  assert.ok(Object.isFrozen(WORKSPACE_CRUD_SCOPE));
  assert.ok(Object.isFrozen(WORKSPACE_CRUD_SCOPE.inputKeys));
  assert.equal(WORKSPACE_CRUD_SCOPE.routeBase, "/w/:workspaceSlug");
  assert.equal(WORKSPACE_CRUD_SCOPE.actionInputValidator, workspaceSlugParamsValidator);
  assert.equal(WORKSPACE_CRUD_SCOPE.routeParamsValidator, routeParamsValidator);
  assert.deepEqual(WORKSPACE_CRUD_SCOPE.inputKeys, ["workspaceSlug"]);
  assert.deepEqual(WORKSPACE_CRUD_SCOPE.input({ input: { params: { workspaceSlug: " Acme " } } }), { workspaceSlug: "acme" });
  assert.deepEqual(WORKSPACE_CRUD_SCOPE.input({ input: { params: {} } }), {});
});

test("workspace route paths live under /api/w/:workspaceSlug", () => {
  assert.equal(WORKSPACE_ROUTE_BASE_PATH, "/api/w/:workspaceSlug");
  assert.equal(resolveWorkspaceRoutePath("rewarded"), "/api/w/:workspaceSlug/rewarded");
  assert.equal(resolveWorkspaceRoutePath("/members/"), "/api/w/:workspaceSlug/members");
  assert.equal(resolveWorkspaceRoutePath(), "/api/w/:workspaceSlug");
});

// POST /api/workspaces and the workspace.workspaces.create action always make the caller the owner, so their body names
// no owner: one that sends ownerUserId is refused, not given a workspace of its own as if it had made one for another.
test("the workspace create body takes a name and a slug, and refuses an ownerUserId", () => {
  const body = workspaceCrud.operations.create.body;
  const schema = resolveSchemaTransportSchemaDefinition(body, { context: "workspace.create.body", defaultMode: "create" });

  assert.deepEqual(Object.keys(schema.properties).sort(), ["name", "slug"]);
  assert.deepEqual(validateSchemaPayload(body, { name: "Acme", slug: "acme" }), { name: "Acme", slug: "acme" });
  assert.throws(() => validateSchemaPayload(body, { name: "Acme", ownerUserId: "12" }), /Schema validation failed\./u);
});
