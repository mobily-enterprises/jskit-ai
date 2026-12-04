import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { browserTestFiles, nodeBrowserTestFiles, switchedBrowserTestFiles, switchedOtherTestFiles } from "./test-browser.mjs";

test("test:browser:node reads each node:test browser test file's JSKIT_* switch, the variable it compares with \"1\"", () => {
  const switches = Object.fromEntries(browserTestFiles().map(({ file, switches: names }) => [file, names]));
  // Browser test files CI's hand-kept steps left out, each with the switch that now turns it on there.
  assert.deepEqual(switches["packages/shell-web/test/productionBuild.browser.test.js"], ["JSKIT_SHELL_WEB_BROWSER_INTEGRATION"]);
  assert.ok(Object.keys(switches).every((file) => /^packages\/[^/]+\/test\/[^/]+\.browser\.test\.js$/u.test(file)));
});

test("a browser test file that imports no node:test is a Playwright spec, whose tags name its CI group and which has no switch", () => {
  const files = Object.fromEntries(browserTestFiles().map((entry) => [entry.file, entry]));
  // A screenshot folder the spec reads is neither a switch nor a tag.
  assert.deepEqual(files["packages/assistant-runtime/test/assistantConversationBinding.browser.test.js"],
    { file: "packages/assistant-runtime/test/assistantConversationBinding.browser.test.js", runner: "playwright", switches: [],
      tags: ["@assistant-runtime-browser-integration"] });
  assert.deepEqual(files["packages/assistant-core/test/transcriptTheme.browser.test.js"].tags, ["@assistant-core-browser-integration"]);
  // A file CI's hand-kept steps left out, which its group's tag now selects there.
  assert.deepEqual(files["packages/workspaces-web/test/roleLabels.browser.test.js"].tags, ["@workspace-role-labels-browser"]);
  // playwright.config.mjs leaves the node:test files to test:browser:node, and runs every spec.
  const nodeFiles = nodeBrowserTestFiles();
  assert.ok(nodeFiles.includes("packages/shell-web/test/adaptiveShell.browser.test.js"));
  assert.ok(!nodeFiles.some((file) => /^packages\/assistant-(?:core|runtime)\//u.test(file)), nodeFiles.join("\n"));
});

test("no test of this repository is turned on by a browser switch outside a browser test file", () => {
  assert.deepEqual(switchedOtherTestFiles(), []);
  // The mounted voice starter runs in the assistant runtime's browser step, by its tag.
  assert.deepEqual(browserTestFiles().filter(({ file }) => file.startsWith("packages/assistant-voice/")), [
    { file: "packages/assistant-voice/test/conversationExampleStarter.browser.test.js", runner: "playwright", switches: [],
      tags: ["@assistant-runtime-browser-integration"] }
  ]);
});

test("test:browser:node runs the node:test browser test files whose switches are all set, and no other", () => {
  assert.deepEqual(switchedBrowserTestFiles({ JSKIT_SHELL_WEB_BROWSER_INTEGRATION: "1" }), [
    "packages/shell-web/test/adaptiveShell.browser.test.js",
    "packages/shell-web/test/appEnvironmentBanner.browser.test.js",
    "packages/shell-web/test/appScopedStyles.browser.test.js",
    "packages/shell-web/test/colorContrast.browser.test.js",
    "packages/shell-web/test/inertBehindDialog.browser.test.js",
    "packages/shell-web/test/lateNavigation.browser.test.js",
    "packages/shell-web/test/layoutRenders.browser.test.js",
    "packages/shell-web/test/pageTitleTrailing.browser.test.js",
    "packages/shell-web/test/pendingAction.browser.test.js",
    "packages/shell-web/test/productionBuild.browser.test.js",
    "packages/shell-web/test/topAppBarRoom.browser.test.js"
  ]);
  assert.deepEqual(switchedBrowserTestFiles({ JSKIT_MATERIAL_BASELINES: "1", JSKIT_SHELL_WEB_BROWSER_INTEGRATION: "0" }), [
    "packages/http-web/test/crudScreensMaterialBaselines.browser.test.js",
    "packages/shell-web/test/materialBaselines.browser.test.js"
  ]);
  assert.deepEqual(switchedBrowserTestFiles({}), []);
});

test("test:browser is playwright test; CI's browser job selects each group by tag or switch; test:browser:node refuses no switch", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  assert.equal(scripts["test:browser"], "playwright test");
  assert.equal(scripts["test:browser:node"], "node ./scripts/test-browser.mjs");
  assert.equal(scripts["test:material-baselines"], "JSKIT_MATERIAL_BASELINES=1 node ./scripts/test-browser.mjs");
  const workflow = readFileSync(".github/workflows/verify.yml", "utf8");
  const job = workflow.slice(workflow.indexOf("\n  browser-contracts:"), workflow.indexOf("\n  browser-database:"));
  assert.doesNotMatch(job, /jskit test/u);
  const groups = (job.match(/^ +run: npm run test:browser:node$/gmu) ?? []).length +
    (job.match(/^ +run: npx playwright test --grep @[a-z0-9-]+$/gmu) ?? []).length;
  assert.equal(groups, 23);

  const { status, stderr } = spawnSync(process.execPath, ["./scripts/test-browser.mjs"], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.notEqual(status, 0);
  assert.match(stderr, /test:browser:node found no node:test browser test file whose switch is set: set one of JSKIT_[A-Z_]+, /u);
});
