import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import knexFactory from "knex";
import {
  createKnexMigrationConfig,
  createKnexMigrationConfigFromApp,
  discoverPackageMigrationDirectories
} from "../src/server/knexMigrationConfig.js";

const connectionEnvironment = Object.freeze({
  DB_HOST: "127.0.0.1",
  DB_NAME: "catalogue",
  DB_USER: "catalogue_user",
  DB_PASSWORD: "secret"
});

test("createKnexMigrationConfig fixes MySQL without requiring DB_CLIENT", (context) => {
  const appRoot = mkdtempSync(path.join(os.tmpdir(), "jskit-app-mysql-"));
  context.after(() => rmSync(appRoot, { recursive: true, force: true }));
  mkdirSync(path.join(appRoot, "migrations"));
  const config = createKnexMigrationConfig({
    client: "mysql2",
    environment: connectionEnvironment,
    appRoot
  });

  assert.equal(config.client, "mysql2");
  assert.equal(config.connection.port, 3306);
  assert.deepEqual(config.pool, { min: 2, max: 10 }, "the pool size of DB_POOL_MIN and DB_POOL_MAX, here their defaults");
  assert.deepEqual(config.migrations.directory, [path.join(appRoot, "migrations")]);
});

test("an application without migrations/constraints/ migrates, and its constraints run once the directory exists", async (context) => {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-app-constraints-"));
  context.after(() => rm(appRoot, { recursive: true, force: true }));
  await mkdir(path.join(appRoot, "migrations"), { recursive: true });
  await writeFile(path.join(appRoot, "package.json"), JSON.stringify({ dependencies: {} }));
  await writeFile(path.join(appRoot, "migrations", "20260101000000_books.cjs"),
    "exports.up = (knex) => knex.schema.createTable(\"books\", (table) => table.increments(\"id\"));\nexports.down = () => {};\n");

  const migrate = async () => {
    const { migrations } = await createKnexMigrationConfigFromApp({ client: "pg", environment: connectionEnvironment, appRoot });
    const knex = knexFactory({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true, migrations });
    try {
      await knex.migrate.latest();
      return { directories: migrations.directory, ran: await knex("knex_migrations").orderBy("id").pluck("name") };
    } finally {
      await knex.destroy();
    }
  };

  assert.deepEqual(await migrate(), {
    directories: [path.join(appRoot, "migrations")],
    ran: ["20260101000000_books.cjs"]
  });

  await mkdir(path.join(appRoot, "migrations", "constraints"));
  await writeFile(path.join(appRoot, "migrations", "constraints", "20260101000001_books_index.cjs"),
    "exports.up = (knex) => knex.schema.alterTable(\"books\", (table) => table.index([\"id\"]));\nexports.down = () => {};\n");
  assert.deepEqual(await migrate(), {
    directories: [path.join(appRoot, "migrations"), path.join(appRoot, "migrations", "constraints")],
    ran: ["20260101000000_books.cjs", "20260101000001_books_index.cjs"]
  });
});

test("an application without migrations/ migrates the tables its packages hold", async (context) => {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-app-no-migrations-"));
  context.after(() => rm(appRoot, { recursive: true, force: true }));
  const packageRoot = path.join(appRoot, "node_modules", "@example", "ledger-core");
  await mkdir(path.join(packageRoot, "migrations"), { recursive: true });
  await writeFile(path.join(appRoot, "package.json"), JSON.stringify({ dependencies: { "@example/ledger-core": "1.0.0" } }));
  await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({
    name: "@example/ledger-core",
    version: "1.0.0",
    jskit: { kind: "runtime", migrations: { directories: ["migrations"] } }
  }));
  await writeFile(path.join(packageRoot, "migrations", "20260101000000_entries.cjs"),
    "exports.up = (knex) => knex.schema.createTable(\"entries\", (table) => table.increments(\"id\"));\nexports.down = () => {};\n");

  const { migrations } = await createKnexMigrationConfigFromApp({ client: "pg", environment: connectionEnvironment, appRoot });
  assert.deepEqual(migrations.directory, [path.join(packageRoot, "migrations")]);
  const knex = knexFactory({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true, migrations });
  try {
    await knex.migrate.latest();
    assert.deepEqual(await knex("knex_migrations").orderBy("id").pluck("name"), ["20260101000000_entries.cjs"]);
  } finally {
    await knex.destroy();
  }
});

test("createKnexMigrationConfig fixes PostgreSQL without requiring DB_CLIENT", () => {
  const config = createKnexMigrationConfig({
    client: "pg",
    environment: connectionEnvironment,
    appRoot: "/srv/catalogue"
  });

  assert.equal(config.client, "pg");
  assert.equal(config.connection.port, 5432);
  // Migrations write in a UTC session too.
  assert.equal(typeof config.pool.afterCreate, "function");
});

