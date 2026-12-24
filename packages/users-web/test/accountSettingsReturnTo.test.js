import assert from "node:assert/strict";
import test from "node:test";
import { normalizeReturnToPath } from "../src/client/composables/account-settings/accountSettingsRuntimeHelpers.js";

test("a returnTo naming the account settings or any of their sections falls back, so closing them leaves them", () => {
  const options = { accountSettingsPath: "/account", allowedOrigins: ["https://admin.example.test"] };

  assert.equal(normalizeReturnToPath("/account", options), "/");
  assert.equal(normalizeReturnToPath("/account/preferences", options), "/");
  assert.equal(normalizeReturnToPath("/account/preferences/?tab=1", options), "/");
  assert.equal(normalizeReturnToPath("https://admin.example.test/account/profile", options), "/");
});

test("a returnTo outside the account settings is kept, a path that only shares the prefix included", () => {
  const options = { accountSettingsPath: "/account", allowedOrigins: ["https://admin.example.test"] };

  assert.equal(normalizeReturnToPath("/home?x=1", options), "/home?x=1");
  assert.equal(normalizeReturnToPath("/accounts/42", options), "/accounts/42");
  assert.equal(
    normalizeReturnToPath("https://admin.example.test/home", options),
    "https://admin.example.test/home"
  );
});

test("an account settings surface at the root blocks only the root, not every page", () => {
  assert.equal(normalizeReturnToPath("/", { accountSettingsPath: "/" }), "/");
  assert.equal(normalizeReturnToPath("/home", { accountSettingsPath: "/" }), "/home");
});
