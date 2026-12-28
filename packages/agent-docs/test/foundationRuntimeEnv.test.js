import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PATTERNS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "patterns");

async function resolvePortIn(patternName, workingDirectory) {
  const moduleUrl = pathToFileURL(
    path.join(PATTERNS_ROOT, patternName, "example", "server", "lib", "runtimeEnv.js")
  ).href;
  // A test-only environment: the PATH and the test runner's own settings (its network guard among them), never the
  // shell's whole environment, and no PORT, so the port comes from .env or the default.
  const environment = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => key === "PATH" || key === "NODE_OPTIONS" || key.startsWith("JSKIT_TEST_")));
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "--eval", `
    const { resolveRuntimeEnv } = await import(${JSON.stringify(moduleUrl)});
    console.log(JSON.stringify(resolveRuntimeEnv().PORT));
  `], { cwd: workingDirectory, env: environment });
  return JSON.parse(stdout);
}

test("application foundations load .env with the Node runtime, run without one and keep PORT a string", async (t) => {
  const withEnv = await mkdtemp(path.join(os.tmpdir(), "jskit-foundation-env-"));
  const withoutEnv = await mkdtemp(path.join(os.tmpdir(), "jskit-foundation-no-env-"));
  t.after(() => Promise.all([
    rm(withEnv, { recursive: true, force: true }),
    rm(withoutEnv, { recursive: true, force: true })
  ]));
  await writeFile(path.join(withEnv, ".env"), "PORT=4567\n", "utf8");

  for (const patternName of ["minimal-foundation", "shell-foundation"]) {
    assert.equal(await resolvePortIn(patternName, withEnv), "4567");
    assert.equal(await resolvePortIn(patternName, withoutEnv), "3000");
  }
});
