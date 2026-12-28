import assert from "node:assert/strict";
import { symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { inspectVueArchitecture } from "../src/inspectVueArchitecture.js";
import { hashText, project } from "./support/inspection.js";

// The inspector reads only the declared snapshot: canonical, unique,
// hash-matching files of at most 4 MiB, never through a symbolic link.
const SOURCE = { "src/a.js": "export const a = 1;\n" };
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

function inspect(root, input, options = {}) {
  return inspectVueArchitecture({ projectRoot: root, input, calls: true, ...options });
}

function declare(input, file, text) {
  return { ...input, files: [...input.files, { path: file, hash: hashText(text) }] };
}

test("the declared snapshot itself is inspected", async (t) => {
  const { root, input } = await project(t, SOURCE);
  const result = await inspect(root, input);
  assert.deepEqual(result.inputs.map((file) => file.path), ["src/a.js"]);
});

test("a relative project root or input of another schema or without a file list is refused", async (t) => {
  const { root, input } = await project(t, SOURCE);
  const refusal = { name: "TypeError", message: /^An absolute project root and architecture inspection input are required\.$/u };
  await assert.rejects(inspect("relative/root", input), refusal);
  await assert.rejects(inspect(root, { ...input, schema: "jskit.architecture-inspection-input.v2" }), refusal);
  await assert.rejects(inspect(root, { ...input, files: {} }), refusal);
});

test("an alias that resolves outside the project is refused", async (t) => {
  const { root, input } = await project(t, SOURCE);
  const refusal = { name: "TypeError", message: /^Aliases must resolve within the project\.$/u };
  await assert.rejects(inspect(root, input, { aliases: { "@": "../outside" } }), refusal);
  await assert.rejects(inspect(root, input, { aliases: { "@": "/src" } }), refusal);
});

test("a declared script that is not UTF-8 is refused", async (t) => {
  const bytes = Buffer.from([0x65, 0x78, 0x70, 0x6f, 0x72, 0x74, 0x20, 0xff, 0xfe, 0x0a]);
  const { root, input } = await project(t, { ...SOURCE, "src/latin.js": bytes });
  await assert.rejects(inspect(root, input), { message: "Source is not UTF-8: src/latin.js" });
});

test("non-canonical, duplicate and unhashed file entries are refused", async (t) => {
  const { root, input } = await project(t, SOURCE);
  const refusal = { name: "TypeError", message: /^Invalid indexed input file\.$/u };
  await assert.rejects(inspect(root, declare(input, "../outside.js", "x")), refusal);
  await assert.rejects(inspect(root, declare(input, "src/../src/a.js", "x")), refusal);
  await assert.rejects(inspect(root, { ...input, files: [...input.files, ...input.files] }), refusal);
  await assert.rejects(inspect(root, { ...input, files: [{ path: "src/a.js", hash: 1 }] }), refusal);
});

test("malformed package boundaries are refused", async (t) => {
  const { root, input } = await project(t, SOURCE);
  await assert.rejects(inspect(root, { ...input, packages: [{ id: 1 }] }), { name: "TypeError", message: /^Invalid package boundary input\.$/u });
});

test("a declared file whose bytes do not match its hash is refused", async (t) => {
  const { root, input } = await project(t, SOURCE);
  await writeFile(path.join(root, "src/a.js"), "export const a = 2;\n");
  await assert.rejects(inspect(root, input), { message: "Source changed or exceeded inspection bounds: src/a.js" });
});

test("a declared file reached through a symbolic link is refused", async (t) => {
  const { root, input } = await project(t, SOURCE);
  const refusal = { message: "Architecture inspection cannot follow symbolic links." };
  await symlink(path.join(root, "src"), path.join(root, "linked"));
  await assert.rejects(inspect(root, declare(input, "linked/a.js", SOURCE["src/a.js"])), refusal);
  await symlink(path.join(root, "src/a.js"), path.join(root, "src/b.js"));
  await assert.rejects(inspect(root, declare(input, "src/b.js", SOURCE["src/a.js"])), refusal);
});

test("a declared script over 4 MiB is refused", async (t) => {
  const { root, input } = await project(t, SOURCE);
  const text = `//${"x".repeat(MAX_SOURCE_BYTES - 1)}`;
  await writeFile(path.join(root, "src/large.js"), text);
  await assert.rejects(inspect(root, declare(input, "src/large.js", text)), { message: "Source changed or exceeded inspection bounds: src/large.js" });
});
