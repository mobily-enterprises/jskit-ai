import assert from "node:assert/strict";
import test from "node:test";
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
