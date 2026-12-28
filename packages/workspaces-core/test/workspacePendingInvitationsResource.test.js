import test from "node:test";
import assert from "node:assert/strict";
import { resolveSchemaTransportSchemaDefinition, validateSchemaPayload } from "@jskit-ai/kernel/shared/validators";
import { workspacePendingInvitationsContract } from "../src/shared/resources/workspacePendingInvitationsResource.js";

test("workspacePendingInvitationsContract output schema accepts already-shaped invite payloads and refuses others", () => {
  const output = workspacePendingInvitationsContract.operations.list.output;
  const validate = (payload) => validateSchemaPayload(output, payload, { phase: "output", context: "workspacePendingInvitations.list.output" });
  const invite = {
    id: "10",
    workspaceId: "3",
    workspaceSlug: "tony3",
    workspaceName: "Tony3",
    workspaceAvatarUrl: "",
    roleSid: "member",
    status: "pending",
    expiresAt: "2030-01-01T00:00:00.000Z",
    token: "opaque-token"
  };

  assert.deepEqual(validate({ pendingInvites: [invite] }), { pendingInvites: [invite] });
  const refused = (payload) => {
    try {
      validate(payload);
    } catch (error) {
      return error.fieldErrors;
    }
    return assert.fail(`${JSON.stringify(payload)} was accepted`);
  };
  assert.deepEqual(refused({ pendingInvites: [invite], extra: true }), { extra: "Field not allowed" });
  assert.deepEqual(refused({}), { pendingInvites: "Field is required" });
});

test("workspacePendingInvitationsContract exposes public resolve query and terminal statuses", () => {
  const querySchema = resolveSchemaTransportSchemaDefinition(workspacePendingInvitationsContract.operations.resolve.query, {
    context: "workspacePendingInvitations.resolve.query",
    defaultMode: "replace"
  });
  const outputSchema = resolveSchemaTransportSchemaDefinition(workspacePendingInvitationsContract.operations.resolve.output, {
    context: "workspacePendingInvitations.resolve.output",
    defaultMode: "replace"
  });

  assert.equal(querySchema.properties.token.type, "string");
  assert.deepEqual(
    outputSchema.properties.status.enum,
    ["pending", "expired", "accepted", "revoked", "declined", "not_found"]
  );
  assert.equal(outputSchema.properties.workspace["x-json-rest-schema"]?.castType, "object");
});
