import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FILE_LIMITS, fileTools } from "../src/server/index.js";

async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "src", "lib"), { recursive: true });
  await mkdir(path.join(root, "node_modules", "dep"), { recursive: true });
  await writeFile(path.join(root, "src", "main.js"), "import { add } from \"./lib/math.js\";\nconsole.log(add(2, 3));\n");
  await writeFile(path.join(root, "src", "lib", "math.js"), "export function add(a, b) {\n  return a + b;\n}\n");
  await writeFile(path.join(root, "node_modules", "dep", "index.js"), "export function add() {}\n");
  return { root, tools: fileTools({ root }) };
}

test("the file tools list, find, search, read, write and edit inside the workspace", async (t) => {
  const { root, tools } = await workspace(t);
  const listed = await tools.listFiles.execute({ depth: 3 });
  assert.deepEqual(listed.entries, ["node_modules/", "src/", "src/lib/", "src/lib/math.js", "src/main.js"], "node_modules is listed, never gone through");
  assert.deepEqual((await tools.findFiles.execute({ pattern: "**/*.js" })).files.sort(), ["src/lib/math.js", "src/main.js"]);
  const found = await tools.search.execute({ pattern: "function add" });
  assert.match(found.matches, /src\/lib\/math\.js:1:export function add/u);
  assert.doesNotMatch(found.matches, /node_modules/u);
  assert.equal((await tools.search.execute({ pattern: "nowhere-to-be-found" })).note, "Nothing matches.");
  assert.match((await tools.readFile.execute({ path: "src/lib/math.js" })).text, /return a \+ b;/u);
  assert.equal((await tools.writeFile.execute({ path: "src/new/util.js", content: "export const one = 1;\n" })).status, "written");
  assert.equal(await readFile(path.join(root, "src", "new", "util.js"), "utf8"), "export const one = 1;\n");
  assert.equal((await tools.editFile.execute({ path: "src/lib/math.js", old_text: "a + b", new_text: "a + b + 0" })).status, "edited");
  assert.match(await readFile(path.join(root, "src", "lib", "math.js"), "utf8"), /a \+ b \+ 0/u);
});

test("an edit must match exactly once, unless every match is meant", async (t) => {
  const { tools } = await workspace(t);
  await tools.writeFile.execute({ path: "twice.txt", content: "x = 1\nx = 1\n" });
  assert.match((await tools.editFile.execute({ path: "twice.txt", old_text: "y = 2", new_text: "z" })).error, /isn't in the file/u);
  assert.match((await tools.editFile.execute({ path: "twice.txt", old_text: "x = 1", new_text: "x = 2" })).error, /appears 2 times/u);
  assert.equal((await tools.editFile.execute({ path: "twice.txt", old_text: "x = 1", new_text: "x = 2", replace_all: true })).replaced, 2);
});

test("nothing outside the workspace can be read or written, links included", async (t) => {
  const { root, tools } = await workspace(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), "agent-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "secret.txt"), "secret");
  await symlink(outside, path.join(root, "escape"));
  for (const wanted of ["../secret.txt", path.join(outside, "secret.txt"), "escape/secret.txt"]) {
    assert.match((await tools.readFile.execute({ path: wanted })).error, /outside the workspace/u, wanted);
  }
  assert.match((await tools.writeFile.execute({ path: "escape/new.txt", content: "x" })).error, /outside the workspace/u);
  assert.match((await tools.listFiles.execute({ path: ".." })).error, /outside the workspace/u);
  for (const pattern of [`${path.relative(root, outside)}/*`, `${outside}/*`, "escape/*", "**/secret.txt"]) {
    assert.deepEqual((await tools.findFiles.execute({ pattern })).files, [], `find_files lists nothing outside: ${pattern}`);
  }
});

test("binary files aren't read as text", async (t) => {
  const { root, tools } = await workspace(t);
  await writeFile(path.join(root, "image.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
  assert.equal((await tools.readFile.execute({ path: "image.bin" })).error, "This file isn't text.");
});

test("a file past fileBytes is refused, and a long listing or search says it shows only part", async (t) => {
  const { root } = await workspace(t);
  const tools = fileTools({ root, limits: { ...FILE_LIMITS, fileBytes: 16, entries: 3, searchChars: 40 } });
  await writeFile(path.join(root, "big.txt"), "seventeen bytes!\n");
  const tooBig = "This file is too big to read here; look at parts of it with a command (head, sed -n, grep).";
  assert.equal((await tools.readFile.execute({ path: "big.txt" })).error, tooBig);
  assert.equal((await tools.editFile.execute({ path: "big.txt", old_text: "bytes", new_text: "b" })).error, tooBig);
  assert.match((await tools.readFile.execute({ path: "src/lib/math.js" })).error, /too big/u);

  const listed = await tools.listFiles.execute({ depth: 3 });
  assert.deepEqual(listed.entries, ["big.txt", "node_modules/", "src/"]);
  assert.equal(listed.note, "Only the first 3; list a folder inside for more.");
  const short = fileTools({ root, limits: { ...FILE_LIMITS, entries: 10 } });
  assert.equal((await short.listFiles.execute({ path: "src", depth: 1 })).note, undefined);

  const found = await tools.search.execute({ pattern: "a" });
  assert.equal(found.note, "There are more matches than shown; narrow the search with path or glob.");
  const shownText = found.matches.split("\n").slice(1, -1).join("\n");
  assert.equal(shownText.length, 40, "the matches are cut at searchChars");
});
