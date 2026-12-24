import test from "node:test";
import assert from "node:assert/strict";
import { resolveSchemaTransportSchemaDefinition } from "@jskit-ai/kernel/shared/validators";
import { authRegisterCommand } from "../src/shared/commands/authRegisterCommand.js";
import { authRegisterConfirmationResendCommand } from "../src/shared/commands/authRegisterConfirmationResendCommand.js";
import { authRegisterConfirmCommand } from "../src/shared/commands/authRegisterConfirmCommand.js";
import {
  authRegisterConfirmationInspectCommand,
  authRegisterConfirmationStatusCommand
} from "../src/shared/commands/authRegisterConfirmationReadCommands.js";
import { authLoginPasswordCommand } from "../src/shared/commands/authLoginPasswordCommand.js";
import { authLoginOtpRequestCommand } from "../src/shared/commands/authLoginOtpRequestCommand.js";
import { authLoginOtpVerifyCommand } from "../src/shared/commands/authLoginOtpVerifyCommand.js";
import { authLoginOAuthStartCommand } from "../src/shared/commands/authLoginOAuthStartCommand.js";
import { authLoginOAuthCompleteCommand } from "../src/shared/commands/authLoginOAuthCompleteCommand.js";
import { authPasswordResetRequestCommand } from "../src/shared/commands/authPasswordResetRequestCommand.js";
import { authPasswordRecoveryCompleteCommand } from "../src/shared/commands/authPasswordRecoveryCompleteCommand.js";
import { authPasswordResetCommand } from "../src/shared/commands/authPasswordResetCommand.js";
import { authLogoutCommand } from "../src/shared/commands/authLogoutCommand.js";
import { authSessionReadCommand } from "../src/shared/commands/authSessionReadCommand.js";
import {
  authSecondFactorReadCommand,
  authSecondFactorRecoveryCodesReplaceCommand,
  authSecondFactorRemoveCommand,
  authSecondFactorSetupConfirmCommand,
  authSecondFactorSetupStartCommand,
  authSecondFactorVerifyCommand
} from "../src/shared/commands/authSecondFactorCommands.js";
import * as authCommands from "../src/shared/commands/index.js";
import { sessionUnavailableOutputValidator } from "../src/shared/commands/authCommandValidators.js";
import { AUTH_EMAIL_DELIVERIES, normalizeAuthCapabilities } from "../src/shared/authCapabilities.js";
import { catalogMessage, formatMessage, mergeCatalogs, messageKeyForCode } from "@jskit-ai/kernel/shared/i18n";
import kernelEnglish from "@jskit-ai/kernel/locales/en.json" with { type: "json" };
import authEnglish from "../locales/en.json" with { type: "json" };

test("auth commands expose canonical operation validator messages", () => {
  const commands = {
    authRegisterCommand,
    authRegisterConfirmationResendCommand,
    authRegisterConfirmCommand,
    authLoginPasswordCommand,
    authLoginOtpRequestCommand,
    authLoginOtpVerifyCommand,
    authLoginOAuthStartCommand,
    authLoginOAuthCompleteCommand,
    authPasswordResetRequestCommand,
    authPasswordRecoveryCompleteCommand,
    authPasswordResetCommand,
    authLogoutCommand,
    authSessionReadCommand,
    authSecondFactorReadCommand,
    authSecondFactorSetupStartCommand,
    authSecondFactorSetupConfirmCommand,
    authSecondFactorVerifyCommand,
    authSecondFactorRecoveryCodesReplaceCommand,
    authSecondFactorRemoveCommand
  };

  for (const [label, command] of Object.entries(commands)) {
    assert.equal(typeof command.operation?.messages, "object", `${label}.operation.messages must be an object.`);
  }
});

function* messageEntries(value, path) {
  if (value && typeof value === "object" && typeof value.code === "string") {
    yield [path, value];
    return;
  }
  for (const [name, child] of Object.entries(value || {})) {
    yield* messageEntries(child, `${path}.${name}`);
  }
}

test("every auth command message is coded and its English renders from the catalog", () => {
  const english = mergeCatalogs(kernelEnglish, authEnglish);
  // Every command the package exports, so a new one is checked without being listed here.
  const commands = Object.values(authCommands).filter((value) => typeof value?.command === "string");
  assert.ok(commands.length >= 32, `only ${commands.length} commands found`);
  const sources = commands.flatMap((command) => [
    [`${command.command}.messages`, command.operation.messages],
    ...(command.operation.body ? [[`${command.command}.body.messages`, command.operation.body.messages]] : [])
  ]);
  let checked = 0;
  for (const [label, messages] of sources) {
    const strings = JSON.stringify(messages).match(/"[^"]*":"[^"]*"/g) || [];
    assert.deepEqual(strings.filter((entry) => !/^"(code|message)":/.test(entry)), [], `${label} has an uncoded message`);
    for (const [path, entry] of messageEntries(messages, label)) {
      const template = catalogMessage(english, messageKeyForCode(entry.code));
      assert.equal(typeof template, "string", `${path}: ${entry.code} has no catalog entry`);
      assert.equal(formatMessage(template, entry.params), entry.message, path);
      checked += 1;
    }
  }
  assert.ok(checked > 60);
});

