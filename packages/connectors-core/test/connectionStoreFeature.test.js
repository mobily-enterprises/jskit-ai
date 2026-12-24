import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import knexLib from "knex";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { createTestResourceRuntime } from "@jskit-ai/resource-runtime/test";
import migration from "../migrations/connectors_core_initial.cjs";
import { createConnectionStoreFeature, createCredentialProtection } from "../src/server/storage.js";
import { createConnectionService, createEnvironmentReferenceResolver } from "../src/server/index.js";
import { clickhouseProvider } from "../../connectors-catalog/src/server/clickhouse.js";
import { googleCalendarProvider } from "../../connector-google-calendar/src/server/provider.js";

const owner = Object.freeze({ applicationId: "app", subjectId: "user-1" });

async function startStore(t) {
  const knex = knexLib({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true, pool: { min: 1, max: 1 } });
  t.after(() => knex.destroy());
  await migration.up(knex);
  const resources = await createTestResourceRuntime({ knex });
  const protection = createCredentialProtection({ keys: { current: randomBytes(32) }, activeKeyId: "current" });
  let store = null;
  const runtime = createCapabilityRuntime({
    inputs: { "runtime.logger": silentLogger },
    providers: [
      EventProvider,
      ActionProvider,
      defineProvider({ id: "test.resources", provides: { resources: "runtime.resources" }, setup: () => ({ resources }) }),
      createConnectionStoreFeature({ protection }),
      defineProvider({ id: "test.connections", requires: { connections: "connectors.store" }, setup({ connections }) { store = connections; } })
    ]
  });
  await runtime.start();
  t.after(() => runtime.shutdown());
  return { knex, store };
}

test("createConnectionStoreFeature owns the connector tables and provides the store on their handles as connectors.store", async (t) => {
  const knex = knexLib({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true, pool: { min: 1, max: 1 } });
  t.after(() => knex.destroy());
  await migration.up(knex);
  const resources = await createTestResourceRuntime({ knex });
  const protection = createCredentialProtection({ keys: { current: randomBytes(32) }, activeKeyId: "current" });
  let store = null;
  const runtime = createCapabilityRuntime({
    inputs: { "runtime.logger": silentLogger },
    providers: [
      EventProvider,
      ActionProvider,
      defineProvider({ id: "test.resources", provides: { resources: "runtime.resources" }, setup: () => ({ resources }) }),
      createConnectionStoreFeature({ protection }),
      defineProvider({ id: "test.connections", requires: { connections: "connectors.store" }, setup({ connections }) { store = connections; } })
    ]
  });
  await runtime.start();
  t.after(() => runtime.shutdown());

  assert.deepEqual(resources.ownedTables().map(({ tableName, featureId }) => [tableName, featureId]), [
    ["connector_connections", "connectors.storage"],
    ["connector_authorization_attempts", "connectors.storage"]
  ]);
  const slot = { owner, integrationId: "calendar" };
  await store.withConnection(slot, async ({ connection, save, putAttempt }) => {
    assert.equal(connection, null);
    await save({ token: "t1" });
    await putAttempt({ state: "s1", expiresAt: 2_000 });
  });
  assert.deepEqual(await store.withConnection(slot, async ({ connection, latestAttempt, consumeAttempt }) => [
    connection,
    (await latestAttempt({ after: 1_000 }))?.state,
    (await consumeAttempt("s1"))?.state,
    await consumeAttempt("s1")
  ]), [{ token: "t1" }, "s1", "s1", null]);
  await store.withConnection(slot, ({ putAttempt }) => putAttempt({ state: "s2", expiresAt: 3_000 }));
  assert.equal(await store.pruneExpiredAttempts({ before: 3_000 }), 1);
});

test("a status read takes no lock and creates no connection row", async (t) => {
  const { knex, store } = await startStore(t);
  const statements = [];
  const record = ({ sql }) => statements.push(sql);
  knex.on("query", record);
  t.after(() => knex.off("query", record));
  const service = createConnectionService({
    appEnv: "test",
    configuration: { schemaVersion: 1, registrations: {}, integrations: { database: {
      provider: "clickhouse", accountMode: "shared", scopes: [], authentication: { method: "none" },
      settings: { httpUrl: "https://database.example:8443/" }
    } } },
    providers: [clickhouseProvider],
    store,
    authorize: async (context) => context,
    resolveReference: async () => "",
    fetchImpl: async () => Response.json({ meta: [], data: [{ ok: 1, user: "default" }], rows: 1 })
  });
  const input = { context: owner, integrationId: "database" };
  const rowCount = async () => Number((await knex("connector_connections").count({ count: "*" }).first()).count);

  const before = await service.status(input);
  assert.notEqual(before.status, "connected");
  assert.equal(await rowCount(), 0);
  await service.connectWithoutCredentials(input);
  statements.length = 0;
  assert.equal((await service.status(input)).status, "connected");
  assert.equal(await rowCount(), 1);
  assert.deepEqual(statements.filter((sql) => !/^select/iu.test(sql)), [], statements.join("\n"));
});

test("resuming an authorization, as Show connection does before each status read, takes no lock and creates no row", async (t) => {
  const { knex, store } = await startStore(t);
  const statements = [];
  const record = ({ sql }) => statements.push(sql);
  knex.on("query", record);
  t.after(() => knex.off("query", record));
  const service = createConnectionService({
    appEnv: "test",
    configuration: {
      schemaVersion: 1,
      registrations: { google: { source: "own", clientId: "client-1", clientSecretRef: "env:GOOGLE_SECRET", callbackUrlRef: "env:CALLBACK" } },
      integrations: { calendar: {
        provider: "google-calendar", accountMode: "per-user", authentication: { method: "oauth2", registrationRef: "google" },
        scopes: ["https://www.googleapis.com/auth/calendar.calendarlist.readonly"]
      } }
    },
    providers: [googleCalendarProvider],
    store,
    authorize: async (context) => context,
    resolveReference: createEnvironmentReferenceResolver({ GOOGLE_SECRET: "client-secret", CALLBACK: "http://127.0.0.1:8080/callback" }),
    fetchImpl: async () => { throw new Error("Unexpected network request"); }
  });
  const input = { context: owner, integrationId: "calendar" };
  const rowCount = async () => Number((await knex("connector_connections").count({ count: "*" }).first()).count);
  const writes = () => statements.filter((sql) => !/^select/iu.test(sql));

  assert.equal(await service.resumeAuthorization(input), null);
  assert.equal(await rowCount(), 0, "a viewer with no attempt gets no row");
  assert.deepEqual(writes(), [], statements.join("\n"));

  const begun = await service.beginAuthorization(input);
  statements.length = 0;
  assert.deepEqual(await service.resumeAuthorization(input), begun, "the pending attempt is still answered");
  assert.deepEqual(writes(), [], statements.join("\n"));
});
