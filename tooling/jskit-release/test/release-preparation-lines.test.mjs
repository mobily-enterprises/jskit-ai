import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fixtureVersions, publicationFixture, publicationTemplate, publishFixtureBaseline } from "./support/npm-publication-fixture.mjs";
import { snapshotFiles } from "../src/npm-publication.mjs";

// The fixture's template is made as the file loads, outside every test's time limit (Node bills a top-level before hook
// to the first test).
await publicationTemplate("jskit");

const unreleased = entries => `# Changelog\n\n## Unreleased\n\n${entries.map(entry => `- ${entry}\n`).join("")}\n## 0.1.0 - 2026-01-01\n\n- First.\n`;
const BREAKING_REFUSAL = /add a \*\*Breaking\.\*\* entry under ## Unreleased naming it; the release then moves the package to its next line/u;

// A release whose packages removed exports and required a state migration shipped as @jskit-ai/jskit-catalog 0.2.246 and
// @jskit-ai/assistant-core 0.2.175, patch bumps, so apps pinned to ^0.2 crossed a breaking change by accident.
test("a package whose Unreleased holds a Breaking entry moves to its next line, and the catalog with it", { timeout: 20_000 }, async t => {
  const f = await publicationFixture(t, "jskit");
  const [a] = f.packages;
  const zero = f.packages[await f.addPackage("@jskit-ai/zero", { version: "0.2.5" })];
  const fixed = f.packages[await f.addPackage("@jskit-ai/fixed", { version: "0.4.7" })];
  const catalog = f.packages[await f.addPackage("@jskit-ai/jskit-catalog", { version: "0.2.10", files: ["catalog", "scripts"] })];
  await publishFixtureBaseline(f);
  await writeFile(path.join(a.dir, "CHANGELOG.md"), unreleased(["**Breaking.** `value` is now a function."]));
  await writeFile(path.join(zero.dir, "CHANGELOG.md"), unreleased(["**Breaking.** `value` is removed."]));
  await writeFile(path.join(fixed.dir, "CHANGELOG.md"), unreleased(["The value is 2.", "**Behaviour change.** The value is read once."]));
  for (const record of [a, zero, fixed]) await writeFile(path.join(record.dir, "index.js"), "export const value = 2;\n");
  const before = await snapshotFiles(f.repo);
  const dry = f.run(["prepare", "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(await snapshotFiles(f.repo), before);
  const real = f.run(["prepare"]);
  assert.equal(real.status, 0, real.stderr);
  const summary = text => text.split("\n").filter(line => /^(Keep published|Keep unpublished|New version):/u.test(line));
  assert.deepEqual(summary(dry.stdout), summary(real.stdout));
  const versions = await fixtureVersions(f);
  assert.deepEqual(versions, { "@jskit-ai/a": "2.0.0", "@jskit-ai/b": "1.0.1", "@jskit-ai/zero": "0.3.0", "@jskit-ai/fixed": "0.4.8",
    "@jskit-ai/jskit-catalog": "0.3.0" });
  for (const output of [dry.stdout, real.stdout]) {
    assert.match(output, /New version: @jskit-ai\/a@1\.0\.0 -> 2\.0\.0 \(direct content change; new line: a \*\*Breaking\.\*\* entry under ## Unreleased\)/u);
    assert.match(output, /New version: @jskit-ai\/zero@0\.2\.5 -> 0\.3\.0 \(direct content change; new line: a \*\*Breaking\.\*\* entry under ## Unreleased\)/u);
    assert.match(output, /New version: @jskit-ai\/fixed@0\.4\.7 -> 0\.4\.8 \(direct content change\)\n/u);
    assert.match(output, /New version: @jskit-ai\/b@1\.0\.0 -> 1\.0\.1 \(dependency update\)\n/u);
    assert.match(output, /New version: @jskit-ai\/jskit-catalog@0\.2\.10 -> 0\.3\.0 \([a-z ]+; new line: the release moves @jskit-ai\/a, @jskit-ai\/zero to a new line\)/u);
  }
  const generated = JSON.parse(await readFile(path.join(catalog.dir, "catalog/packages.json"), "utf8"));
  assert.deepEqual(generated.release.packages, versions);
  assert.match(await readFile(path.join(zero.dir, "CHANGELOG.md"), "utf8"), /## Unreleased\n\n## 0\.3\.0 - \d{4}-\d{2}-\d{2}\n\n- \*\*Breaking\.\*\* `value` is removed\./u);
  const after = await snapshotFiles(f.repo);
  const repeat = f.run(["prepare"]);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.deepEqual(await snapshotFiles(f.repo), after);
});

test("preparation refuses a removed exports subpath without a Breaking entry, and releases it on the next line with one", { timeout: 15_000 }, async t => {
  const f = await publicationFixture(t, "jskit");
  const store = f.packages[await f.addPackage("@jskit-ai/store", { version: "0.2.5",
    exports: { ".": "./index.js", "./extra": "./index.js", "./kept": "./index.js" } })];
  await publishFixtureBaseline(f);
  const manifestPath = path.join(store.dir, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  delete manifest.exports["./extra"];
  await writeFile(manifestPath, JSON.stringify(manifest) + "\n");
  await writeFile(path.join(store.dir, "CHANGELOG.md"), unreleased(["`./extra` is gone."]));
  const before = await snapshotFiles(f.repo);
  const refused = f.run(["prepare"]);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /@jskit-ai\/store@0\.2\.5: removes the exports subpath \.\/extra\n/u);
  assert.match(refused.stderr, BREAKING_REFUSAL);
  assert.deepEqual(await snapshotFiles(f.repo), before, "a refused preparation applies nothing");

  await writeFile(path.join(store.dir, "CHANGELOG.md"), unreleased(["**Breaking.** `./extra` is removed: import `./kept`."]));
  const result = f.run(["prepare"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal((await fixtureVersions(f))["@jskit-ai/store"], "0.3.0");
});

test("preparation refuses a new migration file without a Breaking entry, in a declared or the conventional directory", { timeout: 15_000 }, async t => {
  const f = await publicationFixture(t, "jskit");
  const declared = f.packages[await f.addPackage("@jskit-ai/declared", { version: "0.2.5", files: ["index.js", "db"],
    jskit: { migrations: { directories: ["db/migrations"] } } })];
  const conventional = f.packages[await f.addPackage("@jskit-ai/conventional", { version: "1.4.0", files: ["index.js", "migrations"] })];
  await mkdir(path.join(declared.dir, "db/migrations"), { recursive: true });
  await writeFile(path.join(declared.dir, "db/migrations/001_initial.cjs"), "module.exports = {};\n");
  await mkdir(path.join(conventional.dir, "migrations"));
  await writeFile(path.join(conventional.dir, "migrations/001_initial.cjs"), "module.exports = {};\n");
  await publishFixtureBaseline(f);
  await writeFile(path.join(declared.dir, "db/migrations/002_more.cjs"), "module.exports = {};\n");
  await writeFile(path.join(conventional.dir, "migrations/002_more.cjs"), "module.exports = {};\n");
  // An edited migration the published version already has is a change, not a new migration.
  await writeFile(path.join(conventional.dir, "migrations/001_initial.cjs"), "module.exports = { edited: true };\n");
  const before = await snapshotFiles(f.repo);
  const refused = f.run(["prepare"]);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /@jskit-ai\/declared@0\.2\.5: adds the migration file db\/migrations\/002_more\.cjs\n/u);
  assert.match(refused.stderr, /@jskit-ai\/conventional@1\.4\.0: adds the migration file migrations\/002_more\.cjs\n/u);
  assert.doesNotMatch(refused.stderr, /001_initial/u);
  assert.match(refused.stderr, BREAKING_REFUSAL);
  assert.deepEqual(await snapshotFiles(f.repo), before, "a refused preparation applies nothing");
});
