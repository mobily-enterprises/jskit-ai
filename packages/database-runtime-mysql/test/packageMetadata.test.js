import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import packageJson from "../package.json" with { type: "json" };

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("database-runtime-mysql owns its driver while CI remains app-owned source", async () => {
  const workflow = await readFile(
    path.join(PACKAGE_ROOT, "patterns/mysql-application/example/.github/workflows/verify.yml"),
    "utf8"
  );

  assert.equal(packageJson.dependencies.mysql2, "^3.27.0");
  assert.equal(Object.hasOwn(packageJson.jskit, "options"), false);
  assert.equal(Object.hasOwn(packageJson.jskit, "mutations"), false);
  assert.equal(Object.hasOwn(packageJson.jskit, "ci"), false);
  assert.match(workflow, /image: mariadb:11\.4/u);
  assert.match(workflow, /npm run db:migrate/u);
  assert.match(workflow, /npm run verify/u);
});

test("MySQL application pattern's CI workflow gives `jskit test --databases` its test database and copies", async () => {
  const workflow = await readFile(
    path.join(PACKAGE_ROOT, "patterns/mysql-application/example/.github/workflows/verify.yml"),
    "utf8"
  );
  const testDatabase = workflow.match(/^\s+TEST_DB_NAME: (\S+)$/mu)?.[1];
  const applicationDatabase = workflow.match(/^\s+DB_NAME: (\S+)$/mu)?.[1];

  assert.ok(testDatabase, "the workflow's env must name TEST_DB_NAME, or every data test fails");
  assert.notEqual(testDatabase, applicationDatabase, "TEST_DB_NAME must differ from DB_NAME");
  assert.match(
    workflow,
    /GRANT ALL PRIVILEGES ON `app\\_test\\_%`\.\* TO 'app_test'@'%'/u,
    "the workflow must grant the application account TEST_DB_NAME's copies"
  );
  assert.ok(testDatabase.startsWith("app_test_"), "the grant must cover TEST_DB_NAME");
});
