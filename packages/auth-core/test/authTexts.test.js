import assert from "node:assert/strict";
import test from "node:test";
import { catalogMessage, formatMessage, messageKeyForCode } from "@jskit-ai/kernel/shared/i18n";

import english from "../locales/en.json" with { type: "json" };
import {
  AUTH_TEXTS,
  authFieldError,
  authFieldErrorDetails,
  authMessageFields,
  createAuthError
} from "../src/server/authTexts.js";
import { createUnsupportedAuthOperationError } from "../src/server/unsupportedOperation.js";
import {
  confirmPassword,
  forgotPasswordInput,
  loginInput,
  registerInput,
  resetPasswordInput,
  validators
} from "../src/server/validators.js";

function rendered(code, params = {}) {
  return formatMessage(catalogMessage(english, messageKeyForCode(code)), params);
}

test("shared auth texts throw their catalog English under their code", () => {
  const error = createAuthError(AUTH_TEXTS.sessionRequired);
  assert.equal(error.status, 401);
  assert.equal(error.message, "Authentication required.");
  assert.equal(error.code, "auth.session.required");
  assert.deepEqual(error.params, {});

  assert.equal(createAuthError(AUTH_TEXTS.sessionUnavailable).message,
    "Authentication service temporarily unavailable. Please retry.");
  assert.equal(createAuthError(AUTH_TEXTS.invalidCredentials).message, "Invalid email or password.");
  assert.deepEqual(authFieldError(AUTH_TEXTS.displayNameRequired), {
    code: "auth.profile.displayNameRequired",
    params: {},
    message: "Display name is required."
  });
  assert.deepEqual(authFieldErrorDetails({ userId: AUTH_TEXTS.devUserNotFound }), {
    fieldErrors: { userId: "User not found." },
    fieldErrorCodes: { userId: { code: "auth.dev.userNotFound", params: {} } }
  });
  assert.deepEqual(authMessageFields(AUTH_TEXTS.passwordUpdatedSignIn), {
    message: "Password updated. Sign in with your new password.",
    messageCode: "auth.password.updatedSignIn",
    messageParams: {}
  });
});

test("an unsupported operation keeps its code and adds a translatable message code", () => {
  const error = createUnsupportedAuthOperationError("oauthStart");
  assert.equal(error.code, "AUTH_OPERATION_UNSUPPORTED");
  assert.equal(error.messageCode, "auth.operation.unsupported");
  assert.equal(rendered(error.messageCode, error.messageParams), error.message);
});

test("server validator field errors render the same from their codes", () => {
  const results = [
    registerInput({ email: "", password: "" }),
    registerInput({ email: "not-an-email", password: "short" }),
    loginInput({ email: "a@example.com", password: "x".repeat(2000) }),
    resetPasswordInput({ password: "" })
  ];
  for (const { fieldErrors, fieldErrorCodes } of results) {
    assert.deepEqual(Object.keys(fieldErrorCodes), Object.keys(fieldErrors));
    for (const [field, message] of Object.entries(fieldErrors)) {
      assert.equal(rendered(fieldErrorCodes[field].code, fieldErrorCodes[field].params), message, field);
    }
  }
  assert.equal(confirmPassword("one", "two"), "Passwords do not match.");
});

test("the forgot-password input and each single-field validator answer their exact error, or none", () => {
  assert.deepEqual(forgotPasswordInput({ email: "  ADA@Example.com " }), {
    email: "ada@example.com",
    fieldErrors: {},
    fieldErrorCodes: {}
  });
  assert.deepEqual(forgotPasswordInput({ email: "nope" }), {
    email: "nope",
    fieldErrors: { email: "Provide a valid email address." },
    fieldErrorCodes: { email: { code: "auth.validation.emailInvalid", params: {} } }
  });
  assert.deepEqual(forgotPasswordInput().fieldErrors, { email: "Email is required." });

  assert.equal(validators.email("ada@example.com"), "");
  assert.equal(validators.email(""), "Email is required.");
  assert.equal(validators.email(`${"a".repeat(320)}@example.com`), "Provide a valid email address.");
  assert.equal(validators.registerPassword("long enough"), "");
  assert.equal(validators.registerPassword("short"), "Password must be between 8 and 128 characters.");
  assert.equal(validators.registerPassword("x".repeat(129)), "Password must be between 8 and 128 characters.");
  assert.equal(validators.resetPassword(""), "Password is required.");
  assert.equal(validators.resetPassword("short"), "Password must be between 8 and 128 characters.");
  assert.equal(validators.loginPassword("short"), "", "sign-in takes a password of any length up to its limit");
  assert.equal(validators.loginPassword(""), "Password is required.");
  assert.equal(validators.loginPassword("x".repeat(1025)), "Password must be at most 1024 characters.");
  assert.equal(validators.loginPassword("x".repeat(1024)), "");
  assert.equal(validators.confirmPassword({ password: "same-pass", confirmPassword: "same-pass" }), "");
  assert.equal(validators.confirmPassword({ password: "same-pass", confirmPassword: "" }), "Confirm your password.");
  assert.equal(validators.confirmPassword({ password: "one", confirmPassword: "two" }), "Passwords do not match.");
});
