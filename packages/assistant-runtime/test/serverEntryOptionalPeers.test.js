import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { collectRuntimeDependencyProblems } from "../../../scripts/check-runtime-dependencies.mjs";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));

// An application without a database installs neither @jskit-ai/database-runtime nor @jskit-ai/resource-runtime, and
// still loads ./server: nothing it loads may import an optional peer statically (npm run check:runtime-deps).
test("nothing assistant-runtime's ./server loads imports an optional peer statically", async () => {
  const { optionalPeerImports, missingDependencies } = await collectRuntimeDependencyProblems(PACKAGE_DIR);
  assert.deepEqual(optionalPeerImports, []);
  assert.deepEqual(missingDependencies, []);
});
