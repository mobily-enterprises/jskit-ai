import assert from "node:assert/strict";
import test from "node:test";
import { accountSecurityStatusFormatter } from "../src/server/common/formatters/accountSecurityStatusFormatter.js";
import { accountSettingsResponseFormatter } from "../src/server/common/formatters/accountSettingsResponseFormatter.js";
import { resolveAvatarPolicy } from "../src/shared/avatarPolicy.js";

const method = (id, enabled) => ({ id, kind: "password", enabled, configured: true });

test("the security policy needs one enabled method unless the provider names more, and counts the enabled ones", () => {
  assert.deepEqual(accountSecurityStatusFormatter({}).policy, { minimumEnabledMethods: 1, enabledMethodsCount: 0 });
  for (const minimumEnabledMethods of [0, -2, "many", null]) {
    assert.equal(accountSecurityStatusFormatter({ policy: { minimumEnabledMethods } }).policy.minimumEnabledMethods, 1);
  }
  const status = accountSecurityStatusFormatter({
    policy: { minimumEnabledMethods: 2 },
    authMethods: [method("password", true), method("github", false), method("google", true)]
  });
  assert.deepEqual(status.policy, { minimumEnabledMethods: 2, enabledMethodsCount: 2 });
  assert.deepEqual(status.authMethods.map(({ id, enabled }) => [id, enabled]), [
    ["password", true],
    ["github", false],
    ["google", true]
  ]);
});

const formatProfile = (authService) => accountSettingsResponseFormatter({
  profile: { displayName: " Ann ", email: " Ann@Example.TEST " },
  settings: {},
  securityStatus: {},
  authService,
  avatars: resolveAvatarPolicy({})
}).profile;

test("the profile's email is managed by sign-in unless the provider's getSettingsProfileAuthInfo says otherwise", () => {
  const withoutInfo = formatProfile({});
  assert.equal(withoutInfo.displayName, "Ann");
  assert.equal(withoutInfo.email, "ann@example.test");
  assert.equal(withoutInfo.emailManagedBy, "auth");
  assert.equal(withoutInfo.emailChangeFlow, "auth");

  const fromProvider = formatProfile({ getSettingsProfileAuthInfo: () => ({ emailManagedBy: " Hub ", emailChangeFlow: "LINK" }) });
  assert.equal(fromProvider.emailManagedBy, "hub");
  assert.equal(fromProvider.emailChangeFlow, "link");

  // A provider answer without either names sign-in.
  const blank = formatProfile({ getSettingsProfileAuthInfo: () => null });
  assert.equal(blank.emailManagedBy, "auth");
  assert.equal(blank.emailChangeFlow, "auth");
});