test("createKnexMigrationConfig requires the application's environment instead of reading DB_* from nothing", () => {
  assert.throws(
    () => createKnexMigrationConfig({ client: "mysql2", appRoot: "/srv/catalogue" }),
    /requires the application's environment/u
  );
});

test("installed package migrations run from their owning packages without copied projections", async (context) => {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-package-migrations-"));
  context.after(async () => {
    await import("node:fs/promises").then(({ rm }) => rm(appRoot, { recursive: true, force: true }));
  });

  const packageRoot = path.join(appRoot, "node_modules", "@example", "accounts-core");
  await mkdir(path.join(appRoot, "migrations"), { recursive: true });
  await mkdir(path.join(packageRoot, "migrations", "constraints"), { recursive: true });
  await writeFile(path.join(appRoot, "package.json"), JSON.stringify({
    dependencies: { "@example/accounts-core": "1.0.0" }
  }));
  await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({
    name: "@example/accounts-core",
    version: "1.0.0",
    jskit: {
      kind: "runtime",
      runtime: { server: { providers: [] }, client: { providers: [] } },
      migrations: { directories: ["migrations"] }
    }
  }));
  await writeFile(path.join(packageRoot, "migrations", "accounts_initial.cjs"), "exports.up = async () => {};\n");

  const directories = await discoverPackageMigrationDirectories({ appRoot });
  assert.deepEqual(directories, [path.join(packageRoot, "migrations")]);

  const config = await createKnexMigrationConfigFromApp({
    client: "mysql2",
    environment: connectionEnvironment,
    appRoot
  });
  assert.deepEqual(config.migrations.directory, [
    path.join(packageRoot, "migrations"),
    path.join(appRoot, "migrations"),
    path.join(packageRoot, "migrations", "constraints")
  ]);
});

test("a fresh database runs package migrations before the application's, then its constraints", async (context) => {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-migration-order-"));
  const packageRoot = path.join(appRoot, "node_modules", "@example", "accounts-core");
  await mkdir(path.join(packageRoot, "migrations"), { recursive: true });
  await mkdir(path.join(appRoot, "migrations", "constraints"), { recursive: true });
  await writeFile(path.join(appRoot, "package.json"), JSON.stringify({
    dependencies: { "@example/accounts-core": "1.0.0" }
  }));
  await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({
    name: "@example/accounts-core",
    version: "1.0.0",
    jskit: { kind: "runtime", migrations: { directories: ["migrations"] } }
  }));
  await writeFile(path.join(packageRoot, "migrations", "accounts_initial.cjs"),
    "exports.up = (knex) => knex.schema.createTable(\"users\", (table) => table.increments(\"id\"));\nexports.down = () => {};\n");
  await writeFile(path.join(appRoot, "migrations", "20260101000000_books.cjs"), [
    "exports.up = async (knex) => {",
    "  await knex(\"users\").insert({ id: 1 });",
    "  await knex.schema.createTable(\"books\", (table) => table.integer(\"user_id\").references(\"id\").inTable(\"users\"));",
    "};",
    "exports.down = () => {};",
    ""
  ].join("\n"));
  await writeFile(path.join(appRoot, "migrations", "constraints", "20200101000000_books_index.cjs"),
    "exports.up = (knex) => knex.schema.alterTable(\"books\", (table) => table.index([\"user_id\"]));\nexports.down = () => {};\n");

  const { migrations } = await createKnexMigrationConfigFromApp({
    client: "pg",
    environment: connectionEnvironment,
    appRoot
  });
  const knex = knexFactory({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true, migrations });
  context.after(async () => {
    await knex.destroy();
    await rm(appRoot, { recursive: true, force: true });
  });

  await knex.migrate.latest();
  assert.deepEqual(await knex("knex_migrations").orderBy("id").pluck("name"), [
    "accounts_initial.cjs",
    "20260101000000_books.cjs",
    "20200101000000_books_index.cjs"
  ]);
});

