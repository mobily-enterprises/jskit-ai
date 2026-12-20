import assert from "node:assert/strict";
import test from "node:test";
import { createDatabase } from "../src/server/database.js";
import { createPackageTestKnex } from "../src/server/testDatabases.js";
import { OTHER_CA, TEST_CA, startTlsOnlyDatabaseProxy } from "./support/tlsOnlyDatabaseProxy.js";

// The runtime's TLS settings against a MariaDB or MySQL database that accepts TLS connections only: the run's server
// behind a TLS-only proxy (tlsOnlyDatabaseProxy.js), in a lettered copy of TEST_DB_NAME the test claims. Before JSKIT
// read them, DATABASE_URL's TLS parameters were dropped and every one of these connected without TLS.

test("the runtime's MySQL connections follow DATABASE_URL's TLS settings against a TLS-only database", async (context) => {
  const claimed = await createPackageTestKnex(context, { environment: { ...process.env, DB_CLIENT: "mysql2" } });
  const { host, port, user, password, database } = claimed.client.config.connection;
  const target = { host, port };
  const credentials = `${encodeURIComponent(user)}:${encodeURIComponent(password)}`;
  // Its certificate names localhost, the host the runtime reaches it by.
  const proxy = await startTlsOnlyDatabaseProxy(context, "mysql", target);
  const address = `${credentials}@localhost:${proxy.port}/${database}`;

  /** One query on the runtime's own connection to the TLS-only database, with `env` as the whole environment. */
  async function query(env) {
    const { knex } = createDatabase({ driver: { DIALECT_ID: "mysql2" }, env: { ...env, DB_POOL_MIN: "0", DB_POOL_MAX: "1" } });
    try {
      const [rows] = await knex.raw("SELECT 1 AS one");
      return rows[0].one;
    } finally {
      await knex.destroy();
    }
  }

  for (const [name, env] of [
    ["sslmode=verify-full with sslrootcert", { DATABASE_URL: `mysql://${address}?sslmode=verify-full&sslrootcert=${TEST_CA}` }],
    ["MySQL's ssl-mode=VERIFY_IDENTITY with ssl-ca", { DATABASE_URL: `mariadb://${address}?ssl-mode=VERIFY_IDENTITY&ssl-ca=${TEST_CA}` }],
    ["DB_SSLMODE=verify-ca with DB_SSLROOTCERT", { DATABASE_URL: `mysql://${address}`, DB_SSLMODE: "verify-ca", DB_SSLROOTCERT: TEST_CA }],
    ["sslmode=require", { DATABASE_URL: `mysql://${address}?sslmode=require` }]
  ]) {
    const before = proxy.stats.secure;
    assert.equal(await query(env), 1, `${name} connects`);
    assert.equal(proxy.stats.secure, before + 1, `${name} connects over TLS`);
  }

  await assert.rejects(query({ DATABASE_URL: `mysql://${address}?sslmode=verify-full&sslrootcert=${OTHER_CA}` }),
    /certificate/u, "a certificate another CA signed is refused");
  await assert.rejects(query({ DATABASE_URL: `mysql://${address}?sslmode=disable` }),
    /accepts only TLS connections/u, "the database refuses a connection without TLS");
  assert.equal(proxy.stats.refused, 1);

  // A certificate the CA signed for another host (127.0.0.1): verify-ca takes it, verify-full refuses it for localhost.
  const elsewhere = await startTlsOnlyDatabaseProxy(context, "mysql", target, { certificate: "loopback-ip" });
  const elsewhereAddress = `${credentials}@localhost:${elsewhere.port}/${database}`;
  assert.equal(await query({ DATABASE_URL: `mysql://${elsewhereAddress}?sslmode=verify-ca&sslrootcert=${TEST_CA}` }), 1);
  await assert.rejects(query({ DATABASE_URL: `mysql://${elsewhereAddress}?sslmode=verify-full&sslrootcert=${TEST_CA}` }),
    /does not match certificate's altnames/u, "verify-full checks the host name");
  assert.equal(elsewhere.stats.secure, 1);
});
