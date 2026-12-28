import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import createKnex from "knex";
import { createPackageTestKnex, requireTestDatabase } from "@jskit-ai/database-runtime/server/testDatabases";
import { checkForeignKeys } from "@jskit-ai/resource-runtime/server";
import { freePort } from "../../../tooling/testUtils/ports.mjs";
import migration from "../migrations/connectors_core_initial.cjs";
import { CONNECTOR_TABLES } from "../src/server/connectorResources.js";
import { createCredentialProtection, createKnexConnectionStore } from "../src/server/storage.js";

// The SQL connection store's behaviour on MariaDB, through withConnection and pruneExpiredAttempts, on a lettered copy
// of TEST_DB_NAME each test claims, so it runs on every MariaDB run and never skips: encryption at rest, the foreign
// keys, reopening through another pool, concurrent saves, rollback, owner isolation of credentials and consent
// attempts, the calendar CLI pattern end to end, the values each call answers, which parts of a scope count, rollback
// of a disconnect and of a failed seal, attempt keys, the newest attempt, and pruning's count and boundary.


/** A lettered copy of TEST_DB_NAME the test claims (createPackageTestKnex() on MySQL), migrated, dropped after the test. */
async function ownDatabase(context) {
  const knex = await createPackageTestKnex(context, { environment: { ...process.env, DB_CLIENT: "mysql2" } });
  await migration.up(knex);
  return knex;
}

const protection = createCredentialProtection({ keys: { test: randomBytes(32) }, activeKeyId: "test" });
const owner = Object.freeze({ applicationId: "test-application", subjectId: "user-a" });
const scope = Object.freeze({ owner, integrationId: "calendar" });
const read = (store, at) => store.withConnection(at, async ({ connection }) => connection);

test("the store needs the application's Knex and credential protection, and answers what each call's work returns", async (context) => {
  requireTestDatabase(process.env);
  const knex = await ownDatabase(context);
  assert.throws(() => createKnexConnectionStore({ knex: {}, protection }), { name: "TypeError", message: "createKnexConnectionStore requires the application's Knex instance." });
  assert.throws(() => createKnexConnectionStore({ knex }), { name: "TypeError", message: "Connector storage requires credential protection." });
  assert.throws(() => createKnexConnectionStore({ knex, protection: { seal: async () => "" } }), { name: "TypeError", message: "Connector storage requires credential protection." });
  const store = createKnexConnectionStore({ knex, protection });
  assert.ok(Object.isFrozen(store));
  assert.deepEqual(Object.keys(store), ["withConnection", "pruneExpiredAttempts"]);

  const answered = await store.withConnection(scope, async (handle) => {
    assert.deepEqual(Object.keys(handle), ["connection", "save", "remove", "putAttempt", "latestAttempt", "consumeAttempt"]);
    assert.equal(handle.connection, null, "a new identity has no connection");
    assert.equal(await handle.save({ status: "connected", tokens: { accessToken: "a" }, at: new Date(Date.UTC(2026, 0, 1)) }), undefined);
    assert.equal(handle.connection, null, "the handle keeps the connection it opened with");
    assert.equal(await handle.putAttempt({ state: "state-1", expiresAt: Date.now() + 60_000 }), undefined);
    return { done: true };
  });
  assert.deepEqual(answered, { done: true });
  assert.deepEqual(await read(store, scope), { status: "connected", tokens: { accessToken: "a" }, at: "2026-01-01T00:00:00.000Z" }, "kept as JSON");
  assert.equal(await store.withConnection(scope, async ({ remove }) => remove()), undefined);
  assert.equal(await read(store, scope), null, "a disconnect leaves no connection");
  assert.equal(await store.withConnection(scope, ({ consumeAttempt }) => consumeAttempt("state-1")), null, "and no attempts");
  await store.withConnection(scope, ({ save }) => save({ status: "reconnected" }));
  assert.deepEqual(await read(store, scope), { status: "reconnected" }, "an identity connects again after a disconnect");
});