test("a package constraints migration references the application's users table on a fresh database", async (context) => {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-package-constraints-"));
  const packageRoot = path.join(appRoot, "node_modules", "@example", "notes-core");
  await mkdir(path.join(packageRoot, "migrations", "constraints"), { recursive: true });
  await mkdir(path.join(appRoot, "migrations", "constraints"), { recursive: true });
  await writeFile(path.join(appRoot, "package.json"), JSON.stringify({
    dependencies: { "@example/notes-core": "1.0.0" }
  }));
  await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({
    name: "@example/notes-core",
    version: "1.0.0",
    jskit: { kind: "runtime", migrations: { directories: ["migrations"] } }
  }));
  await writeFile(path.join(packageRoot, "migrations", "notes_initial.cjs"), [
    "exports.up = (knex) => knex.schema.createTable(\"notes\", (table) => {",
    "  table.increments(\"id\");",
    "  table.integer(\"user_id\").notNullable();",
    "});",
    "exports.down = () => {};",
    ""
  ].join("\n"));
  await writeFile(path.join(appRoot, "migrations", "20260101000000_users.cjs"), [
    "exports.up = async (knex) => {",
    "  await knex.schema.createTable(\"users\", (table) => table.increments(\"id\"));",
    "  await knex(\"users\").insert({ id: 1 });",
    "};",
    "exports.down = () => {};",
    ""
  ].join("\n"));
  await writeFile(path.join(packageRoot, "migrations", "constraints", "notes_users_foreign_key.cjs"), [
    "exports.up = async (knex) => {",
    "  await knex.schema.alterTable(\"notes\", (table) => table.foreign(\"user_id\").references(\"id\").inTable(\"users\"));",
    "  await knex(\"notes\").insert({ user_id: (await knex(\"users\").first(\"id\")).id });",
    "};",
    "exports.down = () => {};",
    ""
  ].join("\n"));
  await writeFile(path.join(appRoot, "migrations", "constraints", "20200101000000_notes_index.cjs"),
    "exports.up = (knex) => knex.schema.alterTable(\"notes\", (table) => table.index([\"user_id\"]));\nexports.down = () => {};\n");

  const { migrations } = await createKnexMigrationConfigFromApp({
    client: "pg",
    environment: connectionEnvironment,
    appRoot
  });
  const knex = knexFactory({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true, migrations });
  context.after(async () => {
    await knex.destroy();
    await rm(appRoot, { recursive: true, force: true });
  });

  await knex.migrate.latest();
  assert.deepEqual(await knex("knex_migrations").orderBy("id").pluck("name"), [
    "notes_initial.cjs",
    "20260101000000_users.cjs",
    "notes_users_foreign_key.cjs",
    "20200101000000_notes_index.cjs"
  ]);
  const foreignKeys = await knex.raw("PRAGMA foreign_key_list(notes)");
  assert.deepEqual(foreignKeys.map(({ table, from, to }) => ({ table, from, to })), [
    { table: "users", from: "user_id", to: "id" }
  ]);
});

// An app whose node_modules hold the given JSKIT packages, each with its migration directories; `app` is the app's
// own package.json `jskit` field, and `appFiles` the files of its own.
async function createAppWithPackages(context, packages, { app, appFiles = {} } = {}) {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-migrations-after-"));
  context.after(() => rm(appRoot, { recursive: true, force: true }));
  await writeFile(path.join(appRoot, "package.json"), JSON.stringify({
    dependencies: Object.fromEntries(packages.map(({ name }) => [name, "1.0.0"])),
    ...(app ? { jskit: app } : {})
  }));
  for (const [file, source] of Object.entries(appFiles)) {
    await mkdir(path.dirname(path.join(appRoot, file)), { recursive: true });
    await writeFile(path.join(appRoot, file), source);
  }
  const directoryOf = {};
  for (const { name, migrations, files = {} } of packages) {
    const packageRoot = path.join(appRoot, "node_modules", ...name.split("/"));
    await mkdir(packageRoot, { recursive: true });
    await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({
      name,
      version: "1.0.0",
      jskit: { kind: "runtime", ...(migrations ? { migrations } : {}) }
    }));
    for (const directory of migrations?.directories || []) {
      await mkdir(path.join(packageRoot, directory), { recursive: true });
      directoryOf[`${name}:${directory}`] = path.join(packageRoot, directory);
    }
    for (const [file, source] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(packageRoot, file)), { recursive: true });
      await writeFile(path.join(packageRoot, file), source);
    }
  }
  return { appRoot, directoryOf };
}

test("without jskit.migrations.after, package migration directories keep their path order", async (context) => {
  const { appRoot, directoryOf } = await createAppWithPackages(context, [
    { name: "@example/units-core", migrations: { directories: ["migrations"] } },
    { name: "@example/assets-core", migrations: { directories: ["migrations", "reference"] } },
    { name: "@example/plain-core" }
  ]);
  assert.deepEqual(await discoverPackageMigrationDirectories({ appRoot }), [
    directoryOf["@example/assets-core:migrations"],
    directoryOf["@example/assets-core:reference"],
    directoryOf["@example/units-core:migrations"]
  ]);
});

