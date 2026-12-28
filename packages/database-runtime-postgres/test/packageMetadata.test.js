import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import packageJson from "../package.json" with { type: "json" };

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("database-runtime-postgres owns its driver while CI remains app-owned source", async () => {
  const workflow = await readFile(
    path.join(PACKAGE_ROOT, "patterns/postgres-application/example/.github/workflows/verify.yml"),
    "utf8"
  );

  assert.equal(packageJson.dependencies.pg, "^8.13.1");
  assert.equal(Object.hasOwn(packageJson.jskit, "options"), false);
  assert.equal(Object.hasOwn(packageJson.jskit, "mutations"), false);
  assert.equal(Object.hasOwn(packageJson.jskit, "ci"), false);
  assert.match(workflow, /image: postgres:17/u);
  assert.match(workflow, /npm run db:migrate/u);
  assert.match(workflow, /npm run verify/u);
});

test("PostgreSQL application pattern's CI workflow gives `jskit test --databases` its test database", async () => {
  const workflow = await readFile(
    path.join(PACKAGE_ROOT, "patterns/postgres-application/example/.github/workflows/verify.yml"),
    "utf8"
  );
  const testDatabase = workflow.match(/^\s+TEST_DB_NAME: (\S+)$/mu)?.[1];
  const applicationDatabase = workflow.match(/^\s+DB_NAME: (\S+)$/mu)?.[1];

  assert.ok(testDatabase, "the workflow's env must name TEST_DB_NAME, or every data test fails");
  assert.notEqual(testDatabase, applicationDatabase, "TEST_DB_NAME must differ from DB_NAME");
  // The service's POSTGRES_USER is the image's superuser, so the job's account may create TEST_DB_NAME and its copies.
  assert.match(workflow, /^\s+POSTGRES_USER: app_test$/mu);
  assert.match(workflow, /^\s+DB_USER: app_test$/mu);
});
