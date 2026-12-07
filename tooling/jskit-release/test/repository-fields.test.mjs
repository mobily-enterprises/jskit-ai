import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discoverReleasePackages } from "../src/release.mjs";

const JSKIT_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

// npm trusted publishing (provenance) refuses a package whose `repository` does not name the repository publishing it:
// every package this repository releases names it, and the folder it lives in.
test("every package JSKIT releases names this repository and its own folder", async () => {
  const records = await discoverReleasePackages(JSKIT_ROOT);
  assert.ok(records.length > 40, `found ${records.length} packages`);
  const wrong = records.filter((record) => {
    const repository = record.packageJson?.repository;
    const directory = path.relative(JSKIT_ROOT, path.dirname(record.packageJsonPath));
    return repository?.url !== "git+https://github.com/mobily-enterprises/jskit-ai.git" || repository?.directory !== directory;
  }).map((record) => record.name);
  assert.deepEqual(wrong, []);
});
