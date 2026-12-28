import assert from "node:assert/strict";
import test from "node:test";

import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { AuthExtensionsProvider } from "@jskit-ai/auth-core/server/providers/AuthExtensionsProvider";
import { createLocalAuthService, hashPassword } from "@jskit-ai/auth-provider-local-core/server/lib/index";
import { AuthLocalProvider } from "@jskit-ai/auth-provider-local-core/server/providers/AuthLocalProvider";
import { LOCAL_AUTH_DB_TABLES } from "../src/server/lib/index.js";
import { AuthLocalDatabaseBackendProvider } from "../src/server/providers/AuthLocalDatabaseBackendProvider.js";
import { localServiceOptions } from "../../auth-provider-local-core/test-support/localService.js";
import { localAuthRuntimeInputs, openMigratedSqlite, openSqliteLocalAuth } from "./support/localAuthRuntime.js";
import packageJson from "../package.json" with { type: "json" };

const packageMetadata = packageJson.jskit;

const DEV_AUTH_SECRET_HEADER = "x-jskit-dev-auth-secret";
const DEV_AUTH_SECRET = "local-db-preview-exchange-secret";

function createReplyFixture() {
  const cookies = {};
  return {
    cookies,
    setCookie(name, value) {
      cookies[name] = value;
    },
    clearCookie(name) {
      delete cookies[name];
    }
  };
}

// The database backend on a migrated SQLite database, counting the transactions it opens.
async function createDbBackendFixture(t, options) {
  const records = await openSqliteLocalAuth(t, options);
  const transactions = { count: 0 };
  records.knex.on("query", ({ sql }) => {
    if (/^begin/iu.test(String(sql))) {
      transactions.count += 1;
    }
  });
  return { ...records, transactions };
}

function createService(backend, { env = {}, ...serviceOptions } = {}) {
  return createLocalAuthService({
    ...localServiceOptions({ env }),
    backend,
    ...serviceOptions
  });
}

function createLocalRequest({ cookies = {}, exchange = false } = {}) {
  return {
    cookies,
    headers: {
      host: "localhost:4100",
      ...(exchange ? { [DEV_AUTH_SECRET_HEADER]: DEV_AUTH_SECRET } : {})
    },
    socket: {
      remoteAddress: "127.0.0.1"
    }
  };
}

test("DB local auth backend implements the storage repository contract", async (t) => {
  const { backend, transactions } = await createDbBackendFixture(t);
  const password = await hashPassword("stored password value");

  await backend.withTransaction(async (tx) => {
    const user = await tx.users.create({
      id: "usr_db_contract",
      email: "contract@example.com",
      displayName: "Contract User",
      password
    });
    assert.equal(user.email, "contract@example.com");
    assert.deepEqual(user.password, password);

    assert.equal((await tx.users.findByEmail("contract@example.com")).id, "usr_db_contract");
    assert.equal((await tx.users.findById("usr_db_contract")).displayName, "Contract User");

    const updated = await tx.users.updateProfile("usr_db_contract", {
      displayName: "Renamed User"
    });
    assert.equal(updated.displayName, "Renamed User");

    const nextPassword = await hashPassword("next password value");
    assert.deepEqual((await tx.users.updatePassword("usr_db_contract", nextPassword)).password, nextPassword);

    const session = await tx.sessions.create({
      id: "ses_db_contract",
      userId: "usr_db_contract",
      tokenHash: "session-token-hash",
      purpose: "normal",
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    });
    assert.equal(session.revokedAt, "");
    assert.equal((await tx.sessions.findByTokenHash("session-token-hash")).id, "ses_db_contract");
    assert.notEqual((await tx.sessions.revoke("ses_db_contract")).revokedAt, "");
    assert.equal(await tx.sessions.revokeForUser("usr_db_contract"), 0);

    const recovery = await tx.recovery.create({
      id: "rec_db_contract",
      userId: "usr_db_contract",
      tokenHash: "recovery-token-hash",
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    });
    assert.equal(recovery.usedAt, "");
    assert.equal((await tx.recovery.findByTokenHash("recovery-token-hash")).id, "rec_db_contract");
    assert.notEqual((await tx.recovery.consume("rec_db_contract")).usedAt, "");
    assert.equal(await tx.recovery.consumeForUser("usr_db_contract", { idPrefix: "rec_" }), 0);
  });

  assert.equal(transactions.count, 1);
});