test("a package's migrations and constraints run after those of the packages its jskit.migrations.after names", async (context) => {
  const { appRoot, directoryOf } = await createAppWithPackages(context, [
    {
      name: "@example/assets-core",
      migrations: { directories: ["migrations", "reference"], after: ["@example/units-core", "@example/plain-core"] },
      files: { "migrations/constraints/assets_units.cjs": "exports.up = async () => {};\n" }
    },
    { name: "@example/notes-core", migrations: { directories: ["migrations"] } },
    {
      name: "@example/units-core",
      migrations: { directories: ["migrations"] },
      files: { "migrations/constraints/units_users.cjs": "exports.up = async () => {};\n" }
    },
    { name: "@example/plain-core" }
  ]);
  const packageDirectories = [
    directoryOf["@example/units-core:migrations"],
    directoryOf["@example/assets-core:migrations"],
    directoryOf["@example/assets-core:reference"],
    directoryOf["@example/notes-core:migrations"]
  ];
  assert.deepEqual(await discoverPackageMigrationDirectories({ appRoot }), packageDirectories);
  // The application's own migrations run after every package's and before any constraints.
  await mkdir(path.join(appRoot, "migrations"));
  const { migrations } = await createKnexMigrationConfigFromApp({ client: "mysql2", environment: connectionEnvironment, appRoot });
  assert.deepEqual(migrations.directory, [
    ...packageDirectories,
    path.join(appRoot, "migrations"),
    path.join(directoryOf["@example/units-core:migrations"], "constraints"),
    path.join(directoryOf["@example/assets-core:migrations"], "constraints")
  ]);
});

test("after is followed depth first, each prerequisite in the order it is listed", async (context) => {
  const { appRoot, directoryOf } = await createAppWithPackages(context, [
    { name: "@example/a-core", migrations: { directories: ["migrations"], after: ["@example/d-core", "@example/c-core"] } },
    { name: "@example/b-core", migrations: { directories: ["migrations"] } },
    { name: "@example/c-core", migrations: { directories: ["migrations"], after: ["@example/e-core"] } },
    { name: "@example/d-core", migrations: { directories: ["migrations"] } },
    { name: "@example/e-core", migrations: { directories: ["migrations"] } }
  ]);
  assert.deepEqual(await discoverPackageMigrationDirectories({ appRoot }), [
    "@example/d-core", "@example/e-core", "@example/c-core", "@example/a-core", "@example/b-core"
  ].map((name) => directoryOf[`${name}:migrations`]));
});

test("a fresh database runs a package's migrations after the package whose table they use", async (context) => {
  const { appRoot } = await createAppWithPackages(context, [
    {
      name: "@example/assets-core",
      migrations: { directories: ["migrations"], after: ["@example/units-core"] },
      files: {
        "migrations/assets_initial.cjs": [
          "exports.up = async (knex) => {",
          "  await knex.schema.createTable(\"assets\", (table) => table.integer(\"unit_id\").references(\"id\").inTable(\"units\"));",
          "  await knex(\"assets\").insert({ unit_id: (await knex(\"units\").first(\"id\")).id });",
          "};",
          "exports.down = () => {};",
          ""
        ].join("\n")
      }
    },
    {
      name: "@example/units-core",
      migrations: { directories: ["migrations"] },
      files: {
        "migrations/units_initial.cjs": [
          "exports.up = async (knex) => {",
          "  await knex.schema.createTable(\"units\", (table) => table.increments(\"id\"));",
          "  await knex(\"units\").insert({ id: 1 });",
          "};",
          "exports.down = () => {};",
          ""
        ].join("\n")
      }
    }
  ]);
  await mkdir(path.join(appRoot, "migrations", "constraints"), { recursive: true });
  const { migrations } = await createKnexMigrationConfigFromApp({ client: "pg", environment: connectionEnvironment, appRoot });
  const knex = knexFactory({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true, migrations });
  context.after(() => knex.destroy());

  await knex.migrate.latest();
  assert.deepEqual(await knex("knex_migrations").orderBy("id").pluck("name"), ["units_initial.cjs", "assets_initial.cjs"]);
  assert.deepEqual(await knex("assets").pluck("unit_id"), [1]);
});

test("packages whose migrations each name the other in after are rejected with the cycle", async (context) => {
  const { appRoot } = await createAppWithPackages(context, [
    { name: "@example/a-core", migrations: { directories: ["migrations"], after: ["@example/b-core"] } },
    { name: "@example/b-core", migrations: { directories: ["migrations"], after: ["@example/a-core"] } }
  ]);
  await assert.rejects(
    () => discoverPackageMigrationDirectories({ appRoot }),
    /Package migrations cannot each run after the other: @example\/a-core -> @example\/b-core -> @example\/a-core\./
  );
});

