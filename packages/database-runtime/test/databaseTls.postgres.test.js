import assert from "node:assert/strict";
import test from "node:test";
import { createDatabase } from "../src/server/database.js";
import { OTHER_CA, TEST_CA, startTlsOnlyDatabaseProxy } from "./support/tlsOnlyDatabaseProxy.js";

// The runtime's TLS settings against a PostgreSQL database that accepts TLS connections only: the run's server behind
// a TLS-only proxy (tlsOnlyDatabaseProxy.js). Runs beside the PostgreSQL test database: DB_NAME set to TEST_DB_NAME
// (and the usual DB_HOST, DB_PORT, DB_USER and DB_PASSWORD), DB_CLIENT unset or pg. Before JSKIT read them,
// DATABASE_URL's TLS parameters were dropped and every one of these connected without TLS.
const TEST_DB_NAME = process.env.TEST_DB_NAME?.trim();
const ON_TEST_DATABASE = Boolean(TEST_DB_NAME) && process.env.DB_NAME === TEST_DB_NAME;
const POSTGRES_CLIENT = !process.env.DB_CLIENT || process.env.DB_CLIENT === "pg";
const SKIP = ON_TEST_DATABASE && POSTGRES_CLIENT ? false : "not on a PostgreSQL test database (DB_NAME=$TEST_DB_NAME)";

test("the runtime's PostgreSQL connections follow DATABASE_URL's TLS settings against a TLS-only database", {
  skip: SKIP
}, async (context) => {
  const { DB_HOST, DB_PORT, DB_USER, DB_PASSWORD } = process.env;
  const target = { host: DB_HOST, port: Number(DB_PORT) || 5432 };
  const credentials = `${encodeURIComponent(DB_USER)}:${encodeURIComponent(DB_PASSWORD || "")}`;
  // Its certificate names localhost, the host the runtime reaches it by.
  const proxy = await startTlsOnlyDatabaseProxy(context, "postgres", target);
  const address = `${credentials}@localhost:${proxy.port}/${TEST_DB_NAME}`;

  /** One query on the runtime's own connection to the TLS-only database, with `env` as the whole environment. */
  async function query(env) {
    const { knex } = createDatabase({
      driver: { DIALECT_ID: "pg" },
      env: { ...env, TEST_DB_NAME, PGSSLMODE: "", DB_POOL_MIN: "0", DB_POOL_MAX: "1" }
    });
    try {
      const { rows } = await knex.raw("SELECT 1 AS one");
      return rows[0].one;
    } finally {
      await knex.destroy();
    }
  }

  for (const [name, env] of [
    ["sslmode=verify-full with sslrootcert", { DATABASE_URL: `postgresql://${address}?sslmode=verify-full&sslrootcert=${TEST_CA}` }],
    ["DB_SSLMODE=verify-ca with DB_SSLROOTCERT", { DATABASE_URL: `postgres://${address}`, DB_SSLMODE: "verify-ca", DB_SSLROOTCERT: TEST_CA }],
    ["sslmode=require", { DATABASE_URL: `postgresql://${address}?sslmode=require` }]
  ]) {
    const before = proxy.stats.secure;
    assert.equal(await query(env), 1, `${name} connects`);
    assert.equal(proxy.stats.secure, before + 1, `${name} connects over TLS`);
  }

  await assert.rejects(query({ DATABASE_URL: `postgresql://${address}?sslmode=verify-full&sslrootcert=${OTHER_CA}` }),
    /certificate/u, "a certificate another CA signed is refused");
  await assert.rejects(query({ DATABASE_URL: `postgresql://${address}?sslmode=disable` }),
    /accepts only TLS connections/u, "the database refuses a connection without TLS");
  assert.equal(proxy.stats.refused, 1);

  // verify-full checks the host the runtime reaches, an address included (node-postgres alone checks an address
  // against "localhost"): the localhost certificate is refused at 127.0.0.1, and the 127.0.0.1 one taken there.
  const byAddress = await startTlsOnlyDatabaseProxy(context, "postgres", target, { host: "127.0.0.1" });
  await assert.rejects(query({
    DATABASE_URL: `postgresql://${credentials}@127.0.0.1:${byAddress.port}/${TEST_DB_NAME}?sslmode=verify-full&sslrootcert=${TEST_CA}`
  }), /does not match certificate's altnames/u, "a certificate for localhost does not pass for 127.0.0.1");
  const atAddress = await startTlsOnlyDatabaseProxy(context, "postgres", target, { certificate: "loopback-ip", host: "127.0.0.1" });
  const addressed = `${credentials}@127.0.0.1:${atAddress.port}/${TEST_DB_NAME}`;
  assert.equal(await query({ DATABASE_URL: `postgresql://${addressed}?sslmode=verify-full&sslrootcert=${TEST_CA}` }), 1);
  // And a certificate the CA signed for another host: verify-ca takes it, verify-full refuses it for localhost.
  const elsewhere = `${credentials}@localhost:${atAddress.port}/${TEST_DB_NAME}`;
  await assert.rejects(query({ DATABASE_URL: `postgresql://${elsewhere}?sslmode=verify-full&sslrootcert=${TEST_CA}` }),
    /does not match certificate's altnames/u, "verify-full checks the host name");
  assert.equal(await query({ DATABASE_URL: `postgresql://${elsewhere}?sslmode=verify-ca&sslrootcert=${TEST_CA}` }), 1);
});
