import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { normalizeDatabaseClient, toKnexClientId } from "../src/shared/databaseClient.js";
import {
  parseDatabaseUrl,
  resolveDatabaseClientFromEnvironment,
  resolveDatabaseConnectionFromEnvironment,
  resolveKnexConnectionFromEnvironment,
  resolveKnexPool
} from "../src/shared/databaseConnection.js";

test("parseDatabaseUrl parses mysql url fields", () => {
  const parsed = parseDatabaseUrl("mysql://appuser:apppass@db.local:3307/appdb");
  assert.equal(parsed.protocol, "mysql:");
  assert.equal(parsed.host, "db.local");
  assert.equal(parsed.port, 3307);
  assert.equal(parsed.database, "appdb");
  assert.equal(parsed.user, "appuser");
  assert.equal(parsed.password, "apppass");
});

test("resolveDatabaseClientFromEnvironment infers client from DATABASE_URL when DB_CLIENT is absent", () => {
  const client = resolveDatabaseClientFromEnvironment({
    DATABASE_URL: "postgres://user:pass@db.local:5432/appdb"
  });
  assert.equal(client, "pg");
});

test("normalizeDatabaseClient accepts mysql2 and pg, and refuses an empty or unsupported DB_CLIENT by name", () => {
  for (const [value, client] of [["pg", "pg"], [" PG ", "pg"], ["mysql2", "mysql2"], ["MySQL2", "mysql2"]]) {
    assert.equal(normalizeDatabaseClient(value), client);
    assert.equal(toKnexClientId(value), client);
  }
  for (const empty of ["", "  ", null, undefined]) {
    assert.throws(() => normalizeDatabaseClient(empty), { message: "DB_CLIENT is required. Use mysql2 or pg." });
    assert.throws(() => toKnexClientId(empty), { message: "DB_CLIENT is required. Use mysql2 or pg." });
    assert.equal(normalizeDatabaseClient(empty, { allowEmpty: true }), "");
  }
  for (const unsupported of ["mysql", "Postgres", "sqlite3"]) {
    const message = `Unsupported DB_CLIENT "${unsupported.toLowerCase()}". Use one of: mysql2, pg.`;
    assert.throws(() => normalizeDatabaseClient(unsupported), { message });
    assert.throws(() => normalizeDatabaseClient(unsupported, { allowEmpty: true }), { message });
    assert.throws(() => toKnexClientId(unsupported), { message });
  }
});

test("resolveDatabaseClientFromEnvironment refuses an unknown DATABASE_URL protocol and an environment naming neither", () => {
  assert.throws(() => resolveDatabaseClientFromEnvironment({ DATABASE_URL: "sqlite://user:pass@db.local/appdb" }), {
    message: 'Unsupported DATABASE_URL protocol "sqlite:". Use one of: mysql, mysql2, mariadb, postgres, postgresql, pg.'
  });
  for (const env of [{}, { DB_CLIENT: "  ", DATABASE_URL: "" }, undefined]) {
    assert.throws(() => resolveDatabaseClientFromEnvironment(env), {
      message: "DB_CLIENT is required. Set DB_CLIENT or DATABASE_URL."
    });
  }
  assert.equal(resolveDatabaseClientFromEnvironment({ DATABASE_URL: "sqlite://user:pass@db.local/appdb" }, { allowEmpty: true }), "");
  assert.equal(resolveDatabaseClientFromEnvironment({}, { allowEmpty: true }), "");
  assert.equal(resolveDatabaseClientFromEnvironment({ DB_CLIENT: "mysql2", DATABASE_URL: "postgres://u:p@h/d" }), "mysql2");
});

test("resolveDatabaseConnectionFromEnvironment falls back to DATABASE_URL values", () => {
  const connection = resolveDatabaseConnectionFromEnvironment({
    DATABASE_URL: "mysql://urluser:urlpass@db.url.local:3308/url_db_name"
  }, {
    defaultPort: 3306,
    context: "database runtime"
  });

  assert.equal(connection.host, "db.url.local");
  assert.equal(connection.port, 3308);
  assert.equal(connection.database, "url_db_name");
  assert.equal(connection.user, "urluser");
  assert.equal(connection.password, "urlpass");
});