test("a connection is the owner's application, subject and integration, and nothing else in the scope", async (context) => {
  requireTestDatabase(process.env);
  const store = createKnexConnectionStore({ knex: await ownDatabase(context), protection });
  await store.withConnection(scope, ({ save }) => save({ account: "calendar-a" }));
  await store.withConnection({ owner, integrationId: "mail" }, ({ save }) => save({ account: "mail-a" }));

  assert.deepEqual(await read(store, scope), { account: "calendar-a" });
  assert.deepEqual(await read(store, { owner, integrationId: "mail" }), { account: "mail-a" }, "each integration of an owner is its own");
  assert.equal(await read(store, { owner: { ...owner, subjectId: "user-b" }, integrationId: "calendar" }), null);
  assert.equal(await read(store, { owner: { ...owner, applicationId: "other-application" }, integrationId: "calendar" }), null);
  // Fields of the owner other than applicationId and subjectId do not separate connections.
  assert.deepEqual(await read(store, { owner: { ...owner, workspaceId: "workspace-9", role: "admin" }, integrationId: "calendar" }), { account: "calendar-a" });
  assert.deepEqual(await read(store, { owner: { subjectId: owner.subjectId, applicationId: owner.applicationId }, integrationId: "calendar" }), { account: "calendar-a" });
});

test("a failed disconnect or a failed seal keeps the connection and its attempts as they were", async (context) => {
  requireTestDatabase(process.env);
  const knex = await ownDatabase(context);
  const store = createKnexConnectionStore({ knex, protection });
  const attempt = { state: "pending-state", codeVerifier: "verifier", expiresAt: Date.now() + 60_000 };
  await store.withConnection(scope, async ({ save, putAttempt }) => {
    await save({ version: 1 });
    await putAttempt(attempt);
  });

  const failure = new Error("revocation failed");
  await assert.rejects(store.withConnection(scope, async ({ remove }) => {
    await remove();
    throw failure;
  }), (error) => error === failure);
  assert.deepEqual(await read(store, scope), { version: 1 });
  assert.deepEqual(await store.withConnection(scope, ({ latestAttempt }) => latestAttempt({ after: Date.now() })), attempt);

  const sealFailure = new Error("vault unavailable");
  const brokenWriter = createKnexConnectionStore({ knex, protection: { ...protection, seal: async () => { throw sealFailure; } } });
  await assert.rejects(brokenWriter.withConnection(scope, async ({ save }) => {
    await save({ version: 2 });
  }), (error) => error === sealFailure);
  assert.deepEqual(await read(store, scope), { version: 1 });
  assert.deepEqual(await store.withConnection(scope, ({ consumeAttempt }) => consumeAttempt(attempt.state)), attempt);

  // A connection whose first work fails leaves no row: its creation rolls back with the work.
  const [{ rows }] = await knex("connector_connections").count({ rows: "*" });
  await assert.rejects(store.withConnection({ ...scope, integrationId: "never-kept" }, async ({ save }) => {
    await save({ version: 1 });
    throw failure;
  }), (error) => error === failure);
  assert.deepEqual(await knex("connector_connections").count({ rows: "*" }), [{ rows }]);
});

test("first uses of new connections at once each create their row once and run their work once", async (context) => {
  requireTestDatabase(process.env);
  const knex = await ownDatabase(context);
  const store = createKnexConnectionStore({ knex, protection });
  const slots = ["one", "two", "three"].map((integrationId) => ({ ...scope, integrationId }));
  let runs = 0;
  const saved = await Promise.all(slots.flatMap((slot) => [1, 2].map(() => store.withConnection(slot, async ({ connection, save }) => {
    runs += 1;
    const version = (connection?.version ?? 0) + 1;
    await save({ version });
    return version;
  }))));
  assert.equal(runs, 6, "each work ran once");
  for (const [index, slot] of slots.entries()) {
    assert.deepEqual(saved.slice(index * 2, index * 2 + 2).sort(), [1, 2], slot.integrationId);
    assert.deepEqual(await read(store, slot), { version: 2 }, slot.integrationId);
  }
  const [{ rows }] = await knex("connector_connections").count({ rows: "*" });
  assert.equal(Number(rows), 3);
});

