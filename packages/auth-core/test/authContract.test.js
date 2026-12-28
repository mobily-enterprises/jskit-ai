import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeAuthCapabilities,
  getCapabilityFeature,
  isAuthOperationSupported
} from "../src/shared/authCapabilities.js";
import {
  buildSecurityStatusFromAuthMethodsStatus,
  normalizeAuthSecurityStatus
} from "../src/shared/authSecurityStatus.js";
import {
  normalizeAuthActor,
  normalizeAuthResult
} from "../src/server/authActor.js";
import {
  AUTH_OPERATION_UNSUPPORTED_CODE,
  createUnsupportedAuthOperationError,
  isUnsupportedAuthOperationError
} from "../src/server/unsupportedOperation.js";

test("normalizeAuthCapabilities returns one provider-neutral feature shape", () => {
  const capabilities = normalizeAuthCapabilities({
    provider: {
      id: "LOCAL",
      label: ""
    },
    features: {
      password: {
        login: true,
        register: true,
        change: true
      },
      passwordRecovery: {
        request: true,
        complete: true,
        delivery: "email"
      },
      oauthLogin: {
        enabled: true,
        providers: [
          { id: "Google", label: "Google" },
          "github",
          "bad provider"
        ],
        defaultProvider: "github"
      },
      providerLinking: {
        start: true
      },
      securityStatus: true
    }
  });

  assert.equal(capabilities.provider.id, "local");
  assert.equal(capabilities.provider.label, "Local");
  assert.equal(capabilities.features.password.login, true);
  assert.equal(capabilities.features.password.methodToggle, false);
  // Self-registration follows register unless the provider says otherwise.
  assert.equal(capabilities.features.password.selfRegister, true);
  assert.equal(
    normalizeAuthCapabilities({ features: { password: { register: true, selfRegister: false } } }).features.password.selfRegister,
    false
  );
  assert.equal(normalizeAuthCapabilities({ features: { password: { selfRegister: true } } }).features.password.selfRegister, true);
  assert.equal(capabilities.features.passwordRecovery.delivery, "email");
  assert.deepEqual(capabilities.features.oauthLogin.providers, [
    { id: "google", label: "Google" },
    { id: "github", label: "github" }
  ]);
  assert.equal(capabilities.features.oauthLogin.defaultProvider, "github");
  assert.equal(getCapabilityFeature(capabilities, "providerLinking.start"), true);
  assert.equal(isAuthOperationSupported(capabilities, "startProviderLink"), true);
  assert.equal(isAuthOperationSupported(capabilities, "unlinkProvider"), false);
  assert.equal(isAuthOperationSupported(capabilities, "resetPassword"), true);
  // Confirming a registration from its link's code is its own capability.
  assert.equal(capabilities.features.emailConfirmationCode, false);
  assert.equal(isAuthOperationSupported(capabilities, "confirmRegistration"), false);
  assert.equal(
    isAuthOperationSupported(normalizeAuthCapabilities({ features: { emailConfirmationCode: true } }), "confirmRegistration"),
    true
  );
  // So is reading a pending registration's status and what a confirmation link confirms.
  for (const operation of ["getRegistrationStatus", "inspectRegistrationConfirmation"]) {
    assert.equal(isAuthOperationSupported(capabilities, operation), false, operation);
    assert.equal(isAuthOperationSupported(normalizeAuthCapabilities({ features: { emailConfirmationCode: true } }), operation), true, operation);
  }
  assert.equal(
    isAuthOperationSupported(
      {
        features: {
          password: {
            change: true
          },
          passwordRecovery: {
            complete: false
          }
        }
      },
      "resetPassword"
    ),
    false
  );
});

test("the second factor is a capability of its own, which every second factor operation needs", () => {
  const without = normalizeAuthCapabilities({ features: { password: { login: true } } });
  const withSecondFactor = normalizeAuthCapabilities({ features: { secondFactor: true } });
  assert.equal(without.features.secondFactor, false);
  assert.equal(withSecondFactor.features.secondFactor, true);
  for (const operation of [
    "getSecondFactorStatus",
    "startSecondFactorSetup",
    "confirmSecondFactorSetup",
    "verifySecondFactor",
    "verifySecondFactorOf",
    "accountStateOf",
    "replaceSecondFactorRecoveryCodes",
    "removeSecondFactor",
    "listSecondFactors",
    "resetSecondFactor"
  ]) {
    assert.equal(isAuthOperationSupported(without, operation), false, operation);
    assert.equal(isAuthOperationSupported(withSecondFactor, operation), true, operation);
  }
});

test("email change is a capability of its own, which each email change operation needs", () => {
  const without = normalizeAuthCapabilities({ features: { password: { login: true } } });
  const withEmailChange = normalizeAuthCapabilities({ features: { emailChange: true } });
  assert.equal(without.features.emailChange, false);
  assert.equal(withEmailChange.features.emailChange, true);
  for (const operation of ["requestEmailChange", "requestEmailChangeForUser", "confirmEmailChange"]) {
    assert.equal(isAuthOperationSupported(without, operation), false, operation);
    assert.equal(isAuthOperationSupported(withEmailChange, operation), true, operation);
  }
});

