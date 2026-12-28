import assert from "node:assert/strict";
import { appendFile, cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspectVueArchitecture } from "../src/inspectVueArchitecture.js";
import { hashText, project } from "./support/inspection.js";

const CACHE_FILE = "jskit-calls.json";
const SOURCE = {
  "package.json": "{\"name\":\"demo\"}\n",
  "src/b.js": "export function helper() { return 1; }\n",
  "src/a.js": "import { helper } from \"./b.js\";\nexport function useA() { return helper(); }\n",
  "src/c.js": "function own() { return 2; }\nexport function useC() { return own(); }\n"
};

async function cacheDirectory(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "jskit-calls-cache-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function inspect(root, input) {
  return inspectVueArchitecture({ projectRoot: root, input, calls: true });
}

// Marks every cached call record of the given files, so a later run shows
// which files it reused.
async function mark(directory, files) {
  const location = path.join(directory, CACHE_FILE);
  const cache = JSON.parse(await readFile(location, "utf8"));
  for (const file of files) {
    for (const record of cache.files[file].calls) {
      record.callee = `reused ${file}`;
    }
  }
  await writeFile(location, JSON.stringify(cache));
}

function callees(result) {
  return Object.fromEntries(result.calls.map((call) => [call.evidence[0].path, call.callee]));
}

async function change(root, input, file, text) {
  await writeFile(path.join(root, file), text);
  return { ...input, files: input.files.map((entry) => entry.path === file ? { path: file, hash: hashText(text) } : entry) };
}

test("an unchanged rerun reuses every record and matches a cold run", async (t) => {
  const { root, input } = await project(t, SOURCE);
  const directory = await cacheDirectory(t);
  const cold = await inspect(root, input);
  const first = await inspect(root, { ...input, cacheDirectory: directory });
  assert.deepEqual(first, cold);
  assert.deepEqual(await readdir(directory), [CACHE_FILE]);
  assert.deepEqual(await inspect(root, { ...input, cacheDirectory: directory }), cold);
  await mark(directory, ["src/a.js", "src/b.js", "src/c.js"]);
  assert.deepEqual(callees(await inspect(root, { ...input, cacheDirectory: directory })),
    { "src/a.js": "reused src/a.js", "src/c.js": "reused src/c.js" });
});

test("one changed file re-resolves it and its direct importers only", async (t) => {
  const { root, input } = await project(t, SOURCE);
  const directory = await cacheDirectory(t);
  await inspect(root, { ...input, cacheDirectory: directory });
  await mark(directory, ["src/a.js", "src/b.js", "src/c.js"]);
  const changed = await change(root, input, "src/b.js", "export const before = 1;\nexport function helper() { return 1; }\n");
  const warm = await inspect(root, { ...changed, cacheDirectory: directory });
  assert.deepEqual(callees(warm), { "src/a.js": "helper", "src/c.js": "reused src/c.js" });
  const cold = await inspect(root, changed);
  assert.deepEqual(warm.calls.find((call) => call.callee === "helper"), cold.calls.find((call) => call.callee === "helper"));
  assert.deepEqual(warm.calls.find((call) => call.callee === "helper").targets, ["fn:src/b.js#2:8"]);
  assert.deepEqual(warm.functions, cold.functions);
});

test("a cached call whose target disappeared is resolved again", async (t) => {
  const { root, input } = await project(t, {
    ...SOURCE,
    "src/d.js": "import { helper } from \"./e.js\";\nexport function useD() { return helper(); }\n",
    "src/e.js": "export { helper } from \"./b.js\";\n"
  });
  const directory = await cacheDirectory(t);
  await inspect(root, { ...input, cacheDirectory: directory });
  await mark(directory, ["src/d.js"]);
  // d.js imports e.js, which is unchanged; the target moved in b.js.
  const changed = await change(root, input, "src/b.js", "\nexport function helper() { return 1; }\n");
  const warm = await inspect(root, { ...changed, cacheDirectory: directory });
  assert.deepEqual(warm.calls.find((call) => call.evidence[0].path === "src/d.js").targets, ["fn:src/b.js#2:8"]);
  assert.equal(warm.calls.find((call) => call.evidence[0].path === "src/d.js").callee, "helper");
});