test("DB local auth backend rejects duplicate users by canonical email", async (t) => {
  const { backend } = await createDbBackendFixture(t);
  const password = await hashPassword("stored password value");

  await backend.withTransaction((tx) => tx.users.create({
    id: "usr_duplicate_1",
    email: "duplicate@example.com",
    displayName: "Duplicate One",
    password
  }));
  // A failed write fails its whole transaction, so the duplicate has one of its own.
  await assert.rejects(
    () =>
      backend.withTransaction((tx) => tx.users.create({
        id: "usr_duplicate_2",
        email: "duplicate@example.com",
        displayName: "Duplicate Two",
        password
      })),
    { status: 409, code: "auth.local.accounts.exists", message: "An account with this id or email already exists." }
  );
  assert.equal((await backend.withTransaction((tx) => tx.users.findByEmail("duplicate@example.com"))).id, "usr_duplicate_1");
  assert.equal(await backend.withTransaction((tx) => tx.users.findById("usr_duplicate_2")), null);
});

test("local auth service works end to end with DB backend", async (t) => {
  const { backend } = await createDbBackendFixture(t);
  const authService = createService(backend);

  const registered = await authService.register({
    email: "DBUser@example.com",
    password: "correct horse battery staple",
    displayName: "DB User"
  });
  assert.equal(registered.actor.email, "dbuser@example.com");

  const login = await authService.login({
    email: "dbuser@example.com",
    password: "correct horse battery staple"
  });
  const reply = createReplyFixture();
  authService.writeSessionCookies(reply, login.session);
  assert.equal((await authService.authenticateRequest({ cookies: reply.cookies })).authenticated, true);

  const recoveryRequest = await authService.requestPasswordReset({
    email: "dbuser@example.com"
  });
  const recoveryToken = new URL(recoveryRequest.recoveryUrl).searchParams.get("token");
  const recovery = await authService.completePasswordRecovery({
    code: recoveryToken,
    type: "recovery"
  });
  const recoveryReply = createReplyFixture();
  authService.writeSessionCookies(recoveryReply, recovery.session);
  await authService.resetPassword(
    {
      password: "updated password value"
    },
    {
      cookies: recoveryReply.cookies
    }
  );

  await assert.rejects(
    () =>
      authService.login({
        email: "dbuser@example.com",
        password: "correct horse battery staple"
      }),
    /Invalid email or password/
  );
  assert.equal(
    (await authService.login({
      email: "dbuser@example.com",
      password: "updated password value"
    })).actor.email,
    "dbuser@example.com"
  );

  const firstNormalLogin = await authService.login({
    email: "dbuser@example.com",
    password: "updated password value"
  });
  const firstReply = createReplyFixture();
  authService.writeSessionCookies(firstReply, firstNormalLogin.session);
  const secondNormalLogin = await authService.login({
    email: "dbuser@example.com",
    password: "updated password value"
  });
  const secondReply = createReplyFixture();
  authService.writeSessionCookies(secondReply, secondNormalLogin.session);

  const signOutResult = await authService.signOutOtherSessions({ cookies: secondReply.cookies });
  // The password reset revoked every earlier session; of the three sign-ins since, all but this one are revoked.
  assert.equal(signOutResult.revokedSessions, 2);
  assert.equal((await authService.authenticateRequest({ cookies: firstReply.cookies })).authenticated, false);

  await authService.changePassword(
    {
      cookies: secondReply.cookies
    },
    {
      currentPassword: "updated password value",
      newPassword: "changed password value"
    }
  );
  await assert.rejects(
    () =>
      authService.login({
        email: "dbuser@example.com",
        password: "updated password value"
      }),
    /Invalid email or password/
  );
  assert.equal(
    (await authService.login({
      email: "dbuser@example.com",
      password: "changed password value"
    })).actor.email,
    "dbuser@example.com"
  );
});

