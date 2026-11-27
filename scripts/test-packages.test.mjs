import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { workspaceTestGroups } from "./test-packages.mjs";

test("npm run verify runs every package's tests and the SQLite run as one pool, after lint and the checks", async () => {
  const { scripts } = JSON.parse(await readFile("package.json", "utf8"));
  assert.match(scripts.verify, /^npm run lint && .* && npm run generated:check && npm run test:packages$/u);
  assert.doesNotMatch(scripts.verify, /--workspaces|test:sqlite/u);
  assert.equal(scripts["test:packages"], "node ./scripts/test-packages.mjs");
});

test("the pool takes each workspace's test files as its jskit test script names them, with npm's PATH for it", () => {
  const groups = workspaceTestGroups(process.cwd(), { PATH: "/inherited" });
  const byName = new Map(groups.map((group) => [group.name, group]));
  assert.deepEqual(byName.get("packages/kernel").args, []);
  assert.deepEqual(byName.get("packages/material-web").args, ["test/*.test.js"]);
  assert.deepEqual(byName.get("packages/agent-docs").args, [
    "test/*.test.js",
    "patterns/minimal-foundation/example/tests/server/*.test.js",
    "patterns/shell-foundation/example/tests/server/*.test.js"
  ]);
  // A workspace without a test script has nothing to run.
  assert.equal(byName.has("tooling/testUtils"), false);
  const kernel = byName.get("packages/kernel");
  assert.equal(kernel.cwd, path.resolve("packages/kernel"));
  assert.deepEqual(kernel.env.PATH.split(path.delimiter), [
    path.resolve("packages/kernel/node_modules/.bin"),
    path.resolve("packages/node_modules/.bin"),
    path.resolve("node_modules/.bin"),
    "/inherited"
  ]);
});

test("a workspace whose test script is not jskit test fails the pool before any file runs, naming it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-test-packages-"));
  try {
    const files = {
      "package.json": { workspaces: ["packages/*", "packages/*/*"] },
      "packages/a/package.json": { scripts: { test: "jskit test" } },
      "packages/a/e/package.json": { scripts: { test: "jskit test test/*.test.js" } },
      "packages/node_modules/package.json": { scripts: { test: "vitest run" } },
      "packages/b/package.json": { scripts: { build: "true" } },
      "packages/c/package.json": { scripts: { test: "vitest run" } },
      "packages/d/package.json": { scripts: { test: "DB_CLIENT=pg jskit test" } }
    };
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), JSON.stringify(content));
    }
    assert.throws(() => workspaceTestGroups(root), (error) => {
      assert.match(error.message, /packages\/c's test script, `vitest run`, is not `jskit test \[files or globs\]`/u);
      assert.match(error.message, /packages\/d's test script, `DB_CLIENT=pg jskit test`, is not/u);
      assert.doesNotMatch(error.message, /packages\/[ab]'s|node_modules/u);
      return true;
    });
    await rm(path.join(root, "packages/c"), { recursive: true });
    await rm(path.join(root, "packages/d"), { recursive: true });
    // A workspace two levels down is one too; node_modules is none, as npm leaves it out.
    assert.deepEqual(workspaceTestGroups(root).map(({ name, args }) => ({ name, args })), [
      { name: "packages/a", args: [] },
      { name: "packages/a/e", args: ["test/*.test.js"] }
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
