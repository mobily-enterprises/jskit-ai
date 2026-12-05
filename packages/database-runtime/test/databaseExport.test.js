import assert from "node:assert/strict";
import test from "node:test";
import { createDatabase } from "@jskit-ai/database-runtime/server/database";

test("createDatabase is a package entry, so an app's test of its pool settings imports no internal file", async (t) => {
  const { knex } = createDatabase({
    driver: { DIALECT_ID: "pg" },
    env: { DB_HOST: "127.0.0.1", DB_NAME: "pool_check", DB_USER: "u", DB_PASSWORD: "p", DB_POOL_MIN: "0", DB_POOL_MAX: "3" }
  });
  t.after(() => knex.destroy());
  assert.equal(knex.client.config.pool.max, 3);
});
