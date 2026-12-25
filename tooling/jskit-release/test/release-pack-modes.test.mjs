import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { chmod, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { list } from "tar";
import { publicationFixture, publicationTemplate, publishFixtureBaseline } from "./support/npm-publication-fixture.mjs";

// The fixture's template is made as the file loads, outside every test's time limit (Node bills a top-level before hook
// to the first test).
await publicationTemplate("jskit");

// A checkout a Vibe64 session made (umask 0007): its files 640, its executables 750, its folders 750.
async function underUmask0007(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await underUmask0007(file);
      await chmod(file, 0o750);
    } else if (entry.isFile()) {
      const { mode } = await import("node:fs").then(fs => fs.statSync(file));
      await chmod(file, mode & 0o100 ? 0o750 : 0o640);
    }
  }
}

// Each file's mode in a package archive.
async function archiveModes(file) {
  const modes = {};
  await list({ file, onReadEntry: entry => { if (entry.type !== "Directory") modes[entry.path] = (entry.mode & 0o7777).toString(8); } });
  return modes;
}

test("a checkout made under umask 0007 leaves its unchanged packages unchanged", async t => {
  const f = await publicationFixture(t, "jskit");
  await publishFixtureBaseline(f);
  await underUmask0007(f.repo);
  const result = f.run(["prepare"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /0\/2 packages need publication; 0 source\/generated files/u);
});

test("publish from a checkout made under umask 0007 uploads every file with Git's modes, 644 and 755 for executables", async t => {
  const f = await publicationFixture(t, "jskit");
  await f.published(0);
  const b = f.packages[1];
  const manifest = JSON.parse(await readFile(path.join(b.dir, "package.json"), "utf8"));
  await writeFile(path.join(b.dir, "package.json"), `${JSON.stringify({ ...manifest, files: ["index.js", "tool.sh"] }, null, 2)}\n`);
  await writeFile(path.join(b.dir, "tool.sh"), "#!/bin/sh\necho tool\n", { mode: 0o755 });
  f.git("add", ".");
  f.git("commit", "--quiet", "-m", "Add b's tool");
  f.git("push", "--quiet", "origin", "HEAD:main");
  await underUmask0007(f.repo);
  const result = f.run(["publish"]);
  assert.equal(result.status, 0, result.stderr);
  const registry = JSON.parse(await readFile(f.env.RELEASE_TEST_REGISTRY, "utf8"));
  const published = Object.values(registry).find(record => record.name === b.name);
  assert.deepEqual(await archiveModes(published.file), {
    "package/index.js": "644", "package/package.json": "644", "package/tool.sh": "755"
  });
});

// A package whose rebased release commit differs from what preparation packed is packed again from the checkout, with
// the checkout's own modes: under umask 0007 its files are 640, and assertGitModes is the one guard against uploading
// files nobody else can read.
test("publish refuses, uploading nothing of it, a package packed again from a checkout made under umask 0007", async t => {
  const f = await publicationFixture(t, "jskit");
  // The rebase writes the files it changes afresh, under the process's umask; a's README, which neither commit changes,
  // keeps the checkout's 640.
  await writeFile(path.join(f.packages[0].dir, "README.md"), "Package a.\n");
  await publishFixtureBaseline(f);
  await writeFile(path.join(f.packages[0].dir, "index.js"), "export const value = 2;\n");
  f.git("add", "."); f.git("commit", "-m", "Change a"); f.git("push", "origin", "main");
  const other = path.join(f.directory, "other");
  execFileSync("git", ["clone", "--quiet", path.join(f.directory, "origin.git"), other]);
  await writeFile(path.join(other, "packages/a/index.js"), "export const value = 3;\n");
  execFileSync("git", ["-c", "user.email=other@example.invalid", "-c", "user.name=Other", "-c", "commit.gpgsign=false",
    "commit", "-am", "Concurrent change to a"], { cwd: other, stdio: "pipe" });
  // Main moves before the release commit's push, so the rebased release commit holds the other change to a.
  await writeFile(path.join(f.repo, ".git/hooks/pre-push"), `#!/bin/sh\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\n[ -f "${other}/.pushed" ] || (cd "${other}" && git push --quiet origin HEAD:main && touch .pushed)\n`, { mode: 0o755 });
  await underUmask0007(f.repo);
  const result = f.run(["publish"]);
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stdout, /@jskit-ai\/a@1\.0\.1: the release commit's packages\/a\/index\.js differs from what preparation packed/u);
  assert.match(result.stderr, /@jskit-ai\/a@1\.0\.1: package\/README\.md would be published with mode 640, not 644 or 755/u);
  assert.deepEqual((await f.calls()).filter(call => call.args[0] === "publish"), []);
  // Three npm packs: preparation's first comparison, the tarballs it carries to the publish, and a's again from the
  // checkout; b, bumped for its pin alone, is not packed to be compared, and the prepare command runs twice.
  assert.equal((await f.calls()).filter(call => call.args[0] === "pack" && call.args[1].startsWith("--")).length, 3);
  assert.match(result.stdout, /prepare command \d+ ms in 2 runs\./u);
});
