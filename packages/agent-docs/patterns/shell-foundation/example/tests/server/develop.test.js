import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// The launcher gets a test-only environment: the PATH, and the test runner's own settings (its network guard among
// them), never the shell's whole environment.
function testEnvironment(settings) {
  const runner = Object.entries(process.env)
    .filter(([key]) => key === "PATH" || key === "NODE_OPTIONS" || key.startsWith("JSKIT_TEST_"));
  return { ...Object.fromEntries(runner), ...settings };
}

test("the development launcher refuses a PORT that is not a TCP port before it starts anything", async () => {
  for (const port of ["abc", "0", "70000"]) {
    const run = execFileAsync(process.execPath, [path.join(APP_ROOT, "bin", "develop.js")], {
      cwd: APP_ROOT,
      env: testEnvironment({ PORT: port })
    });
    await assert.rejects(run, (error) => {
      assert.notEqual(error.code, 0, port);
      assert.match(error.stderr, new RegExp(`Invalid development port: ${port}\\.`, "u"), port);
      return true;
    });
  }
});