// A nested object's JSON schema is a reference into the root's definitions, possibly wrapped in allOf or anyOf.
function objectSchemaAt(root, node) {
  const branch = node.$ref ? node : node.allOf?.[0] || node.anyOf?.find((entry) => entry.type !== "null") || node;
  if (typeof branch.$ref === "string") {
    return objectSchemaAt(root, root.definitions[branch.$ref.replace("#/definitions/", "")]);
  }
  return branch === node ? node : objectSchemaAt(root, branch);
}

test("the session answer carries every capability feature normalizeAuthCapabilities produces", () => {
  const featureKeys = Object.keys(normalizeAuthCapabilities().features).sort();
  for (const [label, validator] of [
    ["session", authSessionReadCommand.operation.response],
    ["session unavailable", sessionUnavailableOutputValidator]
  ]) {
    const schema = resolveSchemaTransportSchemaDefinition(validator, { context: label, defaultMode: "replace" });
    const capabilities = objectSchemaAt(schema, schema.properties.authCapabilities);
    const features = objectSchemaAt(schema, capabilities.properties.features);
    assert.deepEqual(Object.keys(features.properties).sort(), featureKeys, `${label} answer drops a feature`);
    assert.deepEqual(objectSchemaAt(schema, features.properties.emailDelivery).enum, [...AUTH_EMAIL_DELIVERIES], label);
  }
});

test("oauth complete command allows provider-less session-pair callbacks", () => {
  const bodySchema = resolveSchemaTransportSchemaDefinition(
    authLoginOAuthCompleteCommand.operation.body,
    {
      context: "auth login oauth complete body",
      defaultMode: "patch"
    }
  );
  const bodyRequired = Array.isArray(bodySchema?.required) ? bodySchema.required : [];
  assert.equal(bodyRequired.includes("provider"), false);

  const responseSchema = resolveSchemaTransportSchemaDefinition(
    authLoginOAuthCompleteCommand.operation.response,
    {
      context: "auth login oauth complete response",
      defaultMode: "replace"
    }
  );
  const responseRequired = Array.isArray(responseSchema?.required) ? responseSchema.required : [];
  assert.equal(responseRequired.includes("provider"), false);
});

test("auth command body validators lowercase email inputs", () => {
  const commands = [
    authRegisterCommand,
    authRegisterConfirmationResendCommand,
    authLoginPasswordCommand,
    authLoginOtpRequestCommand,
    authLoginOtpVerifyCommand,
    authPasswordResetRequestCommand
  ];

  for (const command of commands) {
    const result = command.operation.body.schema.patch({
      email: "  ADA@EXAMPLE.COM  "
    });
    if (Object.hasOwn(result.validatedObject, "email")) {
      assert.equal(result.validatedObject.email, "ada@example.com");
    }
  }
});

test("registration takes the first account's setup code, and confirmation takes a link's code or an 8-character code", () => {
  const registered = authRegisterCommand.operation.body.schema.create({
    email: "owner@example.com",
    password: "correct horse battery staple",
    setupCode: "ABCDE-FGHJK-MNPQR-STVWX"
  });
  assert.equal(registered.validatedObject.setupCode, "ABCDE-FGHJK-MNPQR-STVWX");
  const confirmBody = authRegisterConfirmCommand.operation.body.schema;
  assert.deepEqual(Object.keys(confirmBody.create({ token: "code", password: "correct horse" }).validatedObject), [
    "token",
    "password"
  ]);
  // Which fields a shape needs is the confirm action's checkInput (authActions.test.js); the schema takes either.
  assert.deepEqual(
    confirmBody.create({ email: "Ada@Example.com", pendingRegistration: "handle", code: "7kq2-m9xd" }).validatedObject,
    { email: "ada@example.com", pendingRegistration: "handle", code: "7kq2-m9xd" }
  );
  assert.deepEqual(Object.keys(confirmBody.create({ code: "1".repeat(17) }).errors), ["code"]);

  // The register answer carries the handle; status and inspect take what each needs.
  assert.equal(Object.hasOwn(authRegisterCommand.operation.response.schema.structure, "pendingRegistration"), true);
  const status = authRegisterConfirmationStatusCommand.operation.body.schema;
  assert.deepEqual(Object.keys(status.create({}).errors).sort(), ["email", "pendingRegistration"]);
  const inspect = authRegisterConfirmationInspectCommand.operation.body.schema;
  assert.deepEqual(Object.keys(inspect.create({}).errors), ["token"]);
  assert.deepEqual(
    authRegisterConfirmationInspectCommand.operation.response.schema.create({ ok: true, status: "used", email: "ada@example.com" }).errors,
    {}
  );
  assert.deepEqual(Object.keys(authRegisterConfirmationStatusCommand.operation.response.schema.create({ ok: true, status: "lost" }).errors), ["status"]);
});

