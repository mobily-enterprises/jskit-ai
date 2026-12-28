import { writeFile } from "node:fs/promises";
import createKnex from "knex";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { createTestResourceRuntime } from "@jskit-ai/resource-runtime/test";
import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";
import initialMigration from "../../migrations/auth_local_db_initial.cjs";
import oauthMigration from "../../migrations/auth_local_db_oauth.cjs";
import oauthInvitationMigration from "../../migrations/auth_local_db_oauth_invitation.cjs";
import oauthSetupCodeMigration from "../../migrations/auth_local_db_oauth_setup_code.cjs";
import protectionMigration from "../../migrations/auth_local_db_protection.cjs";
import registrationsCodesMigration from "../../migrations/auth_local_db_registrations_codes.cjs";
import sessionsAppTokensMigration from "../../migrations/auth_local_db_sessions_app_tokens.cjs";
import sessionsMetadataMigration from "../../migrations/auth_local_db_sessions_metadata.cjs";
import signInFactsMigration from "../../migrations/auth_local_db_sign_in_facts.cjs";
import signInTicketsMigration from "../../migrations/auth_local_db_sign_in_tickets.cjs";
import usedPassesMigration from "../../migrations/auth_local_db_used_passes.cjs";
import disabledMessageMigration from "../../migrations/auth_local_db_users_disabled_message.cjs";
import emailVerifiedMigration from "../../migrations/auth_local_db_users_email_verified.cjs";
import firstAccountMigration from "../../migrations/auth_local_db_users_first_account.cjs";
import pendingEmailMigration from "../../migrations/auth_local_db_users_pending_email.cjs";
import secondFactorsMigration from "../../migrations/auth_local_db_users_second_factors.cjs";
import { AuthLocalDatabaseBackendProvider } from "../../src/server/providers/AuthLocalDatabaseBackendProvider.js";

// Every local auth migration, in the order Knex runs their files.
const LOCAL_AUTH_MIGRATIONS = Object.freeze([
  initialMigration,
  oauthMigration,
  oauthInvitationMigration,
  oauthSetupCodeMigration,
  protectionMigration,
  registrationsCodesMigration,
  sessionsAppTokensMigration,
  sessionsMetadataMigration,
  signInFactsMigration,
  signInTicketsMigration,
  usedPassesMigration,
  disabledMessageMigration,
  emailVerifiedMigration,
  firstAccountMigration,
  pendingEmailMigration,
  secondFactorsMigration
]);

/**
 * The capabilities an application gives local auth's database backend, on the test's Knex: the database, an action
 * catalogue and a resource runtime, which a test runtime takes as inputs beside its own providers.
 * @param {import("knex").Knex} knex
 */
async function localAuthRuntimeInputs(knex) {
  return {
    inputs: {
      "runtime.database": { knex },
      "runtime.actions": createActionCatalogue(),
      "runtime.resources": await createTestResourceRuntime({ knex })
    }
  };
}

/**
 * Local auth's database backend started on the test's migrated Knex, as an application starts it. The test reaches
 * its records through what the backend provides: `auth.local.backend` and the owner APIs.
 * @param {import("knex").Knex} knex
 * @param {{ events?: { publish(event: object): unknown } }} [options] The runtime events the backend announces ended
 *   logins on; none by default.
 */
