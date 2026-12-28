import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { callKinds, fixtureVersions, publicationFixture, publicationTemplate, publishFixtureBaseline } from "./support/npm-publication-fixture.mjs";
import { snapshotFiles } from "../src/npm-publication.mjs";
import { testEnvironment } from "./support/environment.mjs";

// The fixture's template is made as the file loads, outside every test's time limit (Node bills a top-level before hook
// to the first test).
await publicationTemplate("jskit");

test("selective preparation is a no-op for matching packages and excluded development changes", async t => {
  const f = await publicationFixture(t, "jskit");
  await publishFixtureBaseline(f);
  await writeFile(path.join(f.packages[0].dir, "excluded.test.js"), "test-only edit\n");
  await writeFile(path.join(f.repo, "development.txt"), "root-only edit\n");
  const before = await snapshotFiles(f.repo);
  const status = f.git("status", "--porcelain").toString();
  const result = f.run(["prepare"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /0\/2 packages need publication; 0 source\/generated files/u);
  assert.deepEqual(await snapshotFiles(f.repo), before);
  assert.equal(f.git("status", "--porcelain").toString(), status);
  assert.deepEqual(await fixtureVersions(f), { "@jskit-ai/a": "1.0.0", "@jskit-ai/b": "1.0.0" });
  assert.equal((await f.calls()).some(call => ["install", "publish"].includes(call.args[0])), false);
});

// Its own timeout, about twice its longest (jskit test gives a test 10 s): 5.6 s in three green Verify runs (9 Dec 2026).
test("a publishable source change propagates through all exact dependency fields and packaged examples", { timeout: 15_000 }, async t => {
  const f = await publicationFixture(t, "jskit");
  const c = await f.addPackage("@jskit-ai/c", { dependencies: { "@jskit-ai/b": "1.0.0" } });
  const independent = await f.addPackage("@jskit-ai/independent");
  for (const field of ["devDependencies", "peerDependencies", "optionalDependencies"]) {
    await f.addPackage(`@jskit-ai/${field.toLowerCase()}`, { [field]: { "@jskit-ai/a": "1.0.0" } });
  }
  const example = await f.addPackage("@jskit-ai/example", { files: ["index.js", "examples"] });
  const exampleManifest = path.join(f.packages[example].dir, "examples/sample/package.json");
  await mkdir(path.dirname(exampleManifest), { recursive: true });
  await writeFile(exampleManifest, '{"dependencies":{"@jskit-ai/a":"1.0.0"}}\n');
  await publishFixtureBaseline(f);
  await writeFile(path.join(f.packages[0].dir, "index.js"), "export const value = 2;\n");
  const result = f.run(["prepare"]);
  assert.equal(result.status, 0, result.stderr);
  const versions = await fixtureVersions(f);
  for (const record of f.packages) assert.equal(versions[record.name], record === f.packages[independent] ? "1.0.0" : "1.0.1");
  const manifest = JSON.parse(await readFile(path.join(f.packages[c].dir, "package.json"), "utf8"));
  assert.equal(manifest.dependencies["@jskit-ai/b"], "1.0.1");
  assert.equal(JSON.parse(await readFile(exampleManifest, "utf8")).dependencies["@jskit-ai/a"], "1.0.1");
  assert.match(result.stdout, /@jskit-ai\/a@1\.0\.0 -> 1\.0\.1 \(direct content change\)/u);
  assert.match(result.stdout, /@jskit-ai\/b@1\.0\.0 -> 1\.0\.1 \(dependency update\)/u);
  // A dependent whose pins alone changed differs from npm without a pack: the seven bumped packages cost one npm pack
  // (the first comparison's) and one download (a's), and the prepare command runs again only once the pins settle. A
  // preparation uploads nothing, so it packs none of the versions npm lacks.
  assert.deepEqual(callKinds(await f.calls()), { download: 1, install: 1, pack: 1, view: 15 });
  assert.match(result.stdout, /prepare command \d+ ms in 2 runs\./u);
  const after = await snapshotFiles(f.repo);
  const repeat = f.run(["prepare"]);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.deepEqual(await snapshotFiles(f.repo), after);
  assert.deepEqual(await fixtureVersions(f), versions);
  assert.match(repeat.stdout, /Keep unpublished: @jskit-ai\/a@1\.0\.1/u);
  // The repeat packs the one package npm has (independent), and nothing it does not.
  assert.equal(callKinds(await f.calls()).pack, 2);
});

test("included README and ignored built output count as changes; a sibling remains unchanged", async t => {
  const f = await publicationFixture(t, "jskit");
  const independent = await f.addPackage("@jskit-ai/independent");
  const built = await f.addPackage("@jskit-ai/built", { files: ["index.js", "dist"] });
  const dir = f.packages[built].dir;
  await mkdir(path.join(dir, "dist"));
  await writeFile(path.join(dir, ".gitignore"), "dist/\n");
  await writeFile(path.join(dir, "dist/runtime.js"), "export const built = 1;\n");
  await writeFile(path.join(f.packages[1].dir, "README.md"), "Original guide.\n");
  await publishFixtureBaseline(f);
  await writeFile(path.join(f.packages[1].dir, "README.md"), "Changed included guide.\n");
  await writeFile(path.join(dir, "dist/runtime.js"), "export const built = 2;\n");
  const result = f.run(["prepare"]);
  assert.equal(result.status, 0, result.stderr);
  const versions = await fixtureVersions(f);
  assert.equal(versions[f.packages[0].name], "1.0.0");
  assert.equal(versions[f.packages[1].name], "1.0.1");
  assert.equal(versions[f.packages[built].name], "1.0.1");
  assert.equal(versions[f.packages[independent].name], "1.0.0");
});

// Its own timeout, about twice its longest (jskit test gives a test 10 s): 7.7 s in three green Verify runs (9 Dec 2026).
test("catalog self-version and generated docs converge with the final mixed graph", { timeout: 20_000 }, async t => {
  const f = await publicationFixture(t, "jskit");
  const docs = await f.addPackage("@jskit-ai/agent-docs", { files: ["reference", "guide", "skills", "templates", "patterns"] });
  const catalog = await f.addPackage("@jskit-ai/jskit-catalog", { files: ["catalog", "scripts"] });
  const independent = await f.addPackage("@jskit-ai/independent");
  const pattern = path.join(f.packages[docs].dir, "patterns/sample");
  await mkdir(path.join(pattern, "example"), { recursive: true });
  await writeFile(path.join(pattern, "PATTERN.md"), "---\nid: app/sample\ntitle: Fixture sample\nsummary: A release fixture.\nkeywords: fixture\nrequires: @jskit-ai/a\n---\n# Fixture sample\n" +
    ["Use when", "Do not use when", "Product decisions", "Invariants", "Framework APIs", "Example files", "Variation points", "Verification", "Avoid"]
      .map(heading => `\n## ${heading}\n\nFixture explanation.\n`).join(""));
  await writeFile(path.join(pattern, "example/package.json"), '{"dependencies":{"@jskit-ai/a":"1.0.0"}}\n');
  await publishFixtureBaseline(f);
  await writeFile(path.join(f.packages[0].dir, "index.js"), "export function changedPublicApi() {}\n");
  const status = f.git("status", "--porcelain").toString();
  const before = await snapshotFiles(f.repo);
  const dry = f.run(["prepare", "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(await snapshotFiles(f.repo), before);
  assert.equal(f.git("status", "--porcelain").toString(), status);
  const real = f.run(["prepare"]);
  assert.equal(real.status, 0, real.stderr);
  const summary = text => text.split("\n").filter(line => /^(Keep published|Keep unpublished|New version):/u.test(line));
  assert.deepEqual(summary(dry.stdout), summary(real.stdout));
  const versions = await fixtureVersions(f);
  assert.equal(versions[f.packages[docs].name], "1.0.1");
  assert.equal(versions[f.packages[catalog].name], "1.0.1");
  assert.equal(versions[f.packages[independent].name], "1.0.0");
  const generated = JSON.parse(await readFile(path.join(f.packages[catalog].dir, "catalog/packages.json"), "utf8"));
  assert.deepEqual(generated.release.packages, versions);
  const patternIndex = await readFile(path.join(f.packages[docs].dir, "reference/autogen/PATTERN_INDEX.md"), "utf8");
  assert.match(patternIndex, /Owner: `@jskit-ai\/agent-docs@1\.0\.1`/u);
  const bundledExample = path.join(f.packages[docs].dir, "skills/jskit/references/patterns/app/sample/example/package.json");
  assert.equal(JSON.parse(await readFile(bundledExample, "utf8")).dependencies["@jskit-ai/a"], "1.0.1");
  assert.match(real.stdout, /generated artifact change/u);
  const after = await snapshotFiles(f.repo);
  f.regenerate();
  assert.deepEqual(await snapshotFiles(f.repo), after);
  const repeat = f.run(["prepare"]);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.deepEqual(await snapshotFiles(f.repo), after);
});

test("generation repairs stale outputs before deciding versions, without creating a false release", async t => {
  const f = await publicationFixture(t, "jskit");
  const catalog = await f.addPackage("@jskit-ai/jskit-catalog", { files: ["catalog", "scripts"] });
  await publishFixtureBaseline(f);
  const output = path.join(f.packages[catalog].dir, "catalog/packages.json");
  const original = await readFile(output, "utf8");
  await writeFile(output, '{"stale":true}\n');
  const result = f.run(["prepare"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /0\/3 packages need publication/u);
  assert.equal(await readFile(output, "utf8"), original);
  assert.equal((await fixtureVersions(f))[f.packages[catalog].name], "1.0.0");
  assert.equal((await f.calls()).some(call => call.args[0] === "install"), false);
});

// Entries of published releases piled up under "## Unreleased" (auth-core at 0.2.79 had only Unreleased and 0.2.0), so
// a reversed change read as current beside its replacement: preparation closes the section of each package it releases.
test("preparation closes each released package's CHANGELOG Unreleased entries as its new version, and again changes nothing", async t => {
  const f = await publicationFixture(t, "jskit");
  const [a, b] = f.packages;
  await writeFile(path.join(a.dir, "CHANGELOG.md"), "# Changelog\n\n## Unreleased\n\n- The value is 2.\n\n## 1.0.0 - 2026-01-01\n\n- First.\n");
  await writeFile(path.join(b.dir, "CHANGELOG.md"), "# Changelog\n\n## Unreleased\n");
  await publishFixtureBaseline(f);
  await writeFile(path.join(a.dir, "index.js"), "export const value = 2;\n");
  const result = f.run(["prepare"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await fixtureVersions(f), { "@jskit-ai/a": "1.0.1", "@jskit-ai/b": "1.0.1" });
  assert.match(await readFile(path.join(a.dir, "CHANGELOG.md"), "utf8"),
    /^# Changelog\n\n## Unreleased\n\n## 1\.0\.1 - \d{4}-\d{2}-\d{2}\n\n- The value is 2\.\n\n## 1\.0\.0 - 2026-01-01\n\n- First\.\n$/u);
  assert.equal(await readFile(path.join(b.dir, "CHANGELOG.md"), "utf8"), "# Changelog\n\n## Unreleased\n", "an empty section stays open");
  const after = await snapshotFiles(f.repo);
  const repeat = f.run(["prepare"]);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.deepEqual(await snapshotFiles(f.repo), after);
});

test("preparation refuses a repository with no publishable package", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "jskit-release-private-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "private-tool", private: true, workspaces: ["packages/*"] }));
  await mkdir(path.join(root, "packages/internal"), { recursive: true });
  await writeFile(path.join(root, "packages/internal/package.json"), JSON.stringify({ name: "internal", version: "1.0.0", private: true }));
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/jskit-release.mjs", import.meta.url)), "prepare"],
    { cwd: root, encoding: "utf8", env: testEnvironment(root) });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(`No publishable packages found in ${await realpath(root)}.`), result.stderr);
});

test("preparation stops on a failing prepare command, and on a file another writer changed while it ran, applying nothing", async t => {
  const f = await publicationFixture(t, "jskit");
  const rootManifest = path.join(f.repo, "package.json");
  const root = JSON.parse(await readFile(rootManifest, "utf8"));
  const regenerate = root.jskitRelease.prepare;
  const setPrepare = async command => {
    await writeFile(rootManifest, JSON.stringify({ ...root, jskitRelease: { ...root.jskitRelease, prepare: command } }) + "\n");
    return snapshotFiles(f.repo);
  };

  let before = await setPrepare(`${regenerate} && node -e "console.error('the generator broke'); process.exit(3)"`);
  const failed = f.run(["prepare"]);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Release prepare command `.+` failed with exit code 3\. the generator broke/u);
  assert.deepEqual(await snapshotFiles(f.repo), before, "a failed prepare command applies nothing");

  // The prepare command writes generated.txt in the staged copy it runs in, and another writer writes it in the checkout.
  await writeFile(path.join(f.repo, "scripts/side-writer.mjs"), "import { writeFileSync } from \"node:fs\";\nimport path from \"node:path\";\n" +
    "writeFileSync(\"generated.txt\", \"prepared\\n\");\nwriteFileSync(path.join(process.env.LIVE_REPO, \"generated.txt\"), \"another writer\\n\");\n");
  before = await setPrepare(`${regenerate} && node ./scripts/side-writer.mjs`);
  const raced = f.run(["prepare"], { LIVE_REPO: f.repo });
  assert.equal(raced.status, 1);
  assert.match(raced.stderr, /generated\.txt changed during preparation\. Retry after that work finishes\./u);
  const after = await snapshotFiles(f.repo);
  assert.equal(await readFile(path.join(f.repo, "generated.txt"), "utf8"), "another writer\n", "the other writer's file stays");
  after.delete("generated.txt");
  assert.deepEqual(after, before, "nothing the preparation planned was applied");
  assert.equal((await f.calls()).some(call => ["install", "publish"].includes(call.args[0])), false);
});
