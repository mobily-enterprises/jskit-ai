import test from "node:test";
import assert from "node:assert/strict";
import { buildSecurityStatusFromAuthMethodsStatus } from "@jskit-ai/auth-core/shared/authSecurityStatus";
import { validateOperationSection } from "@jskit-ai/http-runtime/shared/validators/operationValidation";
import { createService } from "../src/server/accountSecurity/accountSecurityService.js";
import { createAccountSecurityActions } from "../src/server/accountSecurity/accountSecurityActions.js";
import { userSettingsContract } from "../src/shared/resources/userSettingsResource.js";

test("account security service returns no content result for other sessions", async () => {
  const calls = [];
  const authService = {
    async signOutOtherSessions(request) {
      calls.push(request);
      return {
        ok: true
      };
    }
  };

  const service = createService({
    userSettingsRepository: {},
    userProfilesRepository: {},
    authService
  });

  const request = {
    id: "request-1"
  };

  const result = await service.logoutOtherSessions(request);

  assert.equal(result, null);
  assert.deepEqual(calls, [request]);
});

test("unlinking returns the security status in the settings output contract", async () => {
  // What an auth provider returns: auth-core's status, without settings-only fields.
  const securityStatus = buildSecurityStatusFromAuthMethodsStatus({
    methods: [
      { id: "password", kind: "password", provider: "email", label: "Password", configured: true, enabled: true },
      { id: "oauth:github", kind: "oauth", provider: "github", label: "GitHub", configured: false, enabled: false, canEnable: true }
    ]
  });
  const outputOf = (value) => validateOperationSection({
    operation: userSettingsContract.operations.oauthUnlink,
    section: "output",
    value
  });
  assert.equal(outputOf({ securityStatus }).ok, false);

  const service = createService({
    userSettingsRepository: {},
    userProfilesRepository: {},
    authService: {
      async unlinkProvider(_request, { provider }) {
        assert.equal(provider, "github");
        return { securityStatus };
      }
    }
  });
  const result = await service.unlinkOAuthProvider({}, { provider: "github" });
  const output = outputOf(result.value);
  assert.equal(output.ok, true, JSON.stringify(output.fieldErrors));
  assert.equal(result.value.securityStatus.authMethods[1].canEnable, true);
});

test("asking for an address confirmation link answers with the address, and the link where the provider gives it", async () => {
  const asked = [];
  const answers = [
    { ok: true, email: "ada@example.com", confirmationUrl: "http://localhost/auth/confirm?token=t" },
    { ok: true, email: "ada@example.com" }
  ];
  const service = createService({
    userSettingsRepository: {},
    userProfilesRepository: {},
    authService: {
      async requestAddressConfirmation(request) {
        asked.push(request);
        return answers[asked.length - 1];
      }
    }
  });
  const outputOf = (value) => validateOperationSection({
    operation: userSettingsContract.operations.emailConfirm,
    section: "output",
    value
  });
  const request = { id: "request-1" };

  const development = await service.requestEmailConfirmation(request);
  assert.deepEqual(asked, [request]);
  assert.equal(development.kind, "meta");
  assert.deepEqual(development.value, {
    ok: true,
    message: "Confirmation link sent.",
    messageCode: "users.security.addressConfirmationSent",
    messageParams: {},
    email: "ada@example.com",
    confirmationUrl: "http://localhost/auth/confirm?token=t"
  });
  assert.equal(outputOf(development.value).ok, true, JSON.stringify(outputOf(development.value).fieldErrors));

  const production = await service.requestEmailConfirmation(request);
  assert.equal(Object.hasOwn(production.value, "confirmationUrl"), false, "no link outside development");
  assert.equal(production.value.email, "ada@example.com");
  assert.equal(outputOf(production.value).ok, true);
});

test("asking for an address confirmation link passes the provider's refusal on", async () => {
  const alreadyConfirmed = Object.assign(new Error("Your email address is already confirmed."), {
    status: 409,
    code: "auth.local.addressConfirmation.alreadyConfirmed"
  });
  const service = createService({
    userSettingsRepository: {},
    userProfilesRepository: {},
    authService: { async requestAddressConfirmation() { throw alreadyConfirmed; } }
  });
  await assert.rejects(() => service.requestEmailConfirmation({}), alreadyConfirmed);
});

test("a sign-in that can't confirm addresses refuses the confirmation link as an unsupported auth operation", async () => {
  const service = createService({
    userSettingsRepository: {},
    userProfilesRepository: {},
    authService: {}
  });
  await assert.rejects(() => service.requestEmailConfirmation({}), (error) => {
    assert.equal(error.status, 501);
    assert.equal(error.code, "AUTH_OPERATION_UNSUPPORTED");
    assert.equal(error.details.operation, "requestAddressConfirmation");
    return true;
  });
});

test("the confirmation link action is the signed-in person's own, over the API only, and never the assistant's", () => {
  const requested = [];
  const [action] = createAccountSecurityActions({
    accountSecurityService: { requestEmailConfirmation: (request) => requested.push(request) }
  }).filter((entry) => entry.id === "settings.security.email.confirm");
  assert.ok(action, "settings.security.email.confirm is defined");
  assert.equal(action.kind, "command");
  assert.deepEqual(action.channels, ["api"]);
  assert.deepEqual(action.permission, { require: "authenticated" });
  assert.equal(typeof action.extensions.assistant.exclude, "string");
  const request = { id: "request-2" };
  action.execute({}, { requestMeta: { request } });
  assert.deepEqual(requested, [request]);
});
