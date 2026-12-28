import test from "node:test";
import assert from "node:assert/strict";
import { validateOperationSection } from "@jskit-ai/http-runtime/shared/validators/operationValidation";
import { MAX_SYSTEM_PROMPT_CHARS, assistantConfigContract } from "../src/shared/assistantSettingsResource.js";

const viewRecord = Object.freeze({
  targetSurfaceId: "admin",
  scopeKey: "workspace:1",
  workspaceId: null,
  settings: { systemPrompt: "Be brief." },
  canUpdate: true
});

function validateView(value) {
  return validateOperationSection({ operation: assistantConfigContract.operations.view, section: "output", value });
}

function validatePatch(value) {
  return validateOperationSection({ operation: assistantConfigContract.operations.patch, section: "body", value });
}

test("assistant config view accepts a full record and refuses a missing or unknown field", () => {
  const valid = validateView(viewRecord);
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.value, viewRecord);

  const { canUpdate, ...withoutCanUpdate } = viewRecord;
  assert.equal(canUpdate, true);
  for (const value of [withoutCanUpdate, { ...viewRecord, targetSurfaceId: "" }, { ...viewRecord, extra: 1 }, { ...viewRecord, settings: {} }]) {
    assert.equal(validateView(value).ok, false, JSON.stringify(value));
  }
});

test("a system prompt of at most 12000 characters is accepted, and a longer one is refused with its code", () => {
  assert.equal(MAX_SYSTEM_PROMPT_CHARS, 12_000);
  const accepted = validatePatch({ systemPrompt: "x".repeat(12_000) });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.value.systemPrompt.length, 12_000);

  const refused = validatePatch({ systemPrompt: "x".repeat(12_001) });
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.fieldErrors, { systemPrompt: "Assistant system prompt must be at most 12000 characters." });
  assert.deepEqual(refused.fieldErrorCodes, {
    systemPrompt: { code: "assistant.settings.systemPromptTooLong", params: { max: 12_000, count: 12_000, actual: 12_001 } }
  });
});

test("a system prompt that is not text is refused with the invalid-text code", () => {
  const refused = validatePatch({ systemPrompt: { text: "Be brief." } });
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.fieldErrors, { systemPrompt: "Assistant system prompt must be valid text." });
  assert.deepEqual(refused.fieldErrorCodes, { systemPrompt: { code: "assistant.settings.systemPromptInvalid", params: {} } });
});

test("assistant settings patch validation preserves omitted fields", async () => {
  const patch = await validateOperationSection({
    operation: assistantConfigContract.operations.patch,
    section: "body",
    value: {}
  });

  assert.equal(patch.ok, true);
  assert.deepEqual(patch.value, {});
});