test("jskit.migrations.after names other installed JSKIT packages, beside the package's directories", async (context) => {
  const cases = [
    [{ directories: ["migrations"], after: ["@example/missing-core"] }, /names @example\/missing-core, which is not an installed JSKIT package/],
    [{ directories: ["migrations"], after: ["@example/a-core"] }, /after names the package itself/],
    [{ directories: ["migrations"], after: "@example/b-core" }, /after must be an array of package names/],
    [{ directories: ["migrations"], after: [" "] }, /after must be an array of package names/],
    [{ after: ["@example/b-core"] }, /after needs jskit\.migrations\.directories/]
  ];
  for (const [migrations, message] of cases) {
    const { appRoot } = await createAppWithPackages(context, [
      { name: "@example/a-core", migrations },
      { name: "@example/b-core", migrations: { directories: ["migrations"] } }
    ]);
    await assert.rejects(() => discoverPackageMigrationDirectories({ appRoot }), message);
  }
});

test("jskit.migrations.directories names a non-empty list of folders that exist inside the package", async (context) => {
  const { appRoot } = await createAppWithPackages(context, [{ name: "@example/a-core", migrations: { directories: ["migrations"] } }]);
  const packageJsonFile = path.join(appRoot, "node_modules", "@example", "a-core", "package.json");
  const cases = [
    [[], "@example/a-core package.json#jskit.migrations.directories must be a non-empty array."],
    ["migrations", "@example/a-core package.json#jskit.migrations.directories must be a non-empty array."],
    [[" "], "@example/a-core declares an invalid package migration directory: <empty>."],
    [[null], "@example/a-core declares an invalid package migration directory: <empty>."],
    [[path.join(appRoot, "migrations")], `@example/a-core declares an invalid package migration directory: ${path.join(appRoot, "migrations")}.`],
    [[".."], "@example/a-core declares an invalid package migration directory: ..."],
    [[`..${path.sep}b-core`], `@example/a-core declares an invalid package migration directory: ..${path.sep}b-core.`],
    [[`migrations${path.sep}..${path.sep}..${path.sep}b-core`],
      `@example/a-core package migration directory escapes its package root: migrations${path.sep}..${path.sep}..${path.sep}b-core.`],
    [["migrations", "nowhere"], "@example/a-core declares a missing package migration directory: nowhere."]
  ];
  for (const [directories, message] of cases) {
    await writeFile(packageJsonFile, JSON.stringify({ name: "@example/a-core", version: "1.0.0", jskit: { kind: "runtime", migrations: { directories } } }));
    await assert.rejects(() => discoverPackageMigrationDirectories({ appRoot }), { message }, JSON.stringify(directories));
  }
});

// An app that had its own push_devices before it installed a package that owns one: its old migration, unchanged, moves
// to a folder `jskit.migrations.before` runs just before that package's migrations, beside a migration that renames its
// table aside, so the package creates its own table, and a migration of the app's own then carries its rows across.
const migration = (...lines) => ["exports.up = async (knex) => {", ...lines.map((line) => `  ${line}`), "};", "exports.down = () => {};", ""].join("\n");
const TAKEOVER_PACKAGES = Object.freeze([
  {
    name: "@example/users-core",
    migrations: { directories: ["migrations"] },
    files: { "migrations/users_initial.cjs": migration("await knex.schema.createTable(\"users\", (table) => table.increments(\"id\"));", "await knex(\"users\").insert({ id: 1 });") }
  },
  {
    name: "@example/push-core",
    migrations: { directories: ["migrations"], after: ["@example/users-core"] },
    files: {
      "migrations/push_devices_initial.cjs": migration(
        "if (await knex.schema.hasTable(\"push_devices\")) return;",
        "await knex.schema.createTable(\"push_devices\", (table) => { table.increments(\"id\"); table.integer(\"user_id\").references(\"id\").inTable(\"users\"); table.text(\"token\"); });"
      )
    }
  }
]);
const TAKEOVER_APP = Object.freeze({ migrations: { before: { "@example/push-core": ["migrations/before-push-core"] } } });
const TAKEOVER_FILES = Object.freeze({
  "migrations/before-push-core/20240101_app_push_devices.cjs": migration(
    "await knex.schema.createTable(\"push_devices\", (table) => { table.integer(\"owner\").references(\"id\").inTable(\"users\"); table.string(\"endpoint\"); });",
    "await knex(\"push_devices\").insert({ owner: 1, endpoint: \"https://push.example/1\" });"
  ),
  "migrations/before-push-core/20261204_app_push_devices_aside.cjs": migration("await knex.schema.renameTable(\"push_devices\", \"app_push_devices_before_core\");"),
  "migrations/20261204_app_push_devices_carry.cjs": migration(
    "const rows = await knex(\"app_push_devices_before_core\").select(\"owner\", \"endpoint\");",
    "if (rows.length) await knex(\"push_devices\").insert(rows.map((row) => ({ user_id: row.owner, token: row.endpoint })));",
    "await knex.schema.dropTable(\"app_push_devices_before_core\");"
  )
});

