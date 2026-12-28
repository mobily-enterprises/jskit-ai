import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const BUILD_CATALOG = fileURLToPath(new URL("../scripts/build-catalog.mjs", import.meta.url));

// A repository root whose packages/ holds the given package.json files, each in its own folder.
async function withRepository(t, packages) {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-build-catalog-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "repo", private: true, workspaces: ["packages/*"] }));
  for (const [folder, manifest] of Object.entries(packages)) {
    await mkdir(path.join(root, "packages", folder), { recursive: true });
    await writeFile(path.join(root, "packages", folder, "package.json"), JSON.stringify(manifest));
  }
  return root;
}

async function buildCatalog(root) {
  const output = path.join(root, "catalog.json");
  try {
    await execFileAsync(process.execPath, [BUILD_CATALOG, "--repo-root", root, "--packages-root", path.join(root, "packages"), "--output", output]);
    return { code: 0, catalog: JSON.parse(await readFile(output, "utf8")) };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    return { code: error.code, refusal: String(error.stderr).match(/^Error: (.*)$/mu)?.[1] };
  }
}

const runtime = { kind: "runtime" };

test("the catalog builder lists each package with jskit metadata and the release versions of the published ones", async (t) => {
  const root = await withRepository(t, {
    a: { name: "@jskit-ai/a", version: "0.1.2", description: " The a package ", jskit: runtime, dependencies: { "@jskit-ai/b": "0.3.4" } },
    b: { name: "@jskit-ai/b", version: "0.3.4", jskit: runtime }
  });
  const { code, catalog } = await buildCatalog(root);
  assert.equal(code, 0);
  assert.deepEqual(catalog.release.packages, { "@jskit-ai/a": "0.1.2", "@jskit-ai/b": "0.3.4" });
  assert.deepEqual(catalog.packages.map(({ packageId, version, description }) => [packageId, version, description]),
    [["@jskit-ai/a", "0.1.2", "The a package"], ["@jskit-ai/b", "0.3.4", undefined]]);
  assert.deepEqual(catalog.packages[0].packageJson, { dependencies: { "@jskit-ai/b": "0.3.4" } });
});

test("the catalog builder refuses a package without a name, jskit metadata or a version, and a published one without an exact version", async (t) => {
  for (const [manifest, refusal] of [
    [{ version: "0.1.0", jskit: runtime }, (root) => `Missing package name in ${path.join(root, "packages", "x", "package.json")}`],
    [{ name: "@jskit-ai/x", version: "0.1.0", jskit: true }, (root) => `Missing jskit metadata in ${path.join(root, "packages", "x", "package.json")}`],
    [{ name: "@jskit-ai/x", jskit: runtime }, (root) => `Missing version for @jskit-ai/x in ${path.join(root, "packages", "x")}`],
    [{ name: "@jskit-ai/x", version: "^0.1.0", jskit: runtime }, () => "Published JSKIT workspace @jskit-ai/x requires an exact x.y.z version."]
  ]) {
    const root = await withRepository(t, { x: manifest });
    const result = await buildCatalog(root);
    assert.deepEqual(result, { code: 1, refusal: refusal(root) }, JSON.stringify(manifest));
  }
});