test("resolveDatabaseConnectionFromEnvironment keeps explicit DB_* values over DATABASE_URL", () => {
  const connection = resolveDatabaseConnectionFromEnvironment({
    DATABASE_URL: "mysql://urluser:urlpass@db.url.local:3308/url_db_name",
    DB_HOST: "db.explicit.local",
    DB_PORT: "3310",
    DB_NAME: "explicit_db",
    DB_USER: "explicit_user",
    DB_PASSWORD: "explicit_pass"
  }, {
    defaultPort: 3306,
    context: "database runtime"
  });

  assert.equal(connection.host, "db.explicit.local");
  assert.equal(connection.port, 3310);
  assert.equal(connection.database, "explicit_db");
  assert.equal(connection.user, "explicit_user");
  assert.equal(connection.password, "explicit_pass");
});

test("resolveDatabaseConnectionFromEnvironment returns mutable connection fields for knex", () => {
  const connection = resolveDatabaseConnectionFromEnvironment({
    DATABASE_URL: "mysql://urluser:urlpass@db.url.local:3308/url_db_name"
  }, {
    defaultPort: 3306,
    context: "database runtime"
  });

  assert.equal(Object.isFrozen(connection), false);
  const descriptor = Object.getOwnPropertyDescriptor(connection, "password");
  assert.equal(descriptor?.configurable, true);
  assert.equal(descriptor?.writable, true);
});

test("resolveKnexConnectionFromEnvironment keeps only MySQL DATE columns as strings", () => {
  const mysqlConnection = resolveKnexConnectionFromEnvironment({
    DB_CLIENT: "mysql2",
    DB_HOST: "db.local",
    DB_NAME: "appdb",
    DB_USER: "appuser",
    DB_PASSWORD: "apppass"
  }, {
    client: "mysql2"
  });

  assert.deepEqual(mysqlConnection.dateStrings, ["DATE"]);
  assert.equal(mysqlConnection.supportBigNumbers, true);
  assert.equal(mysqlConnection.bigNumberStrings, true);
  assert.equal(mysqlConnection.timezone, "Z");

  const postgresConnection = resolveKnexConnectionFromEnvironment({
    DB_CLIENT: "pg",
    DB_HOST: "db.local",
    DB_NAME: "appdb",
    DB_USER: "appuser",
    DB_PASSWORD: "apppass"
  }, {
    client: "pg",
    defaultPort: 5432
  });

  assert.equal(postgresConnection.dateStrings, undefined);
  assert.equal(postgresConnection.timezone, undefined);
});

test("resolveKnexPool sets each PostgreSQL session to UTC before the pool hands the connection out", async () => {
  assert.equal(resolveKnexPool("mysql2").afterCreate, undefined, "a MySQL connection needs no session setting");
  const pool = resolveKnexPool("pg");
  const statements = [];
  const connection = {
    query(sql, callback) {
      statements.push(sql);
      callback(null);
    }
  };
  const handedOut = await new Promise((resolve, reject) => {
    pool.afterCreate(connection, (error, created) => (error ? reject(error) : resolve(created)));
  });
  assert.equal(handedOut, connection);
  assert.deepEqual(statements, ["SET TIME ZONE 'UTC'"]);

  // A connection that cannot set its time zone is not handed out.
  const refusal = new Error("permission denied");
  const failed = await new Promise((resolve) => {
    pool.afterCreate({ query: (_sql, callback) => callback(refusal) }, (error) => resolve(error));
  });
  assert.equal(failed, refusal);
});

