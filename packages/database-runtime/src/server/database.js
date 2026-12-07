import diagnosticsChannel from "node:diagnostics_channel";
import { normalizeDatabaseClient, toKnexClientId } from "../shared/databaseClient.js";
import { resolveKnexConnectionFromEnvironment, resolveKnexPool } from "../shared/databaseConnection.js";
import { loadKnexFactory } from "./knexFactory.js";
import { RATE_LIMITS_TABLE } from "./rateLimits.js";
import { refuseNonTestDatabase } from "./testDatabaseGuard.js";

// The diagnostics channel that carries each statement the shared Knex sends (Knex's `query` event: its `sql`,
// `bindings` and method), for observers in the process that booted the runtime, such as countRuntimeQueries().
const RUNTIME_QUERY_CHANNEL = "jskit:database:query";

/** @param {import("./types.js").RuntimeDatabaseDriver} driver */
function resolveDriverDialectId(driver) {
  const dialectId = normalizeDatabaseClient(driver.DIALECT_ID, { allowEmpty: true });
  if (!dialectId) {
    throw new Error("The installed database driver did not expose a valid dialect id.");
  }
  return dialectId;
}

/**
 * The database connection every feature shares: the installed driver and its Knex client. Table work opens its
 * transactions through its handle's withTransaction. In a process a test run gave its databases, it refuses any other
 * (testDatabaseGuard.js).
 * @param {object} dependencies
 * @param {import("./types.js").RuntimeDatabaseDriver} dependencies.driver
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} dependencies.env
 */
function createDatabase({ driver, env }) {
  const dialectId = resolveDriverDialectId(driver);
  const configuredClient = normalizeDatabaseClient(env.DB_CLIENT, { allowEmpty: true });
  if (configuredClient && configuredClient !== dialectId) {
    throw new Error(`DB_CLIENT="${configuredClient}" does not match installed database driver "${dialectId}".`);
  }

  const pool = resolveKnexPool(dialectId, env);
  const connection = resolveKnexConnectionFromEnvironment(env, {
    client: dialectId,
    defaultPort: dialectId === "pg" ? 5432 : 3306,
    context: "database runtime"
  });
  refuseNonTestDatabase(env, connection.database);
  /** @type {import("./types.js").RuntimeKnex} */
  const knex = loadKnexFactory()({
    client: toKnexClientId(dialectId),
    connection,
    ...(pool ? { pool } : {})
  });
  const statements = diagnosticsChannel.channel(RUNTIME_QUERY_CHANNEL);
  knex.on("query", (query) => statements.publish(query));

  return Object.freeze({
    driver,
    knex
  });
}

// The tables database-runtime keeps outside table resources (its migration's `http_rate_limits`, the shared route
// rate-limit counts), for an app test's expectEveryTableOwned infrastructureTables.
const DATABASE_RUNTIME_INFRASTRUCTURE_TABLES = Object.freeze([RATE_LIMITS_TABLE]);

export { DATABASE_RUNTIME_INFRASTRUCTURE_TABLES, RUNTIME_QUERY_CHANNEL, createDatabase };
