import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const patternUrl = new URL("../patterns/postgres-application/", import.meta.url);

test("PostgreSQL application pattern is driver-fixed and questionnaire-free", async () => {
  const [document, manifestSource, packageSource, knexfile] = await Promise.all([
    readFile(new URL("PATTERN.md", patternUrl), "utf8"),
    readFile(new URL("example/package.json", patternUrl), "utf8"),
    readFile(new URL("../package.json", import.meta.url), "utf8"),
    readFile(new URL("example/knexfile.js", patternUrl), "utf8")
  ]);
  const manifest = JSON.parse(manifestSource);
  const packageManifest = JSON.parse(packageSource);

  assert.equal(
    manifest.dependencies["@jskit-ai/database-runtime-postgres"],
    packageManifest.version
  );
  assert.match(knexfile, /client: "pg"/u);
  assert.doesNotMatch(`${document}\n${knexfile}`, /promptLabel|promptHint|\$\{option:/u);
});

test("PostgreSQL application pattern's .env.example names the test database names its scripts need", async () => {
  const environmentExample = await readFile(new URL("example/.env.example", patternUrl), "utf8");
  const names = environmentExample
    .split("\n")
    .map((line) => line.split("=")[0].trim())
    .filter(Boolean);

  assert.ok(names.includes("TEST_DB_NAME"), "example/.env.example must name TEST_DB_NAME for `jskit test --databases`");
  assert.ok(
    names.includes("BROWSER_TEST_DB_NAME"),
    "example/.env.example must name BROWSER_TEST_DB_NAME for tests/e2e/databases.js"
  );
});