test("each server's pool keeps DB_POOL_MIN to DB_POOL_MAX connections, by default 2 to 10, and a bad value stops the start", () => {
  assert.deepEqual(resolveKnexPool("mysql2"), { min: 2, max: 10 }, "Knex's own defaults, written out");
  assert.deepEqual(resolveKnexPool("mysql2", { DB_POOL_MIN: "1", DB_POOL_MAX: "4" }), { min: 1, max: 4 });
  assert.deepEqual(resolveKnexPool("mysql2", { DB_POOL_MAX: "1" }), { min: 1, max: 1 }, "the default minimum never passes the maximum");
  const pg = resolveKnexPool("pg", { DB_POOL_MAX: "6" });
  assert.deepEqual([pg.min, pg.max, typeof pg.afterCreate], [2, 6, "function"], "PostgreSQL keeps its UTC session");
  assert.throws(() => resolveKnexPool("mysql2", { DB_POOL_MAX: "ten" }), /DB_POOL_MAX must be a whole number of connections, 1 or more; it is "ten"\./u);
  assert.throws(() => resolveKnexPool("mysql2", { DB_POOL_MAX: "0" }), /DB_POOL_MAX must be a whole number of connections, 1 or more/u);
  assert.throws(() => resolveKnexPool("mysql2", { DB_POOL_MIN: "2.5" }), /DB_POOL_MIN must be a whole number of connections, 0 or more/u);
  assert.throws(() => resolveKnexPool("mysql2", { DB_POOL_MIN: "8", DB_POOL_MAX: "4" }), /DB_POOL_MIN \(8\) is more than DB_POOL_MAX \(4\)/u);
});

// DATABASE_URL's TLS parameters, DB_SSLMODE and DB_SSLROOTCERT become the driver's TLS option (databaseTls.*.test.js
// connects with them to a database that accepts TLS only); every parameter JSKIT does not read, and every value or
// pair of settings it can't follow, stops the start, named, instead of being dropped.
const CA_FILE = fileURLToPath(new URL("./support/tls/ca.pem", import.meta.url));
const CA_TEXT = (await import("node:fs")).readFileSync(CA_FILE, "utf8");
// An empty file, as a mounted secret that was never filled leaves.
const EMPTY_FILE = fileURLToPath(new URL("./support/tls/empty.pem", import.meta.url));

function sslOf(env, client) {
  return resolveKnexConnectionFromEnvironment({ PGSSLMODE: "", ...env }, { client }).ssl;
}

