import assert from "node:assert/strict";
import test from "node:test";
import packageJson from "../package.json" with { type: "json" };

test("database-runtime exposes migration configuration without authoring mutations", () => {
  assert.equal(packageJson.exports?.["./server/knexMigrationConfig"], "./src/server/knexMigrationConfig.js");
  assert.equal(packageJson.exports?.["./server/databaseSetup"], "./src/server/databaseSetup.js");
  assert.equal(Object.hasOwn(packageJson.jskit, "mutations"), false);
  assert.equal(Object.hasOwn(packageJson.jskit, "ci"), false);
  assert.equal(Object.hasOwn(packageJson.jskit, "options"), false);
  assert.equal(Object.hasOwn(packageJson.jskit.metadata.apiSummary, "containerTokens"), false);
  assert.deepEqual(packageJson.jskit.capabilities, {
    provides: ["runtime.database", "runtime.http.rate-limits"],
    requires: ["runtime.database.driver", "runtime.env", "runtime.logger"]
  });
});

// runtime.database is createDatabase()'s { driver, knex }: a transaction's only way in is the table handle's
// withTransaction, so the summary agents read from the catalog names no transaction manager.
test("database-runtime's DatabaseProvider summary names only what runtime.database holds", () => {
  const { summary } = packageJson.jskit.metadata.apiSummary.surfaces
    .find(({ subpath }) => subpath === "./server/providers/DatabaseProvider");
  assert.equal(summary, "Provides the runtime.database capability: the selected driver and its Knex client.");
});