test("an attempt is keyed by its state alone, the newest live one is answered, and consuming takes it once", async (context) => {
  requireTestDatabase(process.env);
  const store = createKnexConnectionStore({ knex: await ownDatabase(context), protection });
  const now = Date.now();
  const older = { state: "older", expiresAt: now + 10_000, owner, integrationId: "calendar" };
  const newer = { state: "newer", expiresAt: now + 20_000, owner, integrationId: "calendar" };
  await store.withConnection(scope, async ({ putAttempt, latestAttempt }) => {
    assert.equal(await latestAttempt({ after: now }), null);
    await putAttempt(newer);
    await putAttempt(older);
    assert.deepEqual(await latestAttempt({ after: now }), newer, "the attempt that expires last, whatever the order it was put in");
    assert.deepEqual(await latestAttempt({ after: older.expiresAt }), newer);
    assert.equal(await latestAttempt({ after: newer.expiresAt }), null, "an attempt expiring exactly at `after` is not live");
  });

  // The same state twice fails with the driver's own duplicate-key error, for the same connection and, because an
  // attempt's key is its state's hash alone, for another owner's connection too.
  for (const at of [scope, { owner: { ...owner, subjectId: "user-b" }, integrationId: "calendar" }]) {
    await assert.rejects(store.withConnection(at, ({ putAttempt }) => putAttempt({ state: "newer", expiresAt: now + 30_000 })), (error) => {
      assert.equal(error.code, "ER_DUP_ENTRY");
      return true;
    });
  }

  assert.deepEqual(await store.withConnection(scope, ({ consumeAttempt }) => consumeAttempt("older")), older);
  assert.equal(await store.withConnection(scope, ({ consumeAttempt }) => consumeAttempt("older")), null, "taken once");
  assert.deepEqual(await store.withConnection(scope, ({ latestAttempt }) => latestAttempt({ after: now })), newer, "the other attempt stays");
  // A consumed state can be put again.
  await store.withConnection(scope, ({ putAttempt }) => putAttempt({ state: "older", expiresAt: now + 5_000 }));
  assert.equal((await store.withConnection(scope, ({ consumeAttempt }) => consumeAttempt("older"))).expiresAt, now + 5_000);
});

test("pruning removes every connection's attempts that expired by `before`, inclusive, and answers how many", async (context) => {
  requireTestDatabase(process.env);
  const store = createKnexConnectionStore({ knex: await ownDatabase(context), protection });
  const before = Date.now() + 60_000;
  const otherScope = { owner: { ...owner, subjectId: "user-b" }, integrationId: "mail" };
  assert.equal(await store.pruneExpiredAttempts({ before }), 0, "nothing to prune");
  await store.withConnection(scope, async ({ putAttempt }) => {
    await putAttempt({ state: "a-expired", expiresAt: before - 1 });
    await putAttempt({ state: "a-boundary", expiresAt: before });
    await putAttempt({ state: "a-live", expiresAt: before + 1 });
  });
  await store.withConnection(otherScope, ({ putAttempt }) => putAttempt({ state: "b-expired", expiresAt: before - 5_000 }));

  assert.equal(await store.pruneExpiredAttempts({ before }), 3);
  assert.equal(await store.pruneExpiredAttempts({ before }), 0, "pruning again finds nothing");
  for (const state of ["a-expired", "a-boundary"]) {
    assert.equal(await store.withConnection(scope, ({ consumeAttempt }) => consumeAttempt(state)), null, state);
  }
  assert.equal(await store.withConnection(otherScope, ({ consumeAttempt }) => consumeAttempt("b-expired")), null);
  assert.equal((await store.withConnection(scope, ({ consumeAttempt }) => consumeAttempt("a-live"))).state, "a-live");

  // Without `before`, now is the boundary.
  await store.withConnection(scope, async ({ putAttempt }) => {
    await putAttempt({ state: "past", expiresAt: Date.now() - 1_000 });
    await putAttempt({ state: "future", expiresAt: Date.now() + 60_000 });
  });
  assert.equal(await store.pruneExpiredAttempts(), 1);
  assert.equal((await store.withConnection(scope, ({ latestAttempt }) => latestAttempt({ after: 0 }))).state, "future");
});