test("local database auth uses the shared native login-as session contract", async (t) => {
  const { backend } = await createDbBackendFixture(t);
  const password = await hashPassword("stored password value");
  await backend.withTransaction((tx) => tx.users.create({
    displayName: "Database Preview User",
    email: "preview-db@example.com",
    id: "usr_preview_db",
    password
  }));
  const authService = createService(backend, {
    env: {
      AUTH_DEV_BYPASS_ENABLED: "true",
      AUTH_DEV_BYPASS_SECRET: DEV_AUTH_SECRET
    }
  });

  const impersonated = await authService.devLoginAs({
    email: "PREVIEW-DB@EXAMPLE.COM"
  }, createLocalRequest({
    exchange: true
  }));
  assert.equal(impersonated.actor.id, "usr_preview_db");
  assert.equal(impersonated.session.purpose, "dev-auth");

  const reply = createReplyFixture();
  authService.writeSessionCookies(reply, impersonated.session);
  const authenticated = await authService.authenticateRequest(createLocalRequest({
    cookies: reply.cookies
  }));
  assert.equal(authenticated.authenticated, true);
  assert.equal(authenticated.actor.email, "preview-db@example.com");
  assert.equal(authenticated.sessionPurpose, "dev-auth");
  assert.equal(authenticated.signIn.purpose, "dev-auth", "a development sign-in says so where its sign-in is told");
});

// The application's profiles, read and synchronized on the database's own pool outside local auth's transactions, as
// users-core's profile projector does.
function poolProfileProjector(knex) {
  async function profileOf(identity) {
    await knex.raw("select 1");
    return { ...identity, id: `profile-${identity.id}`, profileSource: "users" };
  }
  return { findByIdentity: profileOf, syncIdentityProfile: profileOf };
}

// Before, each of these read or synchronized the app profile inside its transaction, on a second connection, so on a
// pool of N connections N of them at once each held one and waited for ever for another; on a pool of one, a single
// sign-in did. A query waits 2 s for the connection, so such a sign-in fails with knex's timeout instead of hanging.
test("local sign-in reads the app profile outside its transactions, so sign-ins at once on a one-connection pool finish", async (t) => {
  const { backend, knex } = await createDbBackendFixture(t, { acquireConnectionTimeout: 2000 });
  assert.equal(knex.client.pool.max, 1, "SQLite's pool has one connection.");
  const password = await hashPassword("stored password value");
  await backend.withTransaction(async (tx) => {
    for (const name of ["ada", "grace"]) {
      await tx.users.create({ id: `usr_${name}`, email: `${name}@example.com`, displayName: name, password });
    }
  });
  const authService = createService(backend, {
    env: { AUTH_DEV_BYPASS_ENABLED: "true", AUTH_DEV_BYPASS_SECRET: DEV_AUTH_SECRET },
    profileProjector: poolProfileProjector(knex)
  });

  const devSignIns = await Promise.all(["ada", "grace"].map((name) =>
    authService.devLoginAs({ email: `${name}@example.com` }, createLocalRequest({ exchange: true }))));
  assert.deepEqual(devSignIns.map((result) => [result.actor.appUserId, result.session.purpose]),
    [["profile-usr_ada", "dev-auth"], ["profile-usr_grace", "dev-auth"]]);

  const signIns = await Promise.all(["ada", "grace"].map((name) =>
    authService.login({ email: `${name}@example.com`, password: "stored password value" })));
  assert.deepEqual(signIns.map((result) => result.actor.appUserId), ["profile-usr_ada", "profile-usr_grace"]);

  const reset = await authService.requestPasswordReset({ email: "ada@example.com" });
  const recovered = await authService.completePasswordRecovery({
    code: new URL(reset.recoveryUrl).searchParams.get("token"),
    type: "recovery"
  });
  assert.equal(recovered.session.purpose, "recovery");

  const reply = createReplyFixture();
  authService.writeSessionCookies(reply, signIns[1].session);
  const renamed = await authService.updateDisplayName({ cookies: reply.cookies }, { displayName: "Grace H." });
  assert.equal(renamed.profile.displayName, "Grace H.");
});

test("local auth DB backend works with custom password strategy", async (t) => {
  const { backend } = await createDbBackendFixture(t);
  const authService = createService(backend, {
    passwordStrategy: {
      async hashPassword(password) {
        return {
          algorithm: "test-strategy",
          version: "v1",
          salt: "",
          hash: `stored-${password}`
        };
      },
      async verifyPassword(password, record) {
        return record?.algorithm === "test-strategy" && record.hash === `stored-${password}`;
      }
    }
  });

  await authService.register({
    email: "strategy-db@example.com",
    password: "strategy password value",
    displayName: "Strategy DB"
  });
  const login = await authService.login({
    email: "strategy-db@example.com",
    password: "strategy password value"
  });
  assert.equal(login.actor.email, "strategy-db@example.com");
});

