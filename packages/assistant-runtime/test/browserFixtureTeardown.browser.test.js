import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "../../../tooling/testUtils/browserTest.mjs";

const options = { tag: "@assistant-runtime-browser-integration" };
const ROUTE_TEARDOWN = fileURLToPath(new URL("../fixtures/route-teardown/", import.meta.url));
const PLAYWRIGHT_CLI = path.join(path.dirname(createRequire(import.meta.url).resolve("@playwright/test/package.json")), "cli.js");

/** Runs the route-teardown spec in a Playwright run of its own, as a run does, and answers its exit code and output. */
function runRouteTeardownSpec() {
  // This worker's own index would make the child's configuration take it for one of its workers.
  const { TEST_WORKER_INDEX: _worker, TEST_PARALLEL_INDEX: _parallel, ...env } = process.env;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PLAYWRIGHT_CLI, "test", "--config", path.join(ROUTE_TEARDOWN, "playwright.config.mjs")], {
      cwd: ROUTE_TEARDOWN,
      env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

// A route handler still running when its test ends (a re-read the app started, a fetched response not yet read) met
// the context closed under it, threw after the test, and failed the whole file with no test to own the error
// ("apiResponse.json: Response has been disposed").
test("a route handler still running when its test ends fails nothing after it: the test's contexts are unrouted before they close", options, async () => {
  // The child starts its own fixture server and Chromium; 120 s stops a hung one.
  test.setTimeout(120_000);
  const { code, output } = await runRouteTeardownSpec();
  assert.doesNotMatch(output, /Response has been disposed|not a part of any test|has been closed/u, output);
  assert.match(output, /^\s*2 passed\b/mu, output);
  assert.equal(code, 0, output);
});