test("durable connector storage on the test's own database", async (t) => {
  requireTestDatabase(process.env);
  const knex = await ownDatabase(t);
  const connectionSettings = knex.client.config.connection;
  const store = createKnexConnectionStore({ knex, protection });
  const connection = { tokens: { accessToken: "private-access", refreshToken: "private-refresh" }, version: 0 };
  await t.test("the table resources declare exactly the foreign keys the migration creates", async () => {
    const resources = CONNECTOR_TABLES.map(({ resource }) => resource);
    const tables = resources.map((resource) => resource.tableName);
    assert.deepEqual(await checkForeignKeys({ knex, resources, tables }), { missing: [], undeclared: [] });
  });

  await t.test("persists encrypted records and reopens them through another database pool", async () => {
    await store.withConnection(scope, async ({ save }) => save(connection));
    const rows = await knex("connector_connections").select();
    assert.equal(JSON.stringify(rows).includes("private-access"), false);
    const otherKnex = createKnex({ client: "mysql2", connection: connectionSettings, pool: { min: 0, max: 2 } });
    try {
      const reopened = createKnexConnectionStore({ knex: otherKnex, protection });
      assert.deepEqual(await reopened.withConnection(scope, async ({ connection }) => connection), connection);
      await Promise.all([store, reopened].map((instance) => instance.withConnection(scope, async ({ connection, save }) => {
        await save({ ...connection, version: connection.version + 1 });
      })));
      assert.equal(await reopened.withConnection(scope, async ({ connection }) => connection.version), 2);
    } finally { await otherKnex.destroy(); }
  });

  await t.test("rollback preserves the previous record and owners cannot read each other's credentials", async () => {
    await assert.rejects(store.withConnection(scope, async ({ save }) => {
      await save({ version: 999 });
      throw new Error("rollback");
    }), /rollback/u);
    assert.equal(await store.withConnection(scope, async ({ connection }) => connection.version), 2);
    const otherScope = { ...scope, owner: { ...owner, subjectId: "different-user" } };
    assert.equal(await store.withConnection(otherScope, async ({ connection }) => connection), null);
    const rows = await knex("connector_connections").select();
    const saved = rows.find((row) => row.payload);
    const empty = rows.find((row) => !row.payload);
    await knex("connector_connections").where({ connection_key: empty.connection_key }).update({ payload: saved.payload });
    await assert.rejects(store.withConnection(otherScope, async ({ connection }) => connection), { code: "connector_credentials_unavailable" });
    await knex("connector_connections").where({ connection_key: empty.connection_key }).update({ payload: null });
  });

  await t.test("consent is encrypted, scoped, consumed once and invalidated by disconnect", async () => {
    const attempt = { state: "random-authorization-state", codeVerifier: "private-pkce-verifier", owner, integrationId: "calendar", expiresAt: Date.now() + 60_000 };
    await store.withConnection(scope, async ({ putAttempt }) => putAttempt(attempt));
    const rows = await knex("connector_authorization_attempts").select();
    assert.equal(JSON.stringify(rows).includes(attempt.state), false);
    assert.equal(JSON.stringify(rows).includes(attempt.codeVerifier), false);
    const otherScope = { ...scope, owner: { ...owner, applicationId: "different-app" } };
    assert.equal(await store.withConnection(otherScope, async ({ latestAttempt }) => latestAttempt({ after: Date.now() })), null);
    assert.deepEqual(await store.withConnection(scope, async ({ latestAttempt }) => latestAttempt({ after: Date.now() })), attempt);
    assert.equal(await store.withConnection(scope, async ({ latestAttempt }) => latestAttempt({ after: attempt.expiresAt })), null);
    assert.equal(await store.withConnection(otherScope, async ({ consumeAttempt }) => consumeAttempt(attempt.state)), null);
    assert.deepEqual(await store.withConnection(scope, async ({ consumeAttempt }) => consumeAttempt(attempt.state)), attempt);
    assert.equal(await store.withConnection(scope, async ({ consumeAttempt }) => consumeAttempt(attempt.state)), null);
    await store.withConnection(scope, async ({ putAttempt, remove }) => {
      await putAttempt(attempt);
      await remove();
    });
    assert.equal(await store.withConnection(scope, async ({ consumeAttempt }) => consumeAttempt(attempt.state)), null);
    assert.equal(await store.withConnection(scope, async ({ connection }) => connection), null);
  });

  await t.test("expired attempts can be pruned without deleting a live consent attempt", async () => {
    const before = Date.now();
    await store.withConnection(scope, async ({ putAttempt }) => {
      await putAttempt({ state: "expired", expiresAt: before - 1 });
      await putAttempt({ state: "live", expiresAt: before + 60_000 });
    });
    assert.equal(await store.pruneExpiredAttempts({ before }), 1);
    assert.equal(await store.withConnection(scope, async ({ consumeAttempt }) => consumeAttempt("expired")), null);
    assert.equal((await store.withConnection(scope, async ({ consumeAttempt }) => consumeAttempt("live"))).state, "live");
  });

  await t.test("the actual CLI source connects, survives restart, reads data and disconnects", async () => {
    const example = new URL("../../connector-google-calendar/patterns/calendar-cli/example/", import.meta.url);
    const directory = await mkdtemp(join(tmpdir(), "connector-cli-"));
    // The port the CLI's callback server listens on.
    const port = await freePort();
    // The CLI requires DATABASE_URL, and its knexfile reads DB_* before it: both name this test's own database.
    const server = connectionSettings;
    // A test-only environment, never the shell's, which may hold a developer's real keys: PATH, the test run's guards
    // (NODE_OPTIONS's network guard preload and the JSKIT_TEST_* variables, so the CLI reaches only this machine and the
    // test databases), the database's TLS settings when the run names them, and the CLI's own variables below.
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      ["PATH", "NODE_OPTIONS", "DB_SSLMODE", "DB_SSLROOTCERT"].includes(name) || name.startsWith("JSKIT_TEST_")));
    const env = { ...inherited, APP_ENV: "test",
      DATABASE_URL: `mysql://${encodeURIComponent(server.user)}:${encodeURIComponent(server.password ?? "")}@${server.host}:${server.port}/${server.database}`,
      DB_CLIENT: "mysql2", DB_HOST: server.host, DB_PORT: String(server.port), DB_USER: server.user, DB_PASSWORD: server.password ?? "",
      DB_NAME: server.database,
      GOOGLE_CLIENT_SECRET: "test-only-client-secret",
      GOOGLE_CALLBACK_URL: `http://127.0.0.1:${port}/connections/google/callback`,
      CONNECTOR_STORAGE_KEY: randomBytes(32).toString("base64"),
      CONNECTOR_APPLICATION_ID: "cli-example", CONNECTOR_SUBJECT_ID: "local-operator"
    };
    const mock = join(directory, "provider-response.mjs");
    await writeFile(mock, `globalThis.fetch = async (url) => {
      if (String(url) === "https://oauth2.googleapis.com/token") return Response.json({ token_type: "Bearer", access_token: "test-access", refresh_token: "test-refresh", expires_in: 3600 });
      if (new URL(url).origin !== "https://www.googleapis.com") throw new Error("Unexpected test network request");
      return Response.json({ kind: String(url).includes("/events") ? "calendar#events" : "calendar#calendarList", items: [{ id: "calendar-item" }] });
    };`, { mode: 0o600 });
    const children = [];
    function start(command) {
      // From the example's own directory: its knexfile reads the application's package.json and finds the installed
      // packages' migrations from there, as in an application.
      const child = spawn(process.execPath, ["--import", mock, fileURLToPath(new URL("scripts/calendar.js", example)), command], { cwd: fileURLToPath(example), env });
      children.push(child);
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (data) => { stdout += data; });
      child.stderr.on("data", (data) => { stderr += data; });
      const closed = once(child, "close").then(([code]) => {
        assert.equal(code, 0, stderr);
        return stdout;
      });
      return { child, closed };
    }
    try {
      assert.match(await start("validate").closed, /configuration is valid/u);
      const connecting = start("connect");
      const authorization = new Promise((resolve, reject) => {
        let output = "";
        connecting.child.stdout.on("data", (data) => {
          output += data;
          const match = output.match(/https:\/\/accounts\.google\.com\/[^\s]+/u);
          if (match) resolve(new URL(match[0]));
        });
        connecting.child.once("error", reject);
        connecting.child.once("close", () => reject(new Error("CLI exited before authorization started.")));
      });
      const url = await authorization;
      const callback = new URL(env.GOOGLE_CALLBACK_URL);
      callback.searchParams.set("code", "test-code");
      callback.searchParams.set("state", url.searchParams.get("state"));
      assert.equal((await fetch(callback)).status, 200);
      assert.match(await connecting.closed, /"status": "connected"/u);
      assert.match(await start("status").closed, /"status": "connected"/u);
      const events = await start("events").closed;
      assert.match(events, /calendar-item/u);
      assert.equal(events.includes("test-access"), false);
      assert.match(await start("disconnect").closed, /"status": "disconnected"/u);
      assert.match(await start("status").closed, /"status": "disconnected"/u);
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
