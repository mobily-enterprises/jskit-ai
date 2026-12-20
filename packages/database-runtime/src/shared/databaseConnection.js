import { readFileSync } from "node:fs";
import { isIP } from "node:net";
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
  if (parsed.hash) {
    throw new Error(`${context} has a fragment (#...), which JSKIT does not read: remove it, or write a # in the password as %23.`);
  }

  const databaseName = normalizeText(decodeURIComponent(String(parsed.pathname || "").replace(/^\/+/, "")));
  const user = normalizeText(decodeURIComponent(parsed.username || ""));
  const password = decodeURIComponent(parsed.password || "");
  const protocol = normalizeText(parsed.protocol).toLowerCase();

  return Object.freeze({
    protocol,
    host: normalizeText(parsed.hostname),
    port: toPositiveInteger(parsed.port, 0),
    database: databaseName,
    user,
    password,
    tls: urlTlsSettings(parsed.searchParams, protocol, context)
  });
}

// The TLS modes JSKIT reads, with libpq's meanings: disable (no TLS), require (TLS, the certificate unchecked, unless a
// CA is named: then as verify-ca, as libpq does), verify-ca (TLS, the certificate signed by the CA) and verify-full (as
// verify-ca, and the certificate names the host). libpq's allow and prefer fall back to a connection without TLS, so
// they are refused rather than taken for safe ones.
const TLS_MODES = Object.freeze(["disable", "require", "verify-ca", "verify-full"]);
// MySQL's and MariaDB's own spelling of the same modes (ssl-mode); PREFERRED falls back to no TLS, so it is refused.
const MYSQL_TLS_MODES = Object.freeze({
  DISABLED: "disable",
  REQUIRED: "require",
  VERIFY_CA: "verify-ca",
  VERIFY_IDENTITY: "verify-full"
});
// The PGSSLMODE values node-postgres reads itself; any other (allow, or a misspelt mode) it takes for no TLS.
const PG_SSL_MODES = Object.freeze(["disable", "prefer", "require", "verify-ca", "verify-full", "no-verify"]);
const MYSQL_PROTOCOLS = new Set(["mysql:", "mysql2:", "mariadb:"]);

/**
 * A URL parameter's name or value as a refusal may show it: quoted when it is a plain word, and otherwise not shown,
 * since in a URL whose password holds an unencoded "?" or "#" it is part of the password.
 * @param {string} text
 */
function shown(text) {
  return /^[\w.-]{1,64}$/u.test(text) ? `"${text}"` : "a text JSKIT does not show (it may hold part of the password: percent-encode the password)";
}

/**
 * A TLS mode one setting names, checked: one of TLS_MODES.
 * @param {string} value
 * @param {string} setting What names it, for the refusal.
 */
function tlsMode(value, setting) {
  if (TLS_MODES.includes(value)) {
    return value;
  }
  throw new Error(
    `${setting} is ${shown(value)}; it must be one of ${TLS_MODES.join(", ")}. ` +
      "(allow and prefer fall back to a connection without TLS, so JSKIT does not accept them.)"
  );
}

/**
 * The TLS settings a database URL's parameters name: sslmode and sslrootcert (a CA file) for every engine, and for
 * MySQL and MariaDB also their own ssl-mode and ssl-ca. Any other parameter, one given twice, or both spellings of
 * one setting is refused, naming it: a URL parameter is never dropped unread.
 * @param {URLSearchParams} parameters
 * @param {string} protocol
 * @param {string} context
 * @returns {{ mode: string, ca: string }}
 */
function urlTlsSettings(parameters, protocol, context) {
  const mysql = MYSQL_PROTOCOLS.has(protocol);
  const accepted = mysql ? ["sslmode", "sslrootcert", "ssl-mode", "ssl-ca"] : ["sslmode", "sslrootcert"];
  const given = new Map();
  for (const [name, value] of parameters) {
    if (!accepted.includes(name)) {
      throw new Error(
        `${context} has the parameter ${shown(name)}, which JSKIT does not read. It reads only ${accepted.join(", ")}; ` +
          "set the connection's other settings with DB_* variables, or remove the parameter."
      );
    }
    if (given.has(name)) {
      throw new Error(`${context} gives the parameter "${name}" more than once; give it once.`);
    }
    if (!normalizeText(value)) {
      throw new Error(`${context} gives the parameter "${name}" no value; give it one, or remove it.`);
    }
    given.set(name, normalizeText(value));
  }
  for (const [one, other] of [["sslmode", "ssl-mode"], ["sslrootcert", "ssl-ca"]]) {
    if (given.has(one) && given.has(other)) {
      throw new Error(`${context} gives both ${one} and ${other}, two names for one setting; give one.`);
    }
  }
  let mode = given.has("sslmode") ? tlsMode(given.get("sslmode"), `${context}'s sslmode`) : "";
  if (given.has("ssl-mode")) {
    const value = given.get("ssl-mode");
    mode = MYSQL_TLS_MODES[value.toUpperCase()] || "";
    if (!mode) {
      throw new Error(
        `${context}'s ssl-mode is ${shown(value)}; it must be one of ${Object.keys(MYSQL_TLS_MODES).join(", ")}. ` +
          "(PREFERRED falls back to a connection without TLS, so JSKIT does not accept it.)"
      );
    }
  }
  return { mode, ca: given.get("sslrootcert") ?? given.get("ssl-ca") ?? "" };
}

/**
 * One setting from the places that may name it: the one named, or nothing; two that differ are refused, naming both,
 * so neither quietly wins.
 * @param {string} setting
 * @param {Array<[string, string]>} sources Each place and the value it names ("" for none).
 */
