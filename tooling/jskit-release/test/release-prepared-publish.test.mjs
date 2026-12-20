import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { publicationFixture, publicationTemplate, publishFixtureBaseline } from "./support/npm-publication-fixture.mjs";

// The fixture's template is made as the file loads, outside every test's time limit (Node bills a top-level before hook
// to the first test).
await publicationTemplate("jskit");

// A checkout on its own branch whose only way onto main is another tool's commit (an editor's save, say): the fixture's
// packages published as 1.0.0, then a change to the first one committed on the branch `work`. With `prepared`, the
// branch's `jskit-release prepare` and its result are committed too. With `saved`, that commit becomes origin's main.
// From then on any push from the checkout leaves a marker and fails.
async function branchFixture(t, { prepared = true, saved = true } = {}) {
  const f = await publicationFixture(t, "jskit");
  await publishFixtureBaseline(f);
  await writeFile(path.join(f.packages[0].dir, "index.js"), "export const value = 2;\n");
  f.git("switch", "--quiet", "-c", "work");
  f.git("add", ".");
  f.git("commit", "-m", "Change a");
  if (prepared) {
    const prepare = f.run(["prepare"]);
    assert.equal(prepare.status, 0, prepare.stderr);
    f.git("add", ".");
    f.git("commit", "-m", "Prepare the release");
  }
  if (saved) f.git("push", "--quiet", "origin", "HEAD:main");
  f.pushMarker = path.join(f.directory, "pushed");
  await writeFile(path.join(f.repo, ".git/hooks/pre-push"), `#!/bin/sh\ntouch "${f.pushMarker}"\nexit 1\n`, { mode: 0o755 });
  f.head = () => f.git("rev-parse", "HEAD").toString().trim();
  f.originMain = () => f.git("ls-remote", "origin", "refs/heads/main").toString().split("\t")[0];
  return f;
}

const uploads = calls => calls.filter(call => call.args[0] === "publish").map(call => path.basename(call.args[1]));

