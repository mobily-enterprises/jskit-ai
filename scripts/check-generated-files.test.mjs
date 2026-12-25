import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { changelogProblems, changelogVersionProblem } from "./check-generated-files.mjs";

const changelog = (...sections) => ["# Changelog", "", ...sections.flatMap((section) => [section, ""])].join("\n");

test("a version newer than the CHANGELOG's newest heading while Unreleased holds entries is refused", () => {
  const problem = changelogVersionProblem({
    name: "packages/x",
    version: "0.2.5",
    changelog: changelog("## Unreleased", "- A change released in 0.2.5.", "## 0.2.0 - 2026-10-29", "- First release.")
  });

  assert.match(problem, /packages\/x/u);
  assert.match(problem, /0\.2\.5 is newer than its newest CHANGELOG heading, 0\.2\.0/u);
  assert.match(problem, /## 0\.2\.5 - <date>/u);
});

test("a CHANGELOG with no version heading and Unreleased entries is refused for a released version", () => {
  const problem = changelogVersionProblem({
    name: "packages/x",
    version: "0.1.3",
    changelog: changelog("## Unreleased", "- A change.")
  });

  assert.match(problem, /0\.1\.3 is newer than its newest CHANGELOG heading, none/u);
});

test("what the release tool leaves behind passes: Unreleased closed as the released version, then new entries", () => {
  // tooling/jskit-release's closeUnreleasedChangelog renames "## Unreleased" to "## <version> - <date>" and opens an
  // empty "## Unreleased" above it; the entries written after the release go under that.
  const released = changelog("## Unreleased", "## 0.2.5 - 2026-12-25", "- A change released in 0.2.5.", "## 0.2.0 - 2026-10-29");
  const between = changelog("## Unreleased", "- A change not released yet.", "## 0.2.5 - 2026-12-25", "- A change released in 0.2.5.");

  assert.equal(changelogVersionProblem({ name: "packages/x", version: "0.2.5", changelog: released }), null);
  assert.equal(changelogVersionProblem({ name: "packages/x", version: "0.2.5", changelog: between }), null);
});

test("a release with an empty Unreleased leaves nothing to refuse", () => {
  const problem = changelogVersionProblem({
    name: "packages/x",
    version: "0.2.5",
    changelog: changelog("## Unreleased", "## 0.2.0 - 2026-10-29", "- First release.")
  });

  assert.equal(problem, null);
});

test("the newest heading is the highest version, whatever its place, and an undated heading counts", () => {
  const ordered = changelog("## Unreleased", "- A change.", "## 0.1.9", "## 0.1.10 - 2026-12-01");

  assert.equal(changelogVersionProblem({ name: "packages/x", version: "0.1.10", changelog: ordered }), null);
  assert.match(changelogVersionProblem({ name: "packages/x", version: "0.1.11", changelog: ordered }), /heading, 0\.1\.10/u);
});

test("changelogProblems reads every package and tooling CHANGELOG beside its package.json", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "jskit-changelog-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (directory, version, text) => {
    await mkdir(path.join(root, directory), { recursive: true });
    await writeFile(path.join(root, directory, "package.json"), JSON.stringify({ version }));
    if (text) await writeFile(path.join(root, directory, "CHANGELOG.md"), text);
  };
  await write("packages/stale", "0.2.5", changelog("## Unreleased", "- Released but never closed.", "## 0.2.0 - 2026-10-29"));
  await write("packages/current", "0.2.5", changelog("## Unreleased", "- Not released yet.", "## 0.2.5 - 2026-12-25"));
  await write("packages/no-changelog", "0.2.5");
  await write("tooling/stale-tool", "0.1.2", changelog("## Unreleased", "- Released but never closed."));

  const problems = await changelogProblems(root);

  assert.equal(problems.length, 2);
  assert.match(problems[0], /^packages\/stale:/u);
  assert.match(problems[1], /^tooling\/stale-tool:/u);
});

test("the repository's own CHANGELOGs leave no released entry under Unreleased", async () => {
  assert.deepEqual(await changelogProblems(), []);
});
