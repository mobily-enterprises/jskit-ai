import assert from "node:assert/strict";
import test from "node:test";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPair, exportPKCS8 } from "jose";
import { parseIntegrationConfiguration } from "../../connectors-core/src/shared/configuration.js";
import { connectorDefinitions } from "../src/shared/definitions.js";
import { firebaseMessagingScope } from "../src/shared/firebase-cloud-messaging.js";
import { createConfiguredAiModel } from "../patterns/ai-connections/example/ai-model.js";
import { applicationConnections } from "../patterns/api-key-connection/example/connections.js";
import { openNotificationConnections } from "../patterns/firebase-messaging/example/server/notifications.js";
import { projectSourceScanner } from "../patterns/source-scanning/example/source-scanner.js";
import { makeTestDirectory } from "../../../tooling/test-support/testDirectory.mjs";

// The pattern examples are the code and configuration readers copy; these tests fail when one drifts from the
// provider schemas or the composition APIs it calls.
const PATTERNS = fileURLToPath(new URL("../patterns/", import.meta.url));
const context = { applicationId: "example-app", subjectId: "example-owner" };
const authorize = async (owner) => owner;

async function exampleConfigurations() {
  const files = [];
  for (const entry of await readdir(PATTERNS, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(PATTERNS, entry.name, "example", "integrations.json");
    try {
      files.push({ pattern: entry.name, file, text: await readFile(file, "utf8") });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return files;
}

async function directory(t, prefix) {
  const created = await makeTestDirectory(prefix);
  t.after(() => rm(created, { recursive: true, force: true }));
  return created;
}

test("every pattern's example integrations.json validates against the catalog's provider definitions", async () => {
  const examples = await exampleConfigurations();
  assert.deepEqual(examples.map(({ pattern }) => pattern).sort(), [
    "api-key-connection", "assistant-mcp", "assistant-mcp-oauth", "aws-storage-queries", "event-delivery",
    "oauth-connection", "public-image", "redshift-queries"
  ]);
  for (const { pattern, text } of examples) {
    const configuration = parseIntegrationConfiguration(text, { providers: connectorDefinitions });
    assert.ok(Object.keys(configuration.integrations).length > 0, `${pattern} declares at least one integration.`);
  }
});

test("the api-key-connection example composes a connection service from its own integrations.json", async (t) => {
  const root = await directory(t, "pattern-api-key-");
  const configFile = path.join(root, "integrations.json");
  await writeFile(configFile, await readFile(path.join(PATTERNS, "api-key-connection", "example", "integrations.json")));
  // The example uses the global fetch, so the provider's API is stubbed there before it composes.
  const requests = [], domains = { object: "list", has_more: false, data: [] };
  t.mock.method(globalThis, "fetch", async (address, init) => { requests.push({ url: String(address), init }); return Response.json(domains); });
  const service = await applicationConnections({ authorize, configFile, env: {
    APP_ENV: "test", CONNECTOR_STATE_DIRECTORY: root, CONNECTOR_STORAGE_KEY: Buffer.alloc(32, 3).toString("base64"),
    RESEND_API_KEY: "example-resend-key"
  } });
  const mail = { context, integrationId: "mail" };
  assert.equal((await service.connectApiKey(mail)).status, "connected");
  assert.deepEqual(await service.invoke({ ...mail, operation: "domains.list" }), domains);
  assert.deepEqual(requests.map(({ url }) => url), ["https://api.resend.com/domains?limit=20", "https://api.resend.com/domains?limit=20"]);
  assert.equal(new Headers(requests[1].init.headers).get("authorization"), "Bearer example-resend-key");
  // Outside production (APP_ENV) an email is logged and answered as simulated, never sent.
  t.mock.method(console, "info", () => {});
  assert.deepEqual(await service.invoke({ ...mail, operation: "emails.send", input: { from: "app@example.com", to: ["one@example.com"],
    subject: "Hello", text: "Hello", idempotencyKey: "example-1" } }), { simulated: true });
  assert.equal(requests.length, 2);
});

test("the firebase-messaging example composes a connection service", async (t) => {
  const root = await directory(t, "pattern-firebase-");
  const configurationPath = path.join(root, "integrations.json");
  await writeFile(configurationPath, JSON.stringify({ schemaVersion: 1, registrations: {}, integrations: { push: {
    provider: "firebase-cloud-messaging", accountMode: "shared", scopes: [firebaseMessagingScope],
    settings: { projectId: "example-project", clientMode: "server" },
    authentication: { method: "service-account", secretRef: "env:FIREBASE_SERVICE_ACCOUNT" }
  } } }));
  // The example reads the service account from its environment and uses the global fetch, stubbed here.
  const keys = await generateKeyPair("RS256", { extractable: true });
  const account = { type: "service_account", project_id: "example-project", private_key_id: "a".repeat(40),
    private_key: await exportPKCS8(keys.privateKey), client_email: "messaging@example-project.iam.gserviceaccount.com",
    token_uri: "https://oauth2.googleapis.com/token", universe_domain: "googleapis.com" };
  const requests = [];
  t.mock.method(globalThis, "fetch", async (address, init) => {
    requests.push(String(address));
    return String(address) === account.token_uri ? Response.json({ token_type: "Bearer", access_token: "example-access", expires_in: 3600 })
      : Response.json({ name: "projects/example-project/messages/example-receipt" });
  });
  const service = await openNotificationConnections({ configurationPath, runtimeDirectory: root,
    credentialKey: Buffer.alloc(32, 4), environment: { APP_ENV: "test", FIREBASE_SERVICE_ACCOUNT: JSON.stringify(account) },
    authorizeConnectionOperation: authorize });
  const push = { context, integrationId: "push" };
  assert.equal((await service.connectServiceAccount(push)).status, "connected");
  assert.deepEqual(requests, [account.token_uri, "https://fcm.googleapis.com/v1/projects/example-project/messages:send"]);
  // Outside production (APP_ENV) a push notification is logged and answered as simulated, never sent.
  t.mock.method(console, "info", () => {});
  assert.deepEqual(await service.invoke({ ...push, operation: "messages.send",
    input: { message: { topic: "news", notification: { title: "Hello" } } } }), { simulated: true });
  assert.equal(requests.length, 2);
});

test("the source-scanning example composes a Wiz scanner", async (t) => {
  const root = await directory(t, "pattern-wiz-");
  const configFile = path.join(root, "integrations.json");
  await writeFile(configFile, JSON.stringify({ schemaVersion: 1, registrations: {
    wiz: { source: "own", grantType: "client_credentials", clientId: "example-client", clientSecretRef: "env:WIZ_SECRET" }
  }, integrations: { security: { provider: "wiz", accountMode: "shared", scopes: [],
    authentication: { method: "oauth2", registrationRef: "wiz" }, settings: {} } } }));
  const scanner = await projectSourceScanner({ configFile, installedWizCliPath: path.join(root, "wizcli"), authorize,
    resolveReference: async () => "secret", resolveScanTarget: async () => ({ directory: root, revision: "example-revision" }) });
  // The configured integration reaches the runner: the CLI the example names is not installed here.
  await assert.rejects(scanner.scan({ context, integrationId: "security" }), { code: "connector_runner_unavailable" });
  await assert.rejects(scanner.scan({ context, integrationId: "other" }), { code: "connector_not_found" });
});

test("the ai-connections example resolves the configured model and hands it to the application's factory", async () => {
  const configuration = { schemaVersion: 1, registrations: {}, integrations: { suggestions: {
    provider: "ai", accountMode: "shared", scopes: [], settings: { model: "deepseek/deepseek-flash" },
    authentication: { method: "api-key", secretRef: "env:DEEPSEEK_API_KEY" }
  } } };
  const created = [];
  const model = createConfiguredAiModel({ configuration, authorize, resolveReference: async () => "example-key",
    createModel: (parameters) => { created.push(parameters); return "model"; } });
  assert.equal(await model({ context, integrationId: "suggestions" }), "model");
  assert.equal(created.length, 1);
  assert.equal(created[0].providerId, "deepseek");
  assert.equal(created[0].model, "deepseek-flash");
});