async function startLocalAuthRecords(knex, { events } = {}) {
  const { inputs } = await localAuthRuntimeInputs(knex);
  if (events) inputs["runtime.events"] = events;
  // An application table of the test's own, whose handle opens the caller's transactions.
  // A second start on the same database (a second server) finds it made.
  if (!(await knex.schema.hasTable("test_app_records"))) {
    await knex.schema.createTable("test_app_records", (table) => {
      table.increments("id");
      table.string("note", 40);
    });
  }
  const { appRecords } = await inputs["runtime.resources"].own("test.app", [defineTableResource({
    name: "appRecords",
    tableName: "test_app_records",
    ownership: "public",
    schema: { note: { type: "string", nullable: true } }
  })]);
  let capabilities = null;
  const probe = defineProvider({
    id: "test.auth.local-db.records",
    requires: {
      backend: "auth.local.backend",
      accounts: "auth.local.accounts",
      sessions: "auth.local.sessions",
      recovery: "auth.local.recovery",
      connectionTickets: "auth.connection-tickets"
    },
    setup(received) {
      capabilities = received;
      return {};
    }
  });
  const runtime = createCapabilityRuntime({ inputs, providers: [AuthLocalDatabaseBackendProvider, probe] });
  await runtime.start();

  return Object.freeze({
    ...capabilities,
    // The resource runtime local sign-in and the test's own table own their tables through.
    resourceRuntime: inputs["runtime.resources"],
    /** Stops the runtime, as a closing server does before it closes the database. */
    shutdown: () => runtime.shutdown(),
    /**
     * Runs work in a caller's transaction, the one application code opens with its own handle's withTransaction,
     * handing it the options its owner API calls pass on. Failed work rejects with the work's own error.
     * @template T
     * @param {(options: Record<string, unknown>) => Promise<T>} work
     * @returns {Promise<T>}
     */
    inCallerTransaction(work) {
      return appRecords.withTransaction({}, work);
    }
  });
}

let migratedSnapshot = null;

/**
 * The migrated database every SQLite test starts from, serialized: the migrations run once for the test file's
 * process, and each test opens a copy of their result instead of replaying the history.
 * @returns {Promise<Buffer>}
 */
function migratedSqliteSnapshot() {
  migratedSnapshot ??= (async () => {
    const knex = createKnex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
    try {
      await knex.raw("PRAGMA foreign_keys = ON");
      for (const migration of LOCAL_AUTH_MIGRATIONS) {
        await migration.up(knex);
      }
      const connection = await knex.client.acquireConnection();
      try {
        return connection.serialize();
      } finally {
        await knex.client.releaseConnection(connection);
      }
    } finally {
      await knex.destroy();
    }
  })();
  return migratedSnapshot;
}

/**
 * A migrated SQLite database of the test's own, in memory unless `filename` names a file, which enforces its foreign
 * keys and is closed after the test. It starts as a copy of the file's one migrated database (migratedSqliteSnapshot);
 * a `filename` that already holds a database is opened as it is.
 * @param {import("node:test").TestContext} context
 * @param {{ acquireConnectionTimeout?: number, filename?: string }} [options] how long a query waits for the pool's one
 *   connection, and the database file
 */
async function openMigratedSqlite(context, { acquireConnectionTimeout = 60_000, filename = ":memory:" } = {}) {
  const snapshot = await migratedSqliteSnapshot();
  if (filename !== ":memory:") {
    await writeFile(filename, snapshot, { flag: "wx" }).catch((error) => {
      if (error?.code !== "EEXIST") throw error;
    });
  }
  const knex = createKnex({
    client: "better-sqlite3",
    // better-sqlite3 opens a serialized database given as a Buffer in memory, as a copy of its own.
    connection: { filename: filename === ":memory:" ? Buffer.from(snapshot) : filename },
    useNullAsDefault: true,
    acquireConnectionTimeout
  });
  context.after(() => knex.destroy());
  await knex.raw("PRAGMA foreign_keys = ON");
  return knex;
}

/**
 * Local auth's records in a migrated in-memory SQLite database of the test's own.
 * @param {import("node:test").TestContext} context
 * @param {Parameters<typeof openMigratedSqlite>[1] & Parameters<typeof startLocalAuthRecords>[1]} [options]
 */
async function openSqliteLocalAuth(context, { events, ...options } = {}) {
  const knex = await openMigratedSqlite(context, options);
  return Object.freeze({ knex, ...(await startLocalAuthRecords(knex, { events })) });
}

export { LOCAL_AUTH_MIGRATIONS, localAuthRuntimeInputs, openMigratedSqlite, openSqliteLocalAuth, startLocalAuthRecords };
