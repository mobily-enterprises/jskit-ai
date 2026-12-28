import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { evaluatePackageExportsContract } from "../../test-support/exportsContract.mjs";
import { makeTestDirectory } from "../../test-support/testDirectory.mjs";

async function writeFiles(root, files) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), typeof content === "string" ? content : JSON.stringify(content));
  }
}

test("the exports contract names a wildcard export, an import of no export, a missing required export and a stale export", async (t) => {
  const repoRoot = await makeTestDirectory("jskit-exports-contract-");
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeFiles(repoRoot, {
    "packages/lib/package.json": {
      name: "@demo/lib",
      exports: {
        ".": "./src/index.js",
        "./used": "./src/used.js",
        "./kept": "./src/kept.js",
        "./stale": "./src/stale.js",
        "./wild/*": "./src/wild/*.js"
      }
    },
    // The package's own source and tests, and tests anywhere, are no usage.
    "packages/lib/src/index.js": 'export * from "@demo/lib/self";\n',
    "packages/lib/test/lib.test.js": 'import "@demo/lib/only-in-its-tests";\n',
    "packages/app/test/app.test.js": 'import "@demo/lib/only-in-app-tests";\n',
    "packages/app/src/feature.spec.js": 'import "@demo/lib/only-in-a-spec";\n',
    "packages/app/node_modules/@demo/lib/index.js": 'import "@demo/lib/installed-copy";\n',
    "packages/app/src/index.js": [
      'import lib from "@demo/lib";',
      'import { used } from "@demo/lib/used";',
      'export { thing } from "@demo/lib/missing/thing";',
      'const later = () => import("@demo/lib/lazy");',
      'import other from "@demo/library";'
    ].join("\n"),
    "packages/app/src/readme.md": 'import "@demo/lib/not-a-source";\n'
  });

  const result = evaluatePackageExportsContract({
    repoRoot,
    packageDir: path.join(repoRoot, "packages", "lib"),
    packageId: "@demo/lib",
    requiredExports: ["./kept", " ./required-missing ", ""]
  });

  assert.deepEqual(result, {
    wildcardExports: ["./wild/*"],
    missingExports: [
      "./lazy <- packages/app/src/index.js (@demo/lib/lazy)",
      "./missing/thing <- packages/app/src/index.js (@demo/lib/missing/thing)"
    ],
    missingRequiredExports: ["./required-missing"],
    staleExports: ["./stale", "./wild/*"]
  });
  assert.equal(Object.isFrozen(result), true);
});
