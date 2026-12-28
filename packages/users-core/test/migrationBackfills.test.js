import assert from "node:assert/strict";
import test from "node:test";
import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import usersUpdatedAt from "../migrations/users_core_profile_updated_at.cjs";
import usersUsername from "../migrations/users_core_profile_username.cjs";

// The two migrations that add a column to a users table already holding rows, on the run's database (MariaDB/MySQL in
// `npm run verify`, SQLite in `npm run test:sqlite`): each backfills the rows it finds, which a users table made by
// users_core_generic_initial (already holding both columns) never shows.
async function usersTableBeforeUsernameAndUpdatedAt(knex) {
  await knex.schema.createTable("users", (table) => {
    table.bigIncrements("id").primary();
    table.string("auth_provider", 64).notNullable();
    table.string("auth_provider_user_sid", 191).notNullable();
    table.string("email", 255).notNullable();
    table.string("display_name", 160).notNullable();
    table.timestamp("created_at", { useTz: false }).notNullable().defaultTo(knex.fn.now());
  });
}

const ROWS = [
  ["Ann.Lee@one.test", "2024-01-02 03:04:05"],
  ["ann.lee@two.test", "2024-02-03 04:05:06"],
  ["ANN LEE@three.test", "2024-03-04 05:06:07"],
  ["+++@four.test", "2024-04-05 06:07:08"],
  ["no-at-sign", "2024-05-06 07:08:09"]
];

test("adding username and updated_at to rows already there gives each a unique username and its created_at", async (t) => {
  const knex = await createPackageTestKnex(t, { environment: process.env });
  await usersTableBeforeUsernameAndUpdatedAt(knex);
  for (const [index, [email, createdAt]] of ROWS.entries()) {
    await knex("users").insert({
      auth_provider: "local",
      auth_provider_user_sid: `sid-${index}`,
      email,
      display_name: `Person ${index}`,
      created_at: createdAt
    });
  }

  // Knex's order: updated_at, then username.
  await usersUpdatedAt.up(knex);
  await usersUsername.up(knex);

  const rows = await knex("users").select(["email", "username", "created_at", "updated_at"]).orderBy("id", "asc");
  // Colliding email local parts take -2 and -3 in id order; a local part with no letters or digits becomes "user".
  assert.deepEqual(rows.map((row) => [row.email, row.username]), [
    ["Ann.Lee@one.test", "ann-lee"],
    ["ann.lee@two.test", "ann-lee-2"],
    ["ANN LEE@three.test", "ann-lee-3"],
    ["+++@four.test", "user"],
    ["no-at-sign", "no-at-sign"]
  ]);
  // updated_at starts as the row's created_at.
  for (const row of rows) assert.deepEqual(row.updated_at, row.created_at, `${row.email}'s updated_at`);

  // username ends NOT NULL and unique.
  await assert.rejects(knex("users").insert({
    auth_provider: "local",
    auth_provider_user_sid: "sid-duplicate",
    email: "other@five.test",
    display_name: "Other",
    username: "ann-lee"
  }));
  await assert.rejects(knex("users").insert({
    auth_provider: "local",
    auth_provider_user_sid: "sid-no-username",
    email: "nousername@six.test",
    display_name: "No username",
    username: null
  }));
});