test("confirming an authenticator takes its code, and a proof takes a code or a recovery code", () => {
  const confirmBody = authSecondFactorSetupConfirmCommand.operation.body.schema;
  assert.deepEqual(confirmBody.create({ code: "123 456" }).validatedObject, { code: "123 456" });
  assert.deepEqual(Object.keys(confirmBody.create({}).errors), ["code"]);
  const proofBody = authSecondFactorVerifyCommand.operation.body.schema;
  assert.deepEqual(proofBody.create({ code: "123456" }).validatedObject, { code: "123456" });
  assert.deepEqual(proofBody.create({ recoveryCode: "abcde-fghjk" }).validatedObject, { recoveryCode: "abcde-fghjk" });
  assert.deepEqual(Object.keys(proofBody.create({ code: "1".repeat(17) }).errors), ["code"]);
  assert.deepEqual(Object.keys(proofBody.create({ recoveryCode: "x".repeat(33) }).errors), ["recoveryCode"]);
  assert.equal(authSecondFactorRemoveCommand.operation.body, authSecondFactorVerifyCommand.operation.body);
});

test("auth session and oauth start commands expose explicit nested response schemas", () => {
  const sessionResponseSchema = resolveSchemaTransportSchemaDefinition(
    authSessionReadCommand.operation.response,
    {
      context: "auth session read response",
      defaultMode: "replace"
    }
  );
  const sessionUnavailableSchema = resolveSchemaTransportSchemaDefinition(
    authSessionReadCommand.operation.unavailableResponse,
    {
      context: "auth session read unavailable response",
      defaultMode: "replace"
    }
  );
  const oauthStartResponseSchema = resolveSchemaTransportSchemaDefinition(
    authLoginOAuthStartCommand.operation.response,
    {
      context: "auth login oauth start response",
      defaultMode: "replace"
    }
  );

  assert.equal(sessionResponseSchema.properties.oauthProviders.type, "array");
  assert.equal(sessionResponseSchema.properties.oauthProviders.items["x-json-rest-schema"]?.castType, "object");
  assert.equal(Array.isArray(sessionResponseSchema.properties.oauthProviders.items.allOf), true);
  assert.match(sessionResponseSchema.properties.oauthProviders.items.allOf[0]?.$ref || "", /^#\/definitions\//);
  assert.equal(sessionResponseSchema.properties.authCapabilities["x-json-rest-schema"]?.castType, "object");
  assert.equal(Array.isArray(sessionResponseSchema.properties.authCapabilities.allOf), true);
  assert.match(sessionResponseSchema.properties.authCapabilities.allOf[0]?.$ref || "", /^#\/definitions\//);
  assert.equal(sessionResponseSchema.properties.authDenied["x-json-rest-schema"]?.castType, "object");
  assert.equal(Array.isArray(sessionResponseSchema.properties.authDenied.allOf), true);
  assert.match(sessionResponseSchema.properties.authDenied.allOf[0]?.$ref || "", /^#\/definitions\//);
  assert.equal(sessionUnavailableSchema.properties.authCapabilities["x-json-rest-schema"]?.castType, "object");
  assert.equal(Array.isArray(sessionUnavailableSchema.properties.authCapabilities.allOf), true);
  assert.equal(Array.isArray(sessionUnavailableSchema.properties.oauthDefaultProvider.anyOf), true);
  assert.equal(oauthStartResponseSchema.properties.provider.type, "string");
  assert.equal(oauthStartResponseSchema.properties.returnTo.type, "string");
  assert.equal(oauthStartResponseSchema.properties.url.type, "string");
});

test("oauth start takes the invitation a sign-in starts from, as optional text of at most 2048 characters", () => {
  const query = authLoginOAuthStartCommand.operation.query.schema;
  assert.deepEqual(query.patch({ returnTo: "/invite/tok", invitationToken: "inv-1" }).validatedObject,
    { returnTo: "/invite/tok", invitationToken: "inv-1" });
  assert.deepEqual(query.patch({ returnTo: "/home" }).errors, {});
  assert.ok(query.patch({ invitationToken: "x".repeat(2049) }).errors.invitationToken, "too long is refused");
});

test("oauth start takes the first account's setup code, as optional text of at most 64 characters", () => {
  const query = authLoginOAuthStartCommand.operation.query.schema;
  assert.deepEqual(query.patch({ returnTo: "/home", setupCode: "ABCDE-FGHJK" }).validatedObject, { returnTo: "/home", setupCode: "ABCDE-FGHJK" });
  assert.ok(query.patch({ setupCode: "x".repeat(65) }).errors.setupCode, "too long is refused");
});
