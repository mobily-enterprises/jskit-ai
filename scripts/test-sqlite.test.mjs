import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { sqliteTestGroup } from "./test-packages.mjs";
import { runKnexTestFiles, testRunEnvironment } from "./test-sqlite.mjs";

test("test:sqlite runs the package test files whose data tests take the run's Knex, and none a dialect of its own runs", () => {
  const files = runKnexTestFiles();
  for (const file of [
    "packages/resource-runtime/test/lockPolicy.test.js",
    "packages/resource-runtime/test/lockWhereOrder.test.js",
    "packages/resource-runtime/test/policyTransaction.test.js",
    // Its call's first argument has parentheses of its own: `{ after: (cleanup) => cleanups.push(cleanup) }`.
    "packages/resource-runtime/test/transactionChecks.test.js",
    "packages/crud-core/test/crudOnHandles.test.js"
  ]) {
    assert.ok(files.includes(file), file);
  }
  assert.deepEqual(files.filter((file) => /\.(?:mysql|postgres|browser)\.test\.js$/u.test(file)), []);
  for (const file of files) assert.match(readFileSync(file, "utf8"), /createPackageTestKnex\(/u, file);
});

test("npm run verify runs the package data tests on SQLite in its pool beside the packages' own tests, which a DB_CLIENT run gives its database", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  assert.match(scripts.verify, /&& npm run test:packages$/u);
  assert.deepEqual(sqliteTestGroup(), { name: "test:sqlite", cwd: path.resolve("."), args: runKnexTestFiles(), env: { DB_CLIENT: "" } });
  assert.equal(scripts["test:sqlite"], "node ./scripts/test-sqlite.mjs");
});

test("a test run gives its files only the test-only part of the environment that started it", () => {
  const shell = {
    PATH: "/usr/bin", HOME: "/home/dev", TMPDIR: "/tmp", NODE_OPTIONS: "--no-warnings", V64_TEST_CONCURRENCY: "2",
    DB_CLIENT: "mysql2", DB_PASSWORD: "test-password", TEST_DB_NAME: "jskit_test",
    OPENAI_API_KEY: "sk-real", STRIPE_SECRET_KEY: "sk_live", GITHUB_TOKEN: "ghp_real", UNSET: undefined
  };
  assert.deepEqual(testRunEnvironment(shell, { DB_CLIENT: "" }), {
    PATH: "/usr/bin", HOME: "/home/dev", TMPDIR: "/tmp", NODE_OPTIONS: "--no-warnings", V64_TEST_CONCURRENCY: "2",
    DB_CLIENT: "", DB_PASSWORD: "test-password", TEST_DB_NAME: "jskit_test"
  });
  // test:sqlite gives its files that environment, with DB_CLIENT unset.
  assert.match(readFileSync("scripts/test-sqlite.mjs", "utf8"), /env: testRunEnvironment\(process\.env, \{ DB_CLIENT: "" \}\)/u);
});