function agreedSetting(setting, sources) {
  const named = sources.filter(([, value]) => value);
  const differing = named.find(([, value]) => value !== named[0][1]);
  if (differing) {
    throw new Error(
      `The database ${setting} is named twice, differently: ${named[0][0]} is "${named[0][1]}" and ` +
        `${differing[0]} is "${differing[1]}". Set it in one place.`
    );
  }
  return named[0]?.[1] || "";
}

/**
 * The connection's TLS settings: from DATABASE_URL's parameters (urlTlsSettings), or DB_SSLMODE and DB_SSLROOTCERT;
 * two that differ are refused. For PostgreSQL, a PGSSLMODE that differs from them is refused too: node-postgres reads
 * PGSSLMODE itself only when JSKIT names no mode. Null when nothing names a mode.
 * @param {Record<string, unknown>} source
 * @param {{ tls: { mode: string, ca: string } } | null} parsedUrl
 * @param {string} client
 * @returns {{ mode: string, ca: string } | null}
 */
function resolveTlsSettings(source, parsedUrl, client) {
  const modeSetting = normalizeText(source.DB_SSLMODE);
  const mode = agreedSetting("TLS mode", [
    ["DATABASE_URL's TLS mode", parsedUrl?.tls.mode || ""],
    ["DB_SSLMODE", modeSetting ? tlsMode(modeSetting, "DB_SSLMODE") : ""]
  ]);
  const ca = agreedSetting("TLS CA file", [
    ["DATABASE_URL's sslrootcert", parsedUrl?.tls.ca || ""],
    ["DB_SSLROOTCERT", normalizeText(source.DB_SSLROOTCERT)]
  ]);
  const driverMode = normalizeText(source.PGSSLMODE ?? process.env.PGSSLMODE);
  if (client === "pg" && driverMode && !PG_SSL_MODES.includes(driverMode)) {
    throw new Error(
      `PGSSLMODE is ${shown(driverMode)}, which node-postgres does not read: it would connect without TLS. ` +
        `node-postgres reads ${PG_SSL_MODES.join(", ")}; or name the mode in DATABASE_URL (sslmode) or DB_SSLMODE.`
    );
  }
  if (client === "pg" && mode && driverMode && driverMode !== mode) {
    throw new Error(
      `The database TLS mode is "${mode}", but PGSSLMODE is "${driverMode}". Set it in one place: ` +
        "PGSSLMODE applies only when DATABASE_URL and DB_SSLMODE name no TLS mode."
    );
  }
  if (!mode) {
    if (ca) {
      throw new Error("A TLS CA file (sslrootcert or DB_SSLROOTCERT) is named, but no TLS mode: set sslmode (or DB_SSLMODE) to verify-ca or verify-full.");
    }
    return null;
  }
  if (mode === "disable" && ca) {
    throw new Error("The database TLS mode is disable, but a TLS CA file (sslrootcert or DB_SSLROOTCERT) is named: remove one.");
  }
  return { mode: mode === "require" && ca ? "verify-ca" : mode, ca };
}

/**
 * The driver's TLS option for the connection's TLS settings: node-postgres's `ssl` and mysql2's `ssl`, both handed
 * to Node's TLS. Without a CA file the certificate is checked against Node's CA store (NODE_EXTRA_CA_CERTS adds to it).
 * verify-full checks the certificate names `host`, the host the connection reaches. Both drivers leave Node to check
 * an IP address host against "localhost": node-postgres is given the host, and mysql2, which takes none, refuses one.
 * @param {{ mode: string, ca: string }} tls
 * @param {string} client
 * @param {string} host
 */
function driverTlsOption(tls, client, host) {
  if (client !== "pg" && client !== "mysql2") {
    throw new Error(`Database TLS settings apply to PostgreSQL, MySQL and MariaDB, not to the "${client || "unknown"}" client.`);
  }
  if (tls.mode === "disable") {
    return false;
  }
  if (tls.mode === "require") {
    return { rejectUnauthorized: false };
  }
  const checksHost = tls.mode === "verify-full";
  if (checksHost && client === "mysql2" && isIP(host)) {
    throw new Error(
      `The database TLS mode verify-full can't check the certificate of a MySQL or MariaDB server reached by its IP ` +
        `address (${host}): the mysql2 driver checks an address against "localhost". Connect by the host name the ` +
        "certificate names, or use verify-ca."
    );
  }
  let ca;
  if (tls.ca) {
    try {
      ca = readFileSync(tls.ca, "utf8");
    } catch (error) {
      throw new Error(`The database TLS CA file "${tls.ca}" can't be read: ${error.message}`);
    }
    // An empty file would leave Node's own CA store checking the certificate, not the CA named.
    if (!ca.includes("-----BEGIN CERTIFICATE-----")) {
      throw new Error(`The database TLS CA file "${tls.ca}" holds no certificate (PEM, "-----BEGIN CERTIFICATE-----").`);
    }
  }
  // node-postgres hands its ssl option to Node's TLS, which checks the name `host` gives (a plain value, so the option
  // keeps it written to a test run's settings file).
  let hostCheck = { verifyIdentity: checksHost };
  if (client === "pg") {
    hostCheck = checksHost ? { host } : { checkServerIdentity: () => undefined };
  }
  return {
    ...(ca ? { ca } : {}),
    rejectUnauthorized: true,
    ...hostCheck
  };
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
  const source = env && typeof env === "object" ? env : {};
  const tls = resolveTlsSettings(source, parseDatabaseUrl(source.DATABASE_URL, { allowEmpty: true }), resolvedClient);
  const reached = resolveDatabaseConnectionFromEnvironment(env, {
    defaultHost,
    defaultPort,
    context
  });
  const connection = tls ? { ...reached, ssl: driverTlsOption(tls, resolvedClient, reached.host) } : reached;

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
