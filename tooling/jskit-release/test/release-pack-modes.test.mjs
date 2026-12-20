import assert from "node:assert/strict";
import test from "node:test";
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