test("the database URL's TLS settings become the driver's TLS option, with libpq's meanings", () => {
  const pg = "postgresql://user:pass@db.example:5432/app";
  assert.equal(sslOf({ DATABASE_URL: pg }, "pg"), undefined, "no TLS setting leaves node-postgres to PGSSLMODE");
  assert.equal(sslOf({ DATABASE_URL: `${pg}?sslmode=disable` }, "pg"), false);
  assert.deepEqual(sslOf({ DATABASE_URL: `${pg}?sslmode=require` }, "pg"), { rejectUnauthorized: false });
  const verifyCa = sslOf({ DATABASE_URL: `${pg}?sslmode=verify-ca&sslrootcert=${CA_FILE}` }, "pg");
  assert.deepEqual([verifyCa.ca, verifyCa.rejectUnauthorized, verifyCa.checkServerIdentity()], [CA_TEXT, true, undefined],
    "verify-ca checks the CA, not the host name");
  const verifyFull = sslOf({ DATABASE_URL: `${pg}?sslmode=verify-full&sslrootcert=${CA_FILE}` }, "pg");
  assert.deepEqual([verifyFull.ca, verifyFull.rejectUnauthorized], [CA_TEXT, true]);
  const withoutCa = sslOf({ DATABASE_URL: `${pg}?sslmode=verify-full` }, "pg");
  assert.deepEqual([withoutCa.ca, withoutCa.rejectUnauthorized], [undefined, true], "without a CA file, Node's CA store checks the certificate");

  // verify-full checks the host the connection reaches: node-postgres alone checks an IP address host against
  // "localhost", so Node's TLS is given the host (databaseTls.postgres.test.js connects so), as a plain value that a
  // test run's settings file keeps.
  const hostOf = (host, env = {}) => sslOf({ DATABASE_URL: `postgresql://user:pass@${host}:5432/app?sslmode=verify-full`, ...env }, "pg").host;
  assert.equal(hostOf("10.1.2.3"), "10.1.2.3");
  assert.equal(hostOf("db.example"), "db.example");
  assert.equal(hostOf("db.url", { DB_HOST: "db.override" }), "db.override", "DB_HOST, the host reached, is the one checked");
  assert.equal(JSON.parse(JSON.stringify(verifyFull)).host, "db.example");
  assert.equal(typeof sslOf({ DATABASE_URL: `${pg}?sslmode=require&sslrootcert=${CA_FILE}` }, "pg").checkServerIdentity, "function",
    "require with a CA file checks the CA, as libpq does");

  const mysql = "mysql://user:pass@db.example:3306/app";
  assert.equal(sslOf({ DATABASE_URL: mysql }, "mysql2"), undefined);
  assert.deepEqual(sslOf({ DATABASE_URL: `${mysql}?sslmode=verify-full&sslrootcert=${CA_FILE}` }, "mysql2"),
    { ca: CA_TEXT, rejectUnauthorized: true, verifyIdentity: true });
  assert.deepEqual(sslOf({ DATABASE_URL: `mariadb://user:pass@db.example/app?ssl-mode=verify_ca&ssl-ca=${CA_FILE}` }, "mysql2"),
    { ca: CA_TEXT, rejectUnauthorized: true, verifyIdentity: false }, "MySQL's own spelling, its values in any case");
  assert.deepEqual(sslOf({ DATABASE_URL: `${mysql}?ssl-mode=REQUIRED` }, "mysql2"), { rejectUnauthorized: false });
  assert.equal(sslOf({ DATABASE_URL: `${mysql}?ssl-mode=DISABLED` }, "mysql2"), false);

  // DB_SSLMODE and DB_SSLROOTCERT, for a connection set with DB_* variables, or agreeing with the URL.
  assert.deepEqual(sslOf({ DB_HOST: "db.example", DB_NAME: "app", DB_USER: "user", DB_SSLMODE: "verify-full", DB_SSLROOTCERT: CA_FILE }, "mysql2"),
    { ca: CA_TEXT, rejectUnauthorized: true, verifyIdentity: true });
  assert.deepEqual(sslOf({ DATABASE_URL: `${pg}?sslmode=require`, DB_SSLMODE: "require" }, "pg"), { rejectUnauthorized: false });
  assert.deepEqual(sslOf({ DATABASE_URL: `${pg}?sslmode=require`, PGSSLMODE: "require" }, "pg"), { rejectUnauthorized: false },
    "a PGSSLMODE that agrees is no conflict");
});

