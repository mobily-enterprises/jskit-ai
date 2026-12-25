import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { deriveResourceRequiredMetadata } from "@jskit-ai/kernel/_testable";
import { resolveSchemaTransportSchemaDefinition } from "@jskit-ai/kernel/shared/validators";
import { workspaceMembersContract } from "../src/shared/resources/workspaceMembersResource.js";
import { workspacePendingInvitationsContract } from "../src/shared/resources/workspacePendingInvitationsResource.js";
import { workspaceCrud } from "../src/shared/resources/workspaceResource.js";
import { workspaceSettingsCrud } from "../src/shared/resources/workspaceSettingsResource.js";

const WORKSPACE_SETTINGS_REQUIRED_FIELDS = [
  "lightPrimaryColor",
  "lightSecondaryColor",
  "lightSurfaceColor",
  "lightSurfaceVariantColor",
  "darkPrimaryColor",
  "darkSecondaryColor",
  "darkSurfaceColor",
  "darkSurfaceVariantColor",
  "invitesEnabled"
];

// Each CRUD contract's required fields, as deriveResourceRequiredMetadata reads them from its create, replace and
// patch bodies: a workspace needs its name (its slug is optional), its settings every colour and invitesEnabled
// (invitesRequireSameEmail is optional), and a patch requires none.
const EXPECTED_REQUIRED_METADATA = {
  workspace: { create: ["name"], replace: ["name"], patch: [] },
  workspaceSettings: {
    create: WORKSPACE_SETTINGS_REQUIRED_FIELDS,
    replace: WORKSPACE_SETTINGS_REQUIRED_FIELDS,
    patch: []
  }
};

function assertResourceShape(resource, label) {
  assert.ok(resource, `${label} resource must exist.`);
  assert.equal(typeof resource, "object", `${label} resource must be an object.`);
  assert.equal(typeof resource.namespace, "string", `.namespace must be a string.`);

  for (const operationName of ["view", "list", "create", "replace", "patch"]) {
    const operation = resource.operations?.[operationName];
    assert.equal(typeof operation, "object", `${label}.operations.${operationName} must exist.`);
    assert.equal(typeof operation.method, "string", `${label}.operations.${operationName}.method must exist.`);
    const resolvedMessages =
      operation?.messages && typeof operation.messages === "object"
        ? operation.messages
        : resource?.messages || resource?.operationMessages;
    assert.equal(
      typeof resolvedMessages,
      "object",
      `${label}.operations.${operationName} must resolve messages from operation.messages or resource.messages.`
    );
    assert.equal(
      typeof resolveSchemaTransportSchemaDefinition(operation.output, {
        context: `${label}.operations.${operationName}.output`,
        defaultMode: "replace"
      }),
      "object",
      `${label}.operations.${operationName} payload schema is required.`
    );
  }

  assert.equal(typeof resource.operations.create.body?.schema, "object", `${label}.operations.create.body.schema is required.`);
  assert.equal(typeof resource.operations.replace.body?.schema, "object", `${label}.operations.replace.body.schema is required.`);
  assert.equal(typeof resource.operations.patch.body?.schema, "object", `${label}.operations.patch.body.schema is required.`);

  assert.deepEqual(
    { ...deriveResourceRequiredMetadata(resource) },
    EXPECTED_REQUIRED_METADATA[label],
    `${label} must require exactly its expected create, replace and patch fields.`
  );
}

test("workspace CRUD contracts expose canonical validators", () => {
  const resourcesByLabel = {
    workspace: workspaceCrud,
    workspaceSettings: workspaceSettingsCrud
  };

  for (const [label, resource] of Object.entries(resourcesByLabel)) {
    assertResourceShape(resource, label);
  }
});

test("workspace settings and invite operations expose canonical validators", () => {
  const operationSpecs = [
    { label: "workspaceMembers.rolesList", operation: workspaceMembersContract.operations.rolesList },
    { label: "workspaceMembers.membersList", operation: workspaceMembersContract.operations.membersList },
    { label: "workspaceMembers.updateMemberRole", operation: workspaceMembersContract.operations.updateMemberRole },
    { label: "workspaceMembers.removeMember", operation: workspaceMembersContract.operations.removeMember },
    { label: "workspaceMembers.invitesList", operation: workspaceMembersContract.operations.invitesList },
    { label: "workspaceMembers.createInvite", operation: workspaceMembersContract.operations.createInvite },
    { label: "workspaceMembers.revokeInvite", operation: workspaceMembersContract.operations.revokeInvite },
    { label: "workspaceMembers.redeemInvite", operation: workspaceMembersContract.operations.redeemInvite },
    { label: "workspacePendingInvitations.resolve", operation: workspacePendingInvitationsContract.operations.resolve },
    { label: "workspacePendingInvitations.list", operation: workspacePendingInvitationsContract.operations.list }
  ];

  for (const { label, operation } of operationSpecs) {
    assert.equal(typeof operation?.method, "string", `${label}.method must exist.`);
    assert.equal(
      typeof resolveSchemaTransportSchemaDefinition(operation?.output, {
        context: `${label}.output`,
        defaultMode: "replace"
      }),
      "object",
      `${label}.output transport schema must exist.`
    );
    if (operation?.body) {
      assert.equal(typeof operation.body.schema, "object", `${label}.body.schema must exist.`);
    }
    if (operation?.params) {
      assert.equal(typeof operation.params.schema, "object", `${label}.params.schema must exist.`);
    }
    if (operation?.query) {
      assert.equal(typeof operation.query.schema, "object", `${label}.query.schema must exist.`);
    }
  }
});

test("workspaces-core keeps raw workspace schema leaves private", () => {
  const testFilePath = fileURLToPath(import.meta.url);
  const packageRoot = path.resolve(path.dirname(testFilePath), "..");
  const workspaceRoutesFilePath = path.join(packageRoot, "src", "server", "common", "routes", "workspaceRoutes.js");
  assert.equal(existsSync(workspaceRoutesFilePath), false, "workspaceRoutes.js must not exist.");
});

test("workspaces-core route validators do not live under src/shared/schema", () => {
  const testFilePath = fileURLToPath(import.meta.url);
  const packageRoot = path.resolve(path.dirname(testFilePath), "..");
  const sharedSchemaDirPath = path.join(packageRoot, "src", "shared", "schema");
  assert.equal(existsSync(sharedSchemaDirPath), false, "src/shared/schema must not exist.");
});
