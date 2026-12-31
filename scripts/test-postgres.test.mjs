import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as testPostgres from "./test-postgres.mjs";
import { runKnexTestFiles } from "./test-sqlite.mjs";

test("test:postgres runs every PostgreSQL test file and every package test file whose data tests take the run's Knex, and no MariaDB or browser one", () => {
  const files = testPostgres.postgresTestFiles();
  for (const file of [
    "packages/resource-runtime/test/locks.postgres.test.js",
    "packages/auth-provider-local-db-core/test/secondFactor.postgres.test.js",
    "packages/workspaces-core/test/transferOwnership.postgres.test.js",
    // Data tests on the run's Knex that CI's PostgreSQL job, when it named its files by hand, left out.
    "packages/crud-core/test/listFilterRoutes.test.js",
    "packages/crud-core/test/nestedIncludeFieldsets.test.js",
    "packages/resource-runtime/test/requestCallOptions.test.js",
    "packages/workspaces-core/test/workspaceMemberListRoutes.test.js",
    "packages/workspaces-core/test/workspaceRequestContextQueries.test.js",
    "packages/workspaces-core/test/workspaceUserCrud.test.js"
  ]) {
    assert.ok(files.includes(file), file);
  }
  for (const file of runKnexTestFiles()) assert.ok(files.includes(file), file);
  assert.deepEqual(files.filter((file) => /\.(?:mysql|browser)\.test\.js$/u.test(file)), []);
});

test("CI's PostgreSQL job runs npm run test:postgres, which npm run verify leaves to it, with a test database and no DB_NAME", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  assert.equal(scripts["test:postgres"], "node ./scripts/test-postgres.mjs");
  assert.doesNotMatch(scripts.verify, /test:postgres/u);
  const workflow = readFileSync(".github/workflows/verify.yml", "utf8");
  const job = workflow.slice(workflow.indexOf("\n  test-databases-postgres:"), workflow.indexOf("\n  deploy-docs:"));
  assert.match(job, /^ +DB_CLIENT: pg$/mu);
  assert.match(job, /^ +run: npm run test:postgres$/mu);
  assert.doesNotMatch(job, /jskit test/u);
  // test:postgres names the test database as its files' DB_NAME itself, so the job's TEST_DB_NAME is no DB_NAME.
  assert.match(job, /^ +TEST_DB_NAME: \w+$/mu);
  assert.doesNotMatch(job, /^ +DB_NAME:/mu);
});

test("test:postgres refuses a run that is not on a PostgreSQL test database, naming what to set", () => {
  const run = (environment) => spawnSync(process.execPath, ["./scripts/test-postgres.mjs"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...environment }
  });
  for (const environment of [
    { DB_CLIENT: "mysql2", DB_NAME: "jskit_test", TEST_DB_NAME: "jskit_test" },
    { DB_CLIENT: "pg", DB_NAME: "jskit_test" },
    { TEST_DB_NAME: "jskit_test" }
  ]) {
    const { status, stderr } = run(environment);
    assert.notEqual(status, 0, JSON.stringify(environment));
    assert.match(stderr, /test:postgres runs on a PostgreSQL test database: set DB_CLIENT=pg and TEST_DB_NAME/u);
    assert.doesNotMatch(stderr, /test:postgres: \d+ package test file/u);
  }
});

test("test:postgres runs its files with TEST_DB_NAME as their DB_NAME, whatever DB_NAME the environment names", () => {
  assert.equal(typeof testPostgres.postgresRunEnvironment, "function");
  for (const environment of [
    { DB_CLIENT: "pg", TEST_DB_NAME: "jskit_test" },
    { DB_CLIENT: "pg", DB_NAME: "jskit_application", TEST_DB_NAME: "jskit_test" }
  ]) {
    const given = testPostgres.postgresRunEnvironment(environment);
    assert.equal(given.DB_NAME, "jskit_test", JSON.stringify(environment));
    assert.equal(given.TEST_DB_NAME, "jskit_test");
    assert.equal(given.DB_CLIENT, "pg");
  }
  // Only the test-only part of the caller's environment: a key in the shell that started the run never reaches a file.
  assert.deepEqual(testPostgres.postgresRunEnvironment({
    DB_CLIENT: "pg", DB_HOST: "127.0.0.1", TEST_DB_NAME: "jskit_test", PATH: "/usr/bin", NODE_OPTIONS: "--no-warnings",
    V64_TEST_CONCURRENCY: "2", OPENAI_API_KEY: "sk-real", AWS_SECRET_ACCESS_KEY: "real", NPM_TOKEN: "real"
  }), {
    DB_CLIENT: "pg", DB_HOST: "127.0.0.1", TEST_DB_NAME: "jskit_test", PATH: "/usr/bin", NODE_OPTIONS: "--no-warnings",
    V64_TEST_CONCURRENCY: "2", DB_NAME: "jskit_test"
  });
  assert.throws(() => testPostgres.postgresRunEnvironment({ DB_CLIENT: "pg", DB_NAME: "jskit_test" }),
    /set DB_CLIENT=pg and TEST_DB_NAME/u);
});

test("test:postgres runs only the files it is named, as paths from the repository, and every one when named none", () => {
  assert.equal(typeof testPostgres.namedPostgresTestFiles, "function");
  const file = "packages/database-runtime/test/testDatabaseCopy.postgres.test.js";
  assert.deepEqual(testPostgres.namedPostgresTestFiles([`./${file}`, file, "README.md"]), { files: [file], untaken: ["README.md"] });
  assert.deepEqual(testPostgres.namedPostgresTestFiles([]), { files: testPostgres.postgresTestFiles(), untaken: [] });
  // A named file the run does not take is refused before any file runs, so a run of it never passes having run none.
  const refused = spawnSync(process.execPath, ["./scripts/test-postgres.mjs", file, "README.md"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, DB_CLIENT: "pg", TEST_DB_NAME: "jskit_test" },
    timeout: 10_000
  });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /test:postgres: its files do not include README\.md/u);
  assert.doesNotMatch(refused.stderr, /test:postgres: \d+ package test file/u);
});