// actions.js's `read()` runs later, so the functions callers in provider.js
// pass decide its targets; provider.js changes while actions.js, which does not
// import it, keeps its cache key.
test("a call resolved from another file's arguments follows a change to that file", async (t) => {
  const reader = "export function createReader(read) {\n  return { execute: () => read() };\n}\n";
  const provider = (calls) => [
    "import { createReader } from \"./actions.js\";",
    "function first() { return 1; }",
    "function second() { return 2; }",
    `export function setup() { ${calls} }`,
    ""
  ].join("\n");
  const { root, input } = await project(t, {
    ...SOURCE,
    "src/actions.js": reader,
    "src/provider.js": provider("createReader(first); createReader(second);")
  });
  const directory = await cacheDirectory(t);
  const before = await inspect(root, { ...input, cacheDirectory: directory });
  const facts = (result) => result.calls.filter((call) => call.callee === "read")
    .map((call) => [call.resolution, call.certainty, call.method, call.targets]);
  assert.deepEqual(facts(before), [["ambiguous", "probable", "argument-flow", ["fn:src/provider.js#2:1", "fn:src/provider.js#3:1"]]]);
  await mark(directory, ["src/c.js"]);
  const changed = await change(root, input, "src/provider.js", provider("createReader(first);"));
  const warm = await inspect(root, { ...changed, cacheDirectory: directory });
  assert.deepEqual(facts(warm), [["resolved", "exact", "argument-flow", ["fn:src/provider.js#2:1"]]]);
  assert.deepEqual(warm.calls.filter((call) => call.callee !== "reused src/c.js"),
    (await inspect(root, changed)).calls.filter((call) => call.evidence[0].path !== "src/c.js"));
  // A file that no bound site reaches keeps its records.
  assert.equal(callees(warm)["src/c.js"], "reused src/c.js");
});

// actions.js's member call on an untyped parameter is resolved from the values
// provider.js passes, and a receiver-name call from every function named
// alike; neither file is imported by actions.js, so its cache key stays.
test("member calls resolved from other files' arguments or names follow a change to those files", async (t) => {
  const actions = [
    "export function useService(svc) { return svc.run(); }",
    "export function useAny(thing) { return thing.uniqueTask(); }",
    ""
  ].join("\n");
  const provider = (calls) => [
    "import { useService } from \"./actions.js\";",
    "const one = { run() { return 1; } };",
    "const two = { run() { return 2; } };",
    `export function setup() { ${calls} }`,
    ""
  ].join("\n");
  const { root, input } = await project(t, {
    ...SOURCE,
    "src/actions.js": actions,
    "src/provider.js": provider("useService(one);"),
    "src/tasks.js": "export function uniqueTask() { return 1; }\n",
    "src/other.js": "export const other = 1;\n"
  });
  const directory = await cacheDirectory(t);
  const facts = (result, callee) => result.calls.filter((call) => call.callee === callee)
    .map((call) => [call.resolution, call.certainty, call.method, call.targets]);
  const before = await inspect(root, { ...input, cacheDirectory: directory });
  assert.deepEqual(facts(before, "svc.run"), [["resolved", "exact", "argument-flow", ["fn:src/provider.js#2:15"]]]);
  assert.deepEqual(facts(before, "thing.uniqueTask"), [["resolved", "probable", "receiver-name", ["fn:src/tasks.js#1:8"]]]);
  let changed = await change(root, input, "src/provider.js", provider("useService(one); useService(two);"));
  changed = await change(root, changed, "src/other.js", "export function uniqueTask() { return 2; }\n");
  const warm = await inspect(root, { ...changed, cacheDirectory: directory });
  const cold = await inspect(root, changed);
  assert.deepEqual(facts(cold, "svc.run"), [["ambiguous", "probable", "argument-flow", ["fn:src/provider.js#2:15", "fn:src/provider.js#3:15"]]]);
  assert.deepEqual(facts(cold, "thing.uniqueTask"), [["unresolved", "unresolved", "none", []]]);
  assert.deepEqual(warm.calls, cold.calls);
});

