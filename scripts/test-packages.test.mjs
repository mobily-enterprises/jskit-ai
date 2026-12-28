import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { namedTestGroups, sqliteTestGroup, workspaceTestGroups } from "./test-packages.mjs";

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
  assert.deepEqual(byName.get("packages/material-web").args, []);
  assert.deepEqual(byName.get("packages/agent-docs").args, [
    "test/*.test.js",
    "patterns/minimal-foundation/example/tests/server/*.test.js",
    "patterns/shell-foundation/example/tests/server/*.test.js"
  ]);
  // The browser harness's own tests, and the test-support contracts', are tooling/testUtils's test folder.
  assert.deepEqual(byName.get("tooling/testUtils").args, []);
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

test("named test files run in each group that takes them, and --list lists them as jskit test --list does, running nothing", () => {
  const groups = [...workspaceTestGroups(), sqliteTestGroup()];
  const kernelFile = namedTestGroups(groups.filter(({ name }) => name === "packages/kernel"), []).files[0];
  assert.match(kernelFile, /^packages\/kernel\//u);
  const named = namedTestGroups(groups, [`./${kernelFile}`, kernelFile, "README.md"]);
  assert.deepEqual(named.files, [kernelFile]);
  assert.deepEqual(named.untaken, ["README.md"]);
  // The file runs in its own package's directory, as the whole run runs it there.
  const kernel = named.groups.find(({ name }) => name === "packages/kernel");
  assert.deepEqual(kernel.args, [path.relative("packages/kernel", kernelFile).split(path.sep).join("/")]);
  assert.equal(kernel.cwd, path.resolve("packages/kernel"));
  const listed = spawnSync(process.execPath, ["scripts/test-packages.mjs", "--list", kernelFile, "README.md"], { encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout, `${kernelFile}\nTotal: 1 file\n`);
  const refused = spawnSync(process.execPath, ["scripts/test-packages.mjs", "README.md"], { encoding: "utf8" });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /no package's tests take README\.md/u);
});

test("a run of named files hands its tests to node's reporters, written as node pairs them, and refuses other options", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-test-packages-report-"));
  try {
    const report = path.join(root, "report.xml");
    // Without the outer runner's NODE_TEST_CONTEXT, the pool's runs report to its reporters instead of to this runner.
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const run = spawnSync(process.execPath, ["scripts/test-packages.mjs", "--test-reporter", "junit", "--test-reporter-destination",
      report, "packages/kernel/test/stringCase.test.js"], { encoding: "utf8", env });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    const xml = await readFile(report, "utf8");
    assert.equal((xml.match(/<testsuites>/gu) ?? []).length, 1);
    assert.match(xml, /<testcase name="toCamelCase converts snake and kebab to camelCase"/u);
    assert.match(xml, /<testcase name="toSnakeCase converts camelCase and PascalCase to snake_case"/u);
    assert.equal((xml.match(/<!-- tests \d+ -->/gu) ?? []).length, 1);
    // The reporters take the place of the pool's own spec report, as node --test's do.
    assert.doesNotMatch(run.stdout, /^# packages\/kernel: /mu);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  const refused = spawnSync(process.execPath, ["scripts/test-packages.mjs", "--test-only", "packages/kernel/test/stringCase.test.js"],
    { encoding: "utf8" });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /test:packages takes test files, .* never --test-only\./u);
});

test("the pool runs every scripts/*.test.mjs from the repository, and a run of named files takes them", () => {
  const files = readdirSync("scripts").filter((name) => name.endsWith(".test.mjs")).map((name) => `scripts/${name}`).sort();
  assert.ok(files.length >= 6);
  const listed = spawnSync(process.execPath, ["scripts/test-packages.mjs", "--list", ...files], { encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout, `${files.join("\n")}\nTotal: ${files.length} files\n`);
});