test("prepare on another branch leaves the release in the tree, uncommitted and unpushed", async t => {
  const f = await branchFixture(t, { prepared: false, saved: false });
  const head = f.head();
  const result = f.run(["prepare"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /New version: @jskit-ai\/a@1\.0\.0 -> 1\.0\.1/u);
  assert.match(f.git("status", "--porcelain").toString(), /packages\/a\/package\.json/u);
  assert.equal(f.head(), head);
  assert.equal(existsSync(f.pushMarker), false);
  assert.deepEqual(uploads(await f.calls()), []);
});

test("publish on another branch whose HEAD is origin's main uploads the prepared versions and pushes nothing", async t => {
  const f = await branchFixture(t);
  const head = f.head();
  const dryRun = f.run(["publish", "--dry-run"], { NPM_TOKEN: "" });
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.match(dryRun.stdout, /Publish would upload the release HEAD holds/u);
  const calls = (await f.calls()).length;

  const result = f.run(["publish"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Keep unpublished: @jskit-ai\/a@1\.0\.1/u);
  assert.deepEqual(uploads((await f.calls()).slice(calls)), ["jskit-ai-a-1.0.1.tgz", "jskit-ai-b-1.0.1.tgz"]);
  assert.equal(f.head(), head, "nothing was bumped or committed");
  assert.equal(f.originMain(), head);
  assert.equal(f.git("branch", "--show-current").toString().trim(), "work");
  assert.equal(f.git("status", "--porcelain").toString(), "");
  assert.equal(existsSync(f.pushMarker), false, "nothing was pushed");
});

test("publish on a detached HEAD at origin's main skips a prepared version already on the registry", async t => {
  const f = await branchFixture(t);
  f.git("switch", "--quiet", "--detach");
  await f.published(0);
  const result = f.run(["publish"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Skip matching release: @jskit-ai\/a@1\.0\.1/u);
  assert.deepEqual(uploads(await f.calls()), ["jskit-ai-b-1.0.1.tgz"]);
  assert.equal(existsSync(f.pushMarker), false);
});

test("publish on another branch refuses, naming the fix, when HEAD holds no prepared release", async t => {
  const f = await branchFixture(t, { prepared: false });
  const head = f.head();
  const dryRun = f.run(["publish", "--dry-run"], { NPM_TOKEN: "" });
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.match(dryRun.stdout, /Publish would prepare, commit and push a release commit to main/u);
  assert.match(dryRun.stdout, /This checkout is on the work branch, so publish would refuse/u);

  const result = f.run(["publish"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Publish on the work branch uploads only a release HEAD already holds, and preparing it would change \d+ file/u);
  assert.match(result.stderr, /run `jskit-release prepare`, bring its changes onto main, update this checkout to origin's main and publish again; or publish from the main branch/u);
  assert.deepEqual(uploads(await f.calls()), []);
  assert.equal(f.head(), head);
  assert.equal(f.git("status", "--porcelain").toString(), "", "the refused preparation changed nothing");
  assert.equal(existsSync(f.pushMarker), false);
});

test("publish on another branch refuses a HEAD that is not origin's main, before preparing", async t => {
  const f = await branchFixture(t, { saved: false });
  const calls = (await f.calls()).length;
  const result = f.run(["publish"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Publish requires HEAD to match origin's main branch; bring this release onto origin's main and update this checkout to it first\./u);
  assert.deepEqual((await f.calls()).slice(calls), [], "no npm call: the checkout is refused before preparing");
  assert.equal(existsSync(f.pushMarker), false);
});

// A release commit that reached main, then an unrelated commit on top of it: HEAD's committed versions are still absent
// from the registry, so HEAD holds that release, and publish uploads exactly those versions.
async function releaseThenUnrelated(t, branch) {
  const f = await branchFixture(t, { saved: false });
  if (branch === "main") {
    f.git("switch", "--quiet", "main");
    f.git("merge", "--quiet", "--ff-only", "work");
  }
  await writeFile(path.join(f.repo, ".gitignore"), "node_modules\n/scratch/\n");
  f.git("commit", "-qam", "Ignore scratch");
  await rm(path.join(f.repo, ".git/hooks/pre-push"));
  f.git("push", "--quiet", "origin", "HEAD:main");
  await writeFile(path.join(f.repo, ".git/hooks/pre-push"), `#!/bin/sh\ntouch "${f.pushMarker}"\nexit 1\n`, { mode: 0o755 });
  return f;
}

for (const branch of ["work", "main"]) {
  test(`publish on ${branch} uploads the release commit's versions when an unrelated commit followed it, with no new bump`, async t => {
    const f = await releaseThenUnrelated(t, branch);
    const head = f.head();
    const result = f.run(["publish"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Keep unpublished: @jskit-ai\/a@1\.0\.1 \(unpublished current version\)/u);
    assert.doesNotMatch(result.stdout, /1\.0\.2/u);
    assert.deepEqual(uploads(await f.calls()), ["jskit-ai-a-1.0.1.tgz", "jskit-ai-b-1.0.1.tgz"]);
    assert.equal(f.head(), head, "no release commit was made");
    assert.equal(existsSync(f.pushMarker), false, "nothing was pushed");
  });
}

// Its own timeout, about twice its longest (jskit test gives a test 10 s): 6.3 s in three green Verify runs (9 Dec 2026).
test("the release commit's title names every package it releases, and its body them and the commits since the last release", { timeout: 15_000 }, async t => {
  const f = await publicationFixture(t, "jskit");
  for (const name of ["c", "d", "e"]) await f.addPackage(`@jskit-ai/${name}`);
  await publishFixtureBaseline(f);
  f.git("add", "."); f.git("commit", "-qm", "Earlier work");
  f.git("commit", "-q", "--allow-empty", "-m", "Release @jskit-ai/a@1.0.0, @jskit-ai/b@1.0.0");
  await writeFile(path.join(f.packages[0].dir, "index.js"), "export const value = 2;\n");
  f.git("commit", "-qam", "Change a");
  for (const record of f.packages.slice(2)) await writeFile(path.join(record.dir, "index.js"), "export const value = 2;\n");
  f.git("commit", "-qam", "Change c, d and e");
  f.git("push", "--quiet", "origin", "main");
  const names = ["a", "b", "c", "d", "e"].map(name => `@jskit-ai/${name}@1.0.1`);
  const message = `Release ${names.join(", ")}\n\n${names.join("\n")}\n\nChange a\nChange c, d and e`;

  const prepare = f.run(["prepare"]);
  assert.equal(prepare.status, 0, prepare.stderr);
  assert.ok(prepare.stdout.includes(`Release commit message:\n${message}\n`), prepare.stdout);
  f.git("checkout", "--quiet", ".");

  const result = f.run(["publish"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.git("log", "-1", "--format=%B").toString().trim(), message);
});