// In `make().execute(first)` the outer and inner calls start together; a
// reused file must keep each one's call site apart, or argument flow into
// `execute` loses the outer call. actions.js is resolved again (its import
// changed) while use.js, which imports only actions.js, is reused.
test("a reused file keeps the call sites of calls that start together apart", async (t) => {
  const actions = (tag) => [
    "import { tag } from \"./tag.js\";",
    "export function make() { return { execute(fn) { return () => fn(tag); } }; }",
    ""
  ].join("\n");
  const { root, input } = await project(t, {
    ...SOURCE,
    "src/tag.js": "export const tag = 1;\n",
    "src/actions.js": actions(),
    "src/use.js": [
      "import { make } from \"./actions.js\";",
      "function first() { return 1; }",
      "export function go() { return make().execute(first); }",
      ""
    ].join("\n")
  });
  const directory = await cacheDirectory(t);
  const facts = (result) => result.calls.filter((call) => call.callee === "fn")
    .map((call) => [call.resolution, call.certainty, call.method, call.targets]);
  assert.deepEqual(facts(await inspect(root, { ...input, cacheDirectory: directory })),
    [["resolved", "exact", "argument-flow", ["fn:src/use.js#2:1"]]]);
  await mark(directory, ["src/use.js"]);
  const changed = await change(root, input, "src/tag.js", "export const tag = 2;\n");
  const warm = await inspect(root, { ...changed, cacheDirectory: directory });
  // use.js's two calls, make() and its .execute(first), are both the reused records.
  assert.deepEqual(warm.calls.filter((call) => call.evidence[0].path === "src/use.js").map((call) => call.callee),
    ["reused src/use.js", "reused src/use.js"]);
  const cold = await inspect(root, changed);
  assert.deepEqual(warm.calls.filter((call) => call.evidence[0].path === "src/actions.js"),
    cold.calls.filter((call) => call.evidence[0].path === "src/actions.js"));
  assert.deepEqual(facts(warm), [["resolved", "exact", "argument-flow", ["fn:src/use.js#2:1"]]]);
});

test("a changed manifest, Stack hash or option rebuilds every file", async (t) => {
  const { root, input } = await project(t, SOURCE);
  const directory = await cacheDirectory(t);
  for (const variant of [
    async () => ({ input: await change(root, input, "package.json", "{\"name\":\"demo\",\"version\":\"2.0.0\"}\n") }),
    async () => ({ input: { ...input, stackHash: "sha256:other" } }),
    async () => ({ input, options: { httpScope: "shop" } })
  ]) {
    await inspect(root, { ...input, cacheDirectory: directory });
    await mark(directory, ["src/a.js", "src/c.js"]);
    const { input: next, options = {} } = await variant();
    const result = await inspectVueArchitecture({ projectRoot: root, input: { ...next, cacheDirectory: directory }, calls: true, ...options });
    assert.deepEqual(callees(result), { "src/a.js": "helper", "src/c.js": "own" });
    await writeFile(path.join(root, "package.json"), SOURCE["package.json"]);
  }
});

test("an absent, relative, in-project or corrupt cache gives a cold run", async (t) => {
  const { root, input } = await project(t, SOURCE);
  const cold = await inspect(root, input);
  const directory = await cacheDirectory(t);
  const absent = path.join(directory, "missing");
  assert.deepEqual(await inspect(root, { ...input, cacheDirectory: absent }), cold);
  assert.deepEqual(await readdir(directory), []);
  assert.deepEqual(await inspect(root, { ...input, cacheDirectory: "cache" }), cold);
  assert.deepEqual(await inspect(root, { ...input, cacheDirectory: path.join(root, "src") }), cold);
  assert.equal((await readdir(path.join(root, "src"))).includes(CACHE_FILE), false);
  await writeFile(path.join(directory, CACHE_FILE), "{not json");
  assert.deepEqual(await inspect(root, { ...input, cacheDirectory: directory }), cold);
  assert.equal(JSON.parse(await readFile(path.join(directory, CACHE_FILE), "utf8")).schema, "jskit.architecture-calls-cache.v4");
});

test("a changed inspector source changes the cache key without a version bump", async (t) => {
  // A copy of this package, as a linked checkout would change it.
  const copy = await mkdtemp(path.join(os.tmpdir(), "jskit-inspector-copy-"));
  t.after(() => rm(copy, { recursive: true, force: true }));
  const packageRoot = fileURLToPath(new URL("../", import.meta.url));
  await cp(path.join(packageRoot, "src"), path.join(copy, "src"), { recursive: true });
  await cp(path.join(packageRoot, "package.json"), path.join(copy, "package.json"));
  // Each query loads a fresh module, as a new inspection run does.
  const keyOf = async (run) => {
    const { cacheKeys } = await import(`${pathToFileURL(path.join(copy, "src/calls/cache.js")).href}?${run}`);
    return cacheKeys({ input: {}, files: new Map(), imports: [], scripts: [], options: {} }).key;
  };
  const before = await keyOf("before");
  assert.equal(await keyOf("unchanged"), before);
  await appendFile(path.join(copy, "src/calls/resolve.js"), "\n// A changed resolver.\n");
  assert.notEqual(await keyOf("changed"), before);
});
