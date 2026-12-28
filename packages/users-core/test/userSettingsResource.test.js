import test from "node:test";
import assert from "node:assert/strict";
import { validateOperationSection } from "@jskit-ai/http-runtime/shared/validators/operationValidation";
import {
  USER_SETTINGS_ALL_KEYS,
  userSettingsContract,
  userSettingsCrud
} from "../src/shared/resources/userSettingsResource.js";

function parseBody(operation, payload = {}) {
  return validateOperationSection({
    operation,
    section: "body",
    value: payload
  });
}

test("user settings preferences update keeps required string validation", async () => {
  const parsed = await parseBody(userSettingsContract.operations.preferencesUpdate, {
    theme: "   "
  });

  assert.equal(parsed.ok, false);
  // The theme is trimmed, so blanks are an empty theme.
  assert.equal(parsed.fieldErrors.theme, "Use at least 1 character.");
  assert.deepEqual(parsed.fieldErrorCodes.theme, {
    code: "kernel.validation.field.minLength",
    params: { min: 1, actual: 0, count: 1 }
  });
});

test("user settings notifications update rejects non-boolean values", async () => {
  const parsed = await parseBody(userSettingsContract.operations.notificationsUpdate, {
    productUpdates: "yes"
  });

  assert.equal(parsed.ok, false);
  assert.equal(parsed.fieldErrors.productUpdates, "productUpdates must be a boolean.");
  assert.deepEqual(parsed.fieldErrorCodes.productUpdates, { code: "users.settings.productUpdatesInvalid", params: {} });
});

async function importWithIdentity(url, identity) {
  return import(`${url.href}?identity=${identity}`);
}

test("user settings key exports stay stable across module identities", async () => {
  const userModuleUrl = new URL("../src/shared/resources/userSettingsResource.js", import.meta.url);

  const userA = await importWithIdentity(userModuleUrl, "user-a");
  const userB = await importWithIdentity(userModuleUrl, "user-b");

  assert.deepEqual(userA.USER_SETTINGS_ALL_KEYS, userB.USER_SETTINGS_ALL_KEYS);
  assert.deepEqual(userA.USER_SETTINGS_ALL_KEYS, USER_SETTINGS_ALL_KEYS);
  assert.ok(Object.isFrozen(userA.USER_SETTINGS_ALL_KEYS));
});

test("the avatar size is a whole number of pixels, at most Gravatar's 2048", async () => {
  for (const operation of [userSettingsContract.operations.preferencesUpdate, userSettingsCrud.operations.patch]) {
    for (const [avatarSize, message, code] of [
      [64.5, "Value could not be cast to the required type.", "kernel.validation.field.typeCastFailed"],
      [100000, "Value must be no more than 2048.", "kernel.validation.field.maxValue"],
      [0, "Value must be at least 1.", "kernel.validation.field.minValue"]
    ]) {
      const parsed = await parseBody(operation, { avatarSize });
      assert.equal(parsed.ok, false, `avatarSize ${avatarSize} is refused`);
      assert.equal(parsed.fieldErrors.avatarSize, message, `avatarSize ${avatarSize}'s message`);
      assert.equal(parsed.fieldErrorCodes.avatarSize.code, code, `avatarSize ${avatarSize}'s code`);
    }
    const accepted = await parseBody(operation, { avatarSize: 2048 });
    assert.equal(accepted.fieldErrors?.avatarSize, undefined);
  }
});