test("address confirmation is a capability a provider offers or not, off unless it says so", () => {
  assert.equal(normalizeAuthCapabilities({ features: { password: { login: true } } }).features.addressConfirmation, false);
  assert.equal(normalizeAuthCapabilities({ features: { addressConfirmation: true } }).features.addressConfirmation, true);
  assert.equal(normalizeAuthCapabilities({ features: { addressConfirmation: "yes" } }).features.addressConfirmation, false);
});

test("normalizeAuthActor builds the canonical actor", () => {
  const actor = normalizeAuthActor({
    provider: "supabase",
    providerUserId: "abc-123",
    email: " ADA@example.COM ",
    displayName: "Ada",
    appUserId: 42,
    profileSource: "users"
  });

  assert.deepEqual(actor, {
    id: "42",
    authIdentityId: "supabase:abc-123",
    provider: "supabase",
    providerUserId: "abc-123",
    email: "ada@example.com",
    emailVerified: false,
    displayName: "Ada",
    appUserId: "42",
    profileSource: "users"
  });
  assert.deepEqual(normalizeAuthResult({ authenticated: true, actor }).actor, actor);
  assert.equal(Object.hasOwn(normalizeAuthResult({ authenticated: true, actor }), "profile"), false);
  assert.equal(
    Object.hasOwn(normalizeAuthResult({ authenticated: true, actor, profile: actor }), "profile"),
    false
  );
});

test("normalizeAuthActor says the address is confirmed only when its provider says exactly so", () => {
  const actorWith = (emailVerified) => normalizeAuthActor({
    provider: "local",
    providerUserId: "provider-user-1",
    email: "local@example.com",
    ...(emailVerified === undefined ? {} : { emailVerified })
  });

  assert.equal(actorWith(true).emailVerified, true);
  for (const value of [false, undefined, "true", 1, null]) {
    assert.equal(actorWith(value).emailVerified, false, String(value));
  }
});

test("normalizeAuthActor preserves opaque app user ids", () => {
  const actor = normalizeAuthActor({
    provider: "local",
    providerUserId: "provider-user-1",
    email: "local@example.com",
    appUserId: "app-user-1",
    profileSource: "users"
  });

  assert.equal(actor.id, "app-user-1");
  assert.equal(actor.appUserId, "app-user-1");
});

test("normalizeAuthActor exposes projected app user id as the stable actor id", () => {
  const actor = normalizeAuthActor({
    provider: "local",
    providerUserId: "provider-user-1",
    email: "local@example.com",
    appUserId: "app-user-1"
  });

  assert.equal(actor.id, "app-user-1");
  assert.equal(actor.appUserId, "app-user-1");
  assert.equal(actor.providerUserId, "provider-user-1");
});

test("normalizeAuthActor falls back to provider user id when no app user is projected", () => {
  const actor = normalizeAuthActor({
    provider: "local",
    providerUserId: "provider-user-1",
    email: "local@example.com"
  });

  assert.equal(actor.id, "provider-user-1");
  assert.equal(actor.appUserId, null);
  assert.equal(actor.providerUserId, "provider-user-1");
});

test("normalizeAuthSecurityStatus emits the canonical policy", () => {
  const status = buildSecurityStatusFromAuthMethodsStatus(
    {
      methods: [
        {
          id: "password",
          kind: "password",
          configured: true,
          enabled: true,
          canDisable: false
        }
      ],
      minimumEnabledMethods: 1,
      enabledMethodsCount: 1
    },
    {
      actions: {
        changePassword: true,
        signOutOtherSessions: true
      }
    }
  );

  assert.deepEqual(status.policy, {
    minimumEnabledMethods: 1,
    enabledMethodsCount: 1
  });
  assert.equal(Object.hasOwn(status, "authPolicy"), false);
  assert.equal(status.actions.changePassword, true);
  assert.equal(status.actions.linkProvider, false);
  assert.deepEqual(normalizeAuthSecurityStatus(status), status);
  // A provider without second factors reports none set up; one with them keeps what it says.
  assert.deepEqual(status.mfa, { status: "not_enabled", enrolled: false, methods: [] });
  const withMfa = buildSecurityStatusFromAuthMethodsStatus({ methods: [] }, {
    mfa: { status: "enabled", enrolled: true, methods: ["totp"] }
  });
  assert.deepEqual(withMfa.mfa, { status: "enabled", enrolled: true, methods: ["totp"] });
  assert.deepEqual(normalizeAuthSecurityStatus({ mfa: {} }).mfa, { status: "not_enabled", enrolled: false, methods: [] });
});

test("unsupported auth operation errors are stable AppErrors", () => {
  const error = createUnsupportedAuthOperationError("oauthStart");
  assert.equal(error.status, 501);
  assert.equal(error.code, AUTH_OPERATION_UNSUPPORTED_CODE);
  assert.deepEqual(error.details, {
    operation: "oauthStart"
  });
  assert.equal(isUnsupportedAuthOperationError(error), true);
});