test("an app's jskit.migrations.before folder runs just before the named package's migrations, so the package can take over a table the app had", async (context) => {
  const { appRoot, directoryOf } = await createAppWithPackages(context, TAKEOVER_PACKAGES, { app: TAKEOVER_APP, appFiles: TAKEOVER_FILES });
  const { migrations } = await createKnexMigrationConfigFromApp({ client: "pg", environment: connectionEnvironment, appRoot });
  assert.deepEqual(migrations.directory, [
    directoryOf["@example/users-core:migrations"],
    path.join(appRoot, "migrations/before-push-core"),
    directoryOf["@example/push-core:migrations"],
    path.join(appRoot, "migrations")
  ]);

  const knex = knexFactory({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true, migrations });
  context.after(() => knex.destroy());
  await knex.migrate.latest();
  assert.deepEqual(await knex("knex_migrations").orderBy("id").pluck("name"), [
    "users_initial.cjs",
    "20240101_app_push_devices.cjs",
    "20261204_app_push_devices_aside.cjs",
    "push_devices_initial.cjs",
    "20261204_app_push_devices_carry.cjs"
  ]);
  assert.deepEqual(await knex("push_devices").select("user_id", "token"), [{ user_id: 1, token: "https://push.example/1" }]);
  assert.equal(await knex.schema.hasTable("app_push_devices_before_core"), false);
});

