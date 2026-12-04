import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { normalizeDatabaseClient } from "./databaseClient.js";

const DATABASE_URL_PROTOCOL_TO_CLIENT = Object.freeze({
  "mysql:": "mysql2",
  "mysql2:": "mysql2",
  "mariadb:": "mysql2",
  "postgres:": "pg",
  "postgresql:": "pg",
  "pg:": "pg"
});

function toPositiveInteger(value, fallback) {
  const parsed = Number.parseInt(normalizeText(value), 10);
  if (Number.isInteger(parsed) && parsed > 0) {
    return parsed;
  }
  return fallback;
}

function parseDatabaseUrl(databaseUrl, { context = "DATABASE_URL", allowEmpty = false } = {}) {
  const normalized = normalizeText(databaseUrl);
  if (!normalized) {
    if (allowEmpty) {
      return null;
    }
    throw new Error(`${context} is required.`);
  }

  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`${context} must be a valid absolute URL.`);
  }

  const databaseName = normalizeText(decodeURIComponent(String(parsed.pathname || "").replace(/^\/+/, "")));
  const user = normalizeText(decodeURIComponent(parsed.username || ""));
  const password = decodeURIComponent(parsed.password || "");

  return Object.freeze({
    protocol: normalizeText(parsed.protocol).toLowerCase(),
    host: normalizeText(parsed.hostname),
    port: toPositiveInteger(parsed.port, 0),
    database: databaseName,
    user,
    password
  });
}

function resolveDatabaseClientFromEnvironment(env = {}, { allowEmpty = false } = {}) {
  const source = env && typeof env === "object" ? env : {};
  const explicitClient = normalizeText(source.DB_CLIENT);
  if (explicitClient) {
    return normalizeDatabaseClient(explicitClient, { allowEmpty });
  }

  const parsedUrl = parseDatabaseUrl(source.DATABASE_URL, { allowEmpty: true });
  const inferredClient = parsedUrl ? DATABASE_URL_PROTOCOL_TO_CLIENT[parsedUrl.protocol] || "" : "";
  if (inferredClient) {
    return normalizeDatabaseClient(inferredClient, { allowEmpty });
  }

  if (allowEmpty) {
    return "";
  }

  if (parsedUrl) {
    throw new Error(
      `Unsupported DATABASE_URL protocol "${parsedUrl.protocol}". Use one of: mysql, mysql2, mariadb, postgres, postgresql, pg.`
    );
  }

  throw new Error("DB_CLIENT is required. Set DB_CLIENT or DATABASE_URL.");
}

function resolveDatabaseConnectionFromEnvironment(
  env = {},
  {
    defaultHost = "localhost",
    defaultPort = 3306,
    context = "database runtime"
  } = {}
) {
  const source = env && typeof env === "object" ? env : {};
  const parsedUrl = parseDatabaseUrl(source.DATABASE_URL, { allowEmpty: true });

  const host = normalizeText(source.DB_HOST) || normalizeText(parsedUrl?.host) || defaultHost;
  const port = toPositiveInteger(source.DB_PORT, parsedUrl?.port || defaultPort);

  const database = normalizeText(source.DB_NAME) || normalizeText(parsedUrl?.database);
  if (!database) {
    throw new Error(`DB_NAME is required for ${context}. Set DB_NAME or DATABASE_URL.`);
  }

  const user = normalizeText(source.DB_USER) || normalizeText(parsedUrl?.user);
  if (!user) {
    throw new Error(`DB_USER is required for ${context}. Set DB_USER or DATABASE_URL.`);
  }

  const hasDbPassword = Object.prototype.hasOwnProperty.call(source, "DB_PASSWORD");
  const password = hasDbPassword ? String(source.DB_PASSWORD ?? "") : String(parsedUrl?.password || "");

  return {
    host,
    port,
    database,
    user,
    password
  };
}

function resolveKnexConnectionFromEnvironment(
  env = {},
  {
    client = "",
    defaultHost = "localhost",
    defaultPort = 3306,
    context = "database runtime"
  } = {}
) {
  const resolvedClient = client
    ? normalizeDatabaseClient(client, { allowEmpty: true })
    : resolveDatabaseClientFromEnvironment(env, { allowEmpty: true });
  const connection = resolveDatabaseConnectionFromEnvironment(env, {
    defaultHost,
    defaultPort,
    context
  });

  if (resolvedClient === "mysql2") {
    return {
      ...connection,
      supportBigNumbers: true,
      bigNumberStrings: true,
      dateStrings: ["DATE"],
      timezone: "Z"
    };
  }

  return connection;
}

// Runs on each new PostgreSQL connection before the pool hands it out.
function setPostgresSessionToUtc(connection, done) {
  connection.query("SET TIME ZONE 'UTC'", (error) => done(error, connection));
}

/**
 * A pool size setting of the environment as a whole number, `fallback` when it isn't set; one that isn't a whole
 * number of at least `least` stops the start, naming it.
 * @param {Record<string, unknown>} env
 * @param {string} name
 * @param {number} fallback
 * @param {number} least
 */
function poolSetting(env, name, fallback, least) {
  const text = normalizeText(env[name]);
  if (!text) {
    return fallback;
  }
  const value = /^\d+$/u.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < least) {
    throw new Error(`${name} must be a whole number of connections, ${least} or more; it is "${text}".`);
  }
  return value;
}

/**
 * How many connections a server's Knex pool keeps: DB_POOL_MIN (default 2, or DB_POOL_MAX when that is less: kept open
 * while idle, so the reads a request starts together after a quiet spell go together, each on a connection) and
 * DB_POOL_MAX (default 10, as Knex's own). Each server of an app that runs several keeps its own pool, so these bound
 * what they take of the database's connections together. A value that isn't a whole number, or a minimum past the
 * maximum, stops the start.
 * @param {Record<string, unknown>} env
 * @returns {{ min: number, max: number }}
 */
function resolvePoolSize(env) {
  const max = poolSetting(env, "DB_POOL_MAX", 10, 1);
  const min = poolSetting(env, "DB_POOL_MIN", Math.min(2, max), 0);
  if (min > max) {
    throw new Error(`DB_POOL_MIN (${min}) is more than DB_POOL_MAX (${max}): a server can't keep more connections open than it may have.`);
  }
  return { min, max };
}

/**
 * The Knex pool settings of a dialect: its size from the environment (resolvePoolSize: DB_POOL_MIN and DB_POOL_MAX),
 * and for PostgreSQL a session in UTC whatever the server's default time zone, as a MySQL connection does with
 * timezone "Z". PostgreSQL reads a date-time written without an offset (as the "datetime-utc" storage writes it) in
 * the session's time zone, and formats timestamptz values and date functions in it, so a non-UTC session would shift
 * stored instants.
 * @param {string} client The dialect id: "mysql2" or "pg".
 * @param {Record<string, unknown>} [env] The runtime environment, for the pool's size; none takes the defaults.
 * @returns {{ min: number, max: number, afterCreate?: (connection: any, done: (error: unknown, connection: any) => void) => void }}
 */
function resolveKnexPool(client, env = {}) {
  const size = resolvePoolSize(env);
  return normalizeDatabaseClient(client) === "pg" ? { ...size, afterCreate: setPostgresSessionToUtc } : size;
}

export {
  parseDatabaseUrl,
  resolveDatabaseClientFromEnvironment,
  resolveDatabaseConnectionFromEnvironment,
  resolveKnexConnectionFromEnvironment,
  resolveKnexPool
};
