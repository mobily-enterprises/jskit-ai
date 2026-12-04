import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

// An app provides store-purchases.billing with its own money or with payments-core, so payments-core is an optional
// peer: npm leaves it out, and the installed-package walk with it, unless the app installs it. Nothing the package
// runs imports it; only its types and its tests name it.
const ROOT = new URL("..", import.meta.url).pathname;

async function sourceFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map((entry) => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(full) : [full];
  }));
  return nested.flat().filter((file) => file.endsWith(".js"));
}

test("payments-core is an optional peer, which nothing the package runs imports", async () => {
  const manifest = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(manifest.peerDependenciesMeta?.["@jskit-ai/payments-core"]?.optional, true);
  const importing = [];
  for (const file of await sourceFiles(path.join(ROOT, "src"))) {
    const source = await readFile(file, "utf8");
    // A JSDoc type (`import("@jskit-ai/payments-core/server")` in a comment) loads nothing.
    const code = source.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
    if (/(?:from\s+|import\s*\(\s*)["']@jskit-ai\/payments-core/u.test(code)) importing.push(path.relative(ROOT, file));
  }
  assert.deepEqual(importing, []);
});