test("jskit.migrations.before names installed packages with migrations, and folders inside the app that exist", async (context) => {
  const refused = async (before, message) => {
    const { appRoot } = await createAppWithPackages(context, TAKEOVER_PACKAGES, { app: { migrations: { before } }, appFiles: TAKEOVER_FILES });
    await assert.rejects(() => createKnexMigrationConfigFromApp({ client: "pg", environment: connectionEnvironment, appRoot }), message);
  };
  await refused({ "@example/missing-core": ["migrations/before-push-core"] }, /names @example\/missing-core, which is not an installed JSKIT package with migrations/u);
  await refused({ "@example/push-core": ["migrations/nowhere"] }, /migrations\/nowhere, which does not exist/u);
  await refused({ "@example/push-core": ["../outside"] }, /\.\.\/outside, which is outside the app/u);
  await refused({ "@example/push-core": "migrations/before-push-core" }, /must map each package name to an array of the app's folders/u);
});

test("a jskit.migrations.before folder with its own after runs after those packages, and the package it names after it", async (context) => {
  const packages = [
    ...TAKEOVER_PACKAGES,
    {
      name: "@example/workspaces-core",
      migrations: { directories: ["migrations"], after: ["@example/users-core"] },
      files: { "migrations/workspaces_initial.cjs": migration("await knex.schema.createTable(\"workspaces\", (table) => table.increments(\"id\"));", "await knex(\"workspaces\").insert({ id: 7 });") }
    }
  ];
  const appFiles = {
    ...TAKEOVER_FILES,
    // The moved migration also keys a table of its own to workspaces, whose package sorts after push-core.
    "migrations/before-push-core/20240101_app_push_queue.cjs": migration(
      "await knex.schema.createTable(\"push_queue\", (table) => table.integer(\"workspace_id\").references(\"id\").inTable(\"workspaces\"));",
      "await knex(\"push_queue\").insert({ workspace_id: (await knex(\"workspaces\").first(\"id\")).id });"
    )
  };
  const app = { migrations: { before: { "@example/push-core": { directories: ["migrations/before-push-core"], after: ["@example/workspaces-core"] } } } };
  const { appRoot, directoryOf } = await createAppWithPackages(context, packages, { app, appFiles });
  const { migrations } = await createKnexMigrationConfigFromApp({ client: "pg", environment: connectionEnvironment, appRoot });
  assert.deepEqual(migrations.directory, [
    directoryOf["@example/users-core:migrations"],
    directoryOf["@example/workspaces-core:migrations"],
    path.join(appRoot, "migrations/before-push-core"),
    directoryOf["@example/push-core:migrations"],
    path.join(appRoot, "migrations")
  ]);
  const knex = knexFactory({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true, migrations });
  context.after(() => knex.destroy());
  await knex.migrate.latest();
  assert.deepEqual(await knex("push_queue").pluck("workspace_id"), [7]);
  assert.deepEqual(await knex("push_devices").select("user_id", "token"), [{ user_id: 1, token: "https://push.example/1" }]);

  const refused = async (before, message) => {
    const other = await createAppWithPackages(context, packages, { app: { migrations: { before } }, appFiles });
    await assert.rejects(() => createKnexMigrationConfigFromApp({ client: "pg", environment: connectionEnvironment, appRoot: other.appRoot }), message);
  };
  await refused({ "@example/push-core": { directories: ["migrations/before-push-core"], after: ["@example/missing-core"] } },
    /after names @example\/missing-core, which is not an installed JSKIT package/u);
  await refused({ "@example/push-core": { directories: ["migrations/before-push-core"], after: ["@example/push-core"] } },
    /after names @example\/push-core, the package it runs before/u);
  await refused({ "@example/push-core": { after: ["@example/workspaces-core"] } }, /must map each package name to an array of the app's folders/u);
});

test("a jskit.migrations.before folder that is already a migration folder, or named twice, is refused, as is an after that leads back", async (context) => {
  const refused = async (before, message, packages = TAKEOVER_PACKAGES) => {
    const { appRoot } = await createAppWithPackages(context, packages, { app: { migrations: { before } }, appFiles: TAKEOVER_FILES });
    await assert.rejects(() => createKnexMigrationConfigFromApp({ client: "pg", environment: connectionEnvironment, appRoot }), message);
  };
  // Knex would list the files of a folder that is two of its directories twice.
  await refused({ "@example/push-core": ["migrations"] }, /names migrations, which is the app's own migrations folder/u);
  await refused({ "@example/push-core": ["migrations/constraints"] }, /names migrations\/constraints, which is the app's own migrations folder/u);
  await refused({ "@example/push-core": ["node_modules/@example/users-core/migrations"] },
    /names node_modules\/@example\/users-core\/migrations, which is a package's migrations folder/u);
  await refused({ "@example/push-core": ["migrations/before-push-core"], "@example/users-core": ["migrations/before-push-core"] },
    /names migrations\/before-push-core twice/u);
  // A package the folder runs after that runs after the package the folder runs before is a cycle.
  await refused({ "@example/push-core": { directories: ["migrations/before-push-core"], after: ["@example/notes-core"] } },
    /Package migrations cannot each run after the other/u,
    [...TAKEOVER_PACKAGES, { name: "@example/notes-core", migrations: { directories: ["migrations"], after: ["@example/push-core"] } }]);
});

// An app whose old push migration also keys a table to one of the app's own: it stays in migrations/, push-core runs
// after the app's migrations (`jskit.migrations.afterApp`), and an `after` folder carries the rows across.
const LATE_PACKAGES = Object.freeze([
  TAKEOVER_PACKAGES[0],
  {
    name: "@example/push-core",
    migrations: { directories: ["migrations"], after: ["@example/users-core"] },
    files: {
      "migrations/push_devices_initial.cjs": migration(
        "await knex.schema.createTable(\"push_devices\", (table) => { table.increments(\"id\"); table.integer(\"user_id\").references(\"id\").inTable(\"users\"); table.text(\"token\"); });"
      )
    }
  },
  {
    name: "@example/notes-core",
    migrations: { directories: ["migrations"], after: ["@example/push-core"] },
    files: { "migrations/notes_initial.cjs": migration("await knex.schema.createTable(\"notes\", (table) => table.integer(\"device_id\").references(\"id\").inTable(\"push_devices\"));") }
  }
]);
const LATE_APP = Object.freeze({
  migrations: { afterApp: ["@example/push-core"], after: { "@example/push-core": ["migrations/after-push-core"] } }
});
const LATE_OLD_FILES = Object.freeze({
  "migrations/20240101_conversations.cjs": migration("await knex.schema.createTable(\"conversations\", (table) => table.increments(\"id\"));", "await knex(\"conversations\").insert({ id: 3 });"),
  "migrations/20240102_app_push.cjs": migration(
    "await knex.schema.createTable(\"push_devices\", (table) => { table.integer(\"owner\").references(\"id\").inTable(\"users\"); table.string(\"endpoint\"); });",
    "await knex.schema.createTable(\"push_queue\", (table) => table.integer(\"conversation_id\").references(\"id\").inTable(\"conversations\"));",
    "await knex(\"push_devices\").insert({ owner: 1, endpoint: \"https://push.example/1\" });"
  )
});
const LATE_NEW_FILES = Object.freeze({
  "migrations/20261204_app_push_devices_aside.cjs": migration("await knex.schema.renameTable(\"push_devices\", \"app_push_devices_before_core\");"),
  "migrations/after-push-core/20261204_app_push_devices_carry.cjs": TAKEOVER_FILES["migrations/20261204_app_push_devices_carry.cjs"]
});

test("jskit.migrations.afterApp runs a package, and what runs after it, after the app's migrations, and an after folder just after that package", async (context) => {
  const { appRoot, directoryOf } = await createAppWithPackages(context, LATE_PACKAGES, { app: LATE_APP, appFiles: { ...LATE_OLD_FILES, ...LATE_NEW_FILES } });
  const { migrations } = await createKnexMigrationConfigFromApp({ client: "pg", environment: connectionEnvironment, appRoot });
  assert.deepEqual(migrations.directory, [
    directoryOf["@example/users-core:migrations"],
    path.join(appRoot, "migrations"),
    directoryOf["@example/push-core:migrations"],
    path.join(appRoot, "migrations/after-push-core"),
    directoryOf["@example/notes-core:migrations"]
  ]);
  const knex = knexFactory({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true, migrations });
  context.after(() => knex.destroy());
  await knex.migrate.latest();
  assert.deepEqual(await knex("knex_migrations").orderBy("id").pluck("name"), [
    "users_initial.cjs",
    "20240101_conversations.cjs",
    "20240102_app_push.cjs",
    "20261204_app_push_devices_aside.cjs",
    "push_devices_initial.cjs",
    "20261204_app_push_devices_carry.cjs",
    "notes_initial.cjs"
  ]);
  assert.deepEqual(await knex("push_devices").select("user_id", "token"), [{ user_id: 1, token: "https://push.example/1" }]);
});

test("a database that ran the app's old push migration before push-core was installed runs the pending ones in the same order", async (context) => {
  const { appRoot, directoryOf } = await createAppWithPackages(context, LATE_PACKAGES, { app: LATE_APP, appFiles: LATE_OLD_FILES });
  await mkdir(path.join(appRoot, "migrations/after-push-core"));
  const knex = knexFactory({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
  context.after(() => knex.destroy());
  // What production ran: users-core's migrations, then the app's.
  await knex.migrate.latest({ directory: [directoryOf["@example/users-core:migrations"], path.join(appRoot, "migrations")], extension: "cjs", sortDirsSeparately: true });
  for (const [file, source] of Object.entries(LATE_NEW_FILES)) await writeFile(path.join(appRoot, file), source);
  const { migrations } = await createKnexMigrationConfigFromApp({ client: "pg", environment: connectionEnvironment, appRoot });
  await knex.migrate.latest(migrations);
  assert.deepEqual((await knex("knex_migrations").orderBy("id").pluck("name")).slice(3), [
    "20261204_app_push_devices_aside.cjs",
    "push_devices_initial.cjs",
    "20261204_app_push_devices_carry.cjs",
    "notes_initial.cjs"
  ]);
  assert.deepEqual(await knex("push_devices").select("user_id", "token"), [{ user_id: 1, token: "https://push.example/1" }]);
  assert.deepEqual(await knex("push_queue").pluck("conversation_id"), []);
});

test("jskit.migrations.afterApp and after name installed packages with migrations, and folders of the app's own", async (context) => {
  const refused = async (migrations, message) => {
    const { appRoot } = await createAppWithPackages(context, LATE_PACKAGES, { app: { migrations }, appFiles: { ...LATE_OLD_FILES, ...LATE_NEW_FILES } });
    await assert.rejects(() => createKnexMigrationConfigFromApp({ client: "pg", environment: connectionEnvironment, appRoot }), message);
  };
  await refused({ afterApp: "@example/push-core" }, /jskit.migrations.afterApp must be an array of package names/u);
  await refused({ afterApp: ["@example/missing-core"] }, /afterApp names @example\/missing-core, which is not an installed JSKIT package with migrations/u);
  await refused({ after: { "@example/missing-core": ["migrations/after-push-core"] } }, /jskit.migrations.after names @example\/missing-core/u);
  await refused({ after: { "@example/push-core": ["migrations"] } }, /names migrations, which is the app's own migrations folder/u);
  await refused({ before: { "@example/push-core": ["migrations/after-push-core"] }, after: { "@example/push-core": ["migrations/after-push-core"] } },
    /names migrations\/after-push-core twice/u);
});
