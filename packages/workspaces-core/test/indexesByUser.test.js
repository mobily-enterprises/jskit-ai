import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WORKSPACES_TEST_MIGRATIONS } from "./support/workspacesMigrations.js";
import { indexesByUserCases, invitesByEmailCases, migrationOrderCases, openSqlite } from "./support/indexesByUserCases.js";

// workspaces_core_indexes_by_user, workspaces_core_person_indexes and workspaces_core_invites_by_email on SQLite.
indexesByUserCases(openSqlite, { dialect: "sqlite", database: false });
migrationOrderCases(openSqlite, { dialect: "sqlite", database: false });
invitesByEmailCases(openSqlite, { dialect: "sqlite", database: false });

const require = createRequire(import.meta.url);
// The migrations the fixture leaves to the tests that need them: the collation and index ones.
const LEFT_OUT = /-collation\.cjs$|_indexes_by_user\.cjs$|_person_indexes\.cjs$|_invites_by_email\.cjs$/u;

test("the tests' migrations run in the order an application's db:migrate runs them", () => {
  const inKnexOrder = ["../../users-core/migrations/", "../migrations/"].flatMap((directory) => {
    const path = fileURLToPath(new URL(directory, import.meta.url));
    return readdirSync(path).filter((file) => file.endsWith(".cjs") && !LEFT_OUT.test(file)).sort().map((file) => `${path}${file}`);
  });

  assert.deepEqual(WORKSPACES_TEST_MIGRATIONS, inKnexOrder.map((file) => require(file)));
});
