import assert from "node:assert/strict";
import test from "node:test";

import {
  AppError,
  DomainError,
  DomainValidationError,
  ConflictError,
  NotFoundError,
  isAppError,
  isDomainError,
  createValidationError,
  resolveApiErrorStatus
} from "./errors.js";

test("DomainValidationError defaults to 422 and domain_validation_failed", () => {
  const error = new DomainValidationError(["email is required"]);

  assert.equal(error.status, 422);
  assert.equal(error.statusCode, 422);
  assert.equal(error.code, "domain_validation_failed");
  assert.equal(error.message, "Domain validation failed.");
  assert.deepEqual(error.details, ["email is required"]);
  assert.equal(error.name, "DomainValidationError");
});

test("ConflictError defaults to 409 and conflict", () => {
  const error = new ConflictError("Duplicate contact.", {
    details: { email: "alice@example.com" }
  });

  assert.equal(error.status, 409);
  assert.equal(error.code, "conflict");
  assert.equal(error.message, "Duplicate contact.");
  assert.deepEqual(error.details, { email: "alice@example.com" });
  assert.equal(error.name, "ConflictError");
});

test("NotFoundError defaults to 404 and not_found", () => {
  const error = new NotFoundError("Contact not found.", {
    details: { id: "contact-1" }
  });

  assert.equal(error.status, 404);
  assert.equal(error.code, "not_found");
  assert.equal(error.message, "Contact not found.");
  assert.deepEqual(error.details, { id: "contact-1" });
  assert.equal(error.name, "NotFoundError");
});

test("isDomainError identifies DomainError subclasses and isAppError remains true", () => {
  const domainError = new DomainError(422, "Domain failed.", {
    code: "domain_failed"
  });

  assert.equal(isDomainError(domainError), true);
  assert.equal(isAppError(domainError), true);

  const appError = new AppError(500, "App failed.");
  assert.equal(isDomainError(appError), false);
  assert.equal(isAppError(appError), true);
});

test("createValidationError creates a 400 response with field errors", () => {
  const error = createValidationError({ email: "Invalid." });

  assert.equal(error.status, 400);
  assert.equal(error.message, "Validation failed.");
  assert.deepEqual(error.details, {
    fieldErrors: {
      email: "Invalid."
    }
  });
});

test("AppError carries the params its code's sentence needs", () => {
  assert.deepEqual(new AppError(400, "Use at least 8 characters.", {
    code: "auth.password.tooShort",
    params: { min: 8 }
  }).params, { min: 8 });
  assert.deepEqual(new AppError(400, "Bad.").params, {});
  assert.deepEqual(new AppError(400, "Bad.", { params: ["not", "a", "record"] }).params, {});
});

test("createValidationError keeps English field errors and adds coded ones", () => {
  const error = createValidationError({
    email: "Invalid.",
    password: { code: "auth.password.tooShort", params: { min: 8 }, message: "Use at least 8 characters." }
  });

  assert.deepEqual(error.details, {
    fieldErrors: {
      email: "Invalid.",
      password: "Use at least 8 characters."
    },
    fieldErrorCodes: {
      password: { code: "auth.password.tooShort", params: { min: 8 } }
    }
  });
});

test("resolveApiErrorStatus answers json-rest-api's refusals by their code and any other error by its own status", () => {
  const rest = (code, fields = {}) => Object.assign(new Error("Refused."), { code, ...fields });
  for (const [error, status] of [
    [rest("REST_API_VALIDATION"), 422],
    [rest(" REST_API_VALIDATION "), 422],
    [rest("REST_API_RESOURCE", { subtype: "not_found" }), 404],
    [rest("REST_API_RESOURCE", { subtype: "forbidden" }), 403],
    [rest("REST_API_RESOURCE", { subtype: "conflict" }), 409],
    [rest("REST_API_RESOURCE"), 400],
    [rest("REST_API_VERSION_CONFLICT"), 409],
    [rest("REST_API_UNIQUE_VIOLATION", { subtype: "conflict" }), 409],
    [rest("REST_API_PRECONDITION_FAILED"), 412],
    [rest("REST_API_FIELDSET_INVALID"), 400],
    [rest("REST_API_INCLUDE_INVALID"), 400],
    [rest("REST_API_PAYLOAD", { statusCode: 413 }), 413],
    [rest("REST_API_PAYLOAD"), 400],
    [rest("REST_API_TEMPORAL_DATA_INVALID", { statusCode: 400 }), 500],
    [createValidationError({ title: "Required." }), 400],
    [new DomainValidationError({}), 422],
    [Object.assign(new Error("Gone."), { status: 410 }), 410],
    [Object.assign(new Error("Moved."), { statusCode: 302 }), 500],
    [new Error("Unexpected."), 500],
    [null, 500]
  ]) {
    assert.equal(resolveApiErrorStatus(error), status, `${error?.code} ${error?.message}`);
  }
});