test("a database setting JSKIT can't follow stops the start, named, instead of being dropped", () => {
  const pg = "postgresql://user:pass@db.example:5432/app";
  const mysql = "mysql://user:pass@db.example:3306/app";
  for (const [env, client, refusal] of [
    [{ DATABASE_URL: `${pg}?application_name=app` }, "pg",
      /DATABASE_URL has the parameter "application_name", which JSKIT does not read\. It reads only sslmode, sslrootcert;/u],
    [{ DATABASE_URL: `${pg}?ssl-mode=REQUIRED` }, "pg", /has the parameter "ssl-mode", which JSKIT does not read/u],
    [{ DATABASE_URL: `${mysql}?charset=utf8mb4` }, "mysql2", /It reads only sslmode, sslrootcert, ssl-mode, ssl-ca;/u],
    [{ DATABASE_URL: `${pg}?sslmode=prefer` }, "pg", /DATABASE_URL's sslmode is "prefer"; it must be one of disable, require, verify-ca, verify-full\./u],
    [{ DATABASE_URL: `${pg}?sslmode=Require` }, "pg", /sslmode is "Require"/u],
    [{ DATABASE_URL: `${mysql}?ssl-mode=PREFERRED` }, "mysql2", /ssl-mode is "PREFERRED"; it must be one of DISABLED, REQUIRED, VERIFY_CA, VERIFY_IDENTITY\./u],
    [{ DATABASE_URL: `${pg}?sslmode=require&sslmode=disable` }, "pg", /gives the parameter "sslmode" more than once/u],
    [{ DATABASE_URL: `${mysql}?sslmode=require&ssl-mode=REQUIRED` }, "mysql2", /gives both sslmode and ssl-mode, two names for one setting/u],
    [{ DATABASE_URL: `${pg}?sslmode=require`, DB_SSLMODE: "verify-full" }, "pg",
      /The database TLS mode is named twice, differently: DATABASE_URL's TLS mode is "require" and DB_SSLMODE is "verify-full"\./u],
    [{ DATABASE_URL: `${pg}?sslmode=verify-full&sslrootcert=/a.pem`, DB_SSLROOTCERT: "/b.pem" }, "pg", /TLS CA file is named twice, differently/u],
    [{ DATABASE_URL: `${pg}?sslmode=verify-full`, PGSSLMODE: "disable" }, "pg", /The database TLS mode is "verify-full", but PGSSLMODE is "disable"/u],
    [{ DB_HOST: "h", DB_NAME: "app", DB_USER: "user", DB_SSLMODE: "on" }, "pg", /DB_SSLMODE is "on"; it must be one of/u],
    [{ DATABASE_URL: `${pg}?sslrootcert=${CA_FILE}` }, "pg", /a TLS CA file \(sslrootcert or DB_SSLROOTCERT\) is named, but no TLS mode/iu],
    [{ DATABASE_URL: `${pg}?sslmode=disable&sslrootcert=${CA_FILE}` }, "pg", /TLS mode is disable, but a TLS CA file/u],
    [{ DATABASE_URL: `${pg}?sslmode=verify-full&sslrootcert=/no/such/ca.pem` }, "pg", /The database TLS CA file "\/no\/such\/ca\.pem" can't be read/u],
    [{ DATABASE_URL: "mysql://user:pass@10.1.2.3:3306/app?sslmode=verify-full" }, "mysql2",
      /verify-full can't check the certificate of a MySQL or MariaDB server reached by its IP address \(10\.1\.2\.3\)/u],
    [{ DATABASE_URL: `${mysql}?ssl-mode=VERIFY_IDENTITY`, DB_HOST: "127.0.0.1" }, "mysql2", /reached by its IP address \(127\.0\.0\.1\)/u],
    [{ DATABASE_URL: `${pg}?sslmode=require#verify` }, "pg", /DATABASE_URL has a fragment \(#\.\.\.\), which JSKIT does not read/u],
    [{ DATABASE_URL: `${pg}?sslmode=require&sslrootcert=` }, "pg", /gives the parameter "sslrootcert" no value/u],
    [{ DATABASE_URL: `${mysql}?ssl-ca=` }, "mysql2", /gives the parameter "ssl-ca" no value/u],
    [{ PGSSLMODE: "allow", DB_HOST: "h", DB_NAME: "app", DB_USER: "user" }, "pg", /PGSSLMODE is "allow", which node-postgres does not read: it would connect without TLS/u],
    [{ PGSSLMODE: "verify_full", DATABASE_URL: pg }, "pg", /PGSSLMODE is "verify_full", which node-postgres does not read/u],
    [{ DATABASE_URL: `${pg}?sslmode=verify-full&sslrootcert=${EMPTY_FILE}` }, "pg", /holds no certificate/u]
  ]) {
    assert.throws(() => resolveKnexConnectionFromEnvironment({ PGSSLMODE: "", ...env }, { client }), refusal, JSON.stringify(env));
  }
  // A password with an unencoded "?" puts part of it where a parameter name or value goes: the refusal never shows it.
  for (const url of ["postgres://admin:12?hunter2@db/app", "postgres://admin:12?sslmode=hunter2@db/app"]) {
    assert.throws(() => resolveKnexConnectionFromEnvironment({ PGSSLMODE: "", DATABASE_URL: url }, { client: "pg" }),
      (error) => /JSKIT does not show/u.test(error.message) && !error.message.includes("hunter2"), url);
  }
  assert.deepEqual(sslOf({ DATABASE_URL: pg, PGSSLMODE: "prefer" }, "pg"), undefined, "a PGSSLMODE node-postgres reads is its own");
  assert.throws(() => resolveDatabaseClientFromEnvironment({ DATABASE_URL: `${pg}?connect_timeout=5` }),
    /has the parameter "connect_timeout"/u, "every reader of DATABASE_URL refuses it");
});
