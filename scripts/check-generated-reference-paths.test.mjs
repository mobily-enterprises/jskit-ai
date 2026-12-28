import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { collectRelativePathReferences, validateGeneratedReferencePaths } from "./check-generated-reference-paths.mjs";

test("a package's jskit metadata names its files by from, expectedExistingFrom and a source path, and nothing else", () => {
  const jskit = {
    files: [{ from: "templates/page.vue", to: "src/pages/page.vue" }, { from: "  " }],
    mutations: {
      text: [{ op: "upsert", expectedExistingFrom: "templates/old.js", source: "templates/snippet.js" }],
      // An import the mutation adds names a module, not a file of the package.
      source: [{ op: "ensure-import", from: "@jskit-ai/kernel/shared", source: "src/main.js" }, { op: "append", from: "templates/append.js" }]
    },
    // A source that is a mutation's name, a URL or a bare word is not a path.
    settings: [{ source: "mutations.text[0]" }, { source: "https://example.test/a/b" }, { source: "inline" }, { source: "docs\\notes.md" }]
  };
  assert.deepEqual(collectRelativePathReferences(jskit), [
    { location: "package.json.jskit.files[0].from", relativePath: "templates/page.vue" },
    { location: "package.json.jskit.mutations.text[0].expectedExistingFrom", relativePath: "templates/old.js" },
    { location: "package.json.jskit.mutations.text[0].source", relativePath: "templates/snippet.js" },
    { location: "package.json.jskit.mutations.source[0].source", relativePath: "src/main.js" },
    { location: "package.json.jskit.mutations.source[1].from", relativePath: "templates/append.js" },
    { location: "package.json.jskit.settings[3].source", relativePath: "docs\\notes.md" }
  ]);
});

async function writeFiles(root, files) {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), typeof text === "string" ? text : JSON.stringify(text));
  }
}

test("generated:refs:check refuses a missing metadata path and a catalog entry with no live package, and passes when both are put right", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-generated-refs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const live = { name: "@fixture/live", jskit: { files: [{ from: "templates/kept.js" }, { from: "templates/missing.js" }] } };
  await writeFiles(root, {
    "packages/live/package.json": live,
    "packages/live/templates/kept.js": "",
    // A package one folder further down, and a tooling package, are read too.
    "packages/group/nested/package.json": { name: "@fixture/nested", jskit: { files: [{ from: "templates/nested.js" }] } },
    "packages/group/nested/templates/nested.js": "",
    "tooling/tool/package.json": { name: "@fixture/tool", jskit: {} },
    "tooling/jskit-catalog/catalog/packages.json": {
      packages: [{ packageId: "@fixture/live", jskit: { files: [{ from: "templates/kept.js" }] } }, { packageId: "@fixture/gone" }]
    }
  });
  const errors = [];
  const stderr = t.mock.method(process.stderr, "write", (text) => errors.push(String(text)) || true);
  const stdout = t.mock.method(process.stdout, "write", () => true);
  await assert.rejects(validateGeneratedReferencePaths({ repoRoot: root }), { message: "Found 2 generated package metadata/catalog path issue(s)." });
  assert.deepEqual(errors, [
    "Generated package metadata/catalog path check failed:\n",
    "- packages/live/package.json: package.json.jskit.files[1].from -> templates/missing.js is missing (expected packages/live/templates/missing.js)\n",
    "- tooling/jskit-catalog/catalog/packages.json: package @fixture/gone does not map to a live package root.\n"
  ]);

  await writeFiles(root, {
    "packages/live/templates/missing.js": "",
    "tooling/jskit-catalog/catalog/packages.json": { packages: [{ packageId: "@fixture/live" }, { packageId: "@fixture/tool" }] }
  });
  await validateGeneratedReferencePaths({ repoRoot: root });
  stderr.mock.restore();
  stdout.mock.restore();
});