test("local auth service tells a disabled DB-backed account's right password that it is disabled", async (t) => {
  const { backend } = await createDbBackendFixture(t);
  const password = await hashPassword("disabled password value");
  await backend.withTransaction((tx) =>
    tx.users.create({
      id: "usr_disabled",
      email: "disabled@example.com",
      displayName: "Disabled",
      password,
      disabled: true
    })
  );
  const authService = createService(backend);

  await assert.rejects(
    () =>
      authService.login({
        email: "disabled@example.com",
        password: "disabled password value"
      }),
    { status: 403, code: "auth.local.login.disabled", message: "This account is disabled." }
  );
});

test("local auth DB backend still supports lazy profile projection", async (t) => {
  const { backend } = await createDbBackendFixture(t);
  let projectionCalls = 0;
  const authService = createService(backend, {
    profileProjector: {
      async findByIdentity() {
        return null;
      },
      async syncIdentityProfile(profile) {
        projectionCalls += 1;
        return {
          ...profile,
          id: "projected-db-user",
          profileSource: "users"
        };
      }
    }
  });

  const registered = await authService.register({
    email: "projected-db@example.com",
    password: "projected password value",
    displayName: "Projected DB"
  });

  assert.equal(projectionCalls, 1);
  assert.equal(registered.actor.appUserId, "projected-db-user");
  assert.equal(registered.actor.profileSource, "users");
});

test("package metadata declares portable local auth DB migrations without install mutations", () => {
  assert.deepEqual(packageMetadata.migrations, { directories: ["migrations"] });
  assert.equal(Object.hasOwn(packageMetadata, "mutations"), false);
  assert.equal(Object.hasOwn(packageMetadata, "ci"), false);
  assert.deepEqual(
    packageMetadata.metadata.jskit.tableOwnership.tables.map((table) => table.tableName),
    [
      LOCAL_AUTH_DB_TABLES.users,
      LOCAL_AUTH_DB_TABLES.sessions,
      LOCAL_AUTH_DB_TABLES.recovery,
      LOCAL_AUTH_DB_TABLES.identities,
      LOCAL_AUTH_DB_TABLES.oauthAttempts,
      LOCAL_AUTH_DB_TABLES.signInFailures,
      LOCAL_AUTH_DB_TABLES.registrations,
      LOCAL_AUTH_DB_TABLES.secondFactors,
      LOCAL_AUTH_DB_TABLES.passes,
      LOCAL_AUTH_DB_TABLES.connectionTickets
    ]
  );
});

test("installing the DB backend capability makes local auth database-backed", async (t) => {
  const { inputs } = await localAuthRuntimeInputs(await openMigratedSqlite(t));
  let authService = null;
  const probe = defineProvider({
    id: "test.auth.local-db.probe",
    requires: { authService: "auth.service" },
    setup({ authService: service }) {
      authService = service;
      return {};
    }
  });
  const runtime = createCapabilityRuntime({
    inputs: {
      "runtime.app-root": process.cwd(),
      "runtime.env": {
        AUTH_LOCAL_SESSION_SECRET: "test-secret",
        AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "response",
        APP_PUBLIC_URL: "http://localhost:5173",
        AUTH_LOCAL_EMAIL_CONFIRMATION: "false",
        APP_ENV: "test"
      },
      "runtime.logger": console,
      ...inputs
    },
    providers: [
      AuthExtensionsProvider,
      AuthLocalDatabaseBackendProvider,
      AuthLocalProvider,
      probe
    ]
  });
  await runtime.start();
  assert.deepEqual(runtime.diagnostics().providerOrder, [
    "auth.extensions",
    "auth.local.database-backend",
    "auth.local",
    "test.auth.local-db.probe"
  ]);
  const registered = await authService.register({
    email: "provider-db@example.com",
    password: "provider password value",
    displayName: "Provider DB"
  });
  assert.equal(registered.actor.email, "provider-db@example.com");
});

test("local auth DB backend rejects competing capability ownership", async (t) => {
  const { inputs } = await localAuthRuntimeInputs(await openMigratedSqlite(t));
  assert.throws(() => createCapabilityRuntime({
    inputs: {
      "auth.local.backend": { async withTransaction() {} },
      ...inputs
    },
    providers: [AuthLocalDatabaseBackendProvider]
  }), /auth\.local\.backend.*supplied both/);
});
