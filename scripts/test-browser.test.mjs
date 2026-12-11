import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { OPT_IN_TAGS, browserTestFiles, switchedOtherTestFiles } from "./test-browser.mjs";

test("every browser test file is a Playwright spec, whose tags name its CI group and which has no switch", () => {
  const files = Object.fromEntries(browserTestFiles().map((entry) => [entry.file, entry]));
  assert.equal(Object.keys(files).length, 58);
  assert.ok(Object.keys(files).every((file) => /^packages\/[^/]+\/test\/[^/]+\.browser\.test\.js$/u.test(file)));
  assert.deepEqual(Object.values(files).filter(({ runner, switches, tags }) => runner !== "playwright" || switches.length > 0 ||
    tags.length < 1), []);
  // A screenshot folder the spec reads is neither a switch nor a tag.
  assert.deepEqual(files["packages/assistant-runtime/test/assistantConversationBinding.browser.test.js"],
    { file: "packages/assistant-runtime/test/assistantConversationBinding.browser.test.js", runner: "playwright", switches: [],
      tags: ["@assistant-runtime-browser-integration"] });
  // Files CI's hand-kept steps left out, which their groups' tags now select there.
  assert.deepEqual(files["packages/payments-web/test/paymentAccount.browser.test.js"].tags, ["@payments-web-browser-integration"]);
  assert.deepEqual(files["packages/workspaces-web/test/roleLabels.browser.test.js"].tags, ["@workspace-role-labels-browser"]);
  assert.deepEqual(files["packages/shell-web/test/productionBuild.browser.test.js"].tags, ["@shell-web-browser-integration"]);
  // The mounted voice starter runs in the assistant runtime's group.
  assert.deepEqual(files["packages/assistant-voice/test/conversationExampleStarter.browser.test.js"].tags,
    ["@assistant-runtime-browser-integration"]);
  // The Material 3 baselines share one opt-in tag, which only its switch runs.
  assert.deepEqual(Object.values(files).filter(({ tags }) => tags.includes("@material-baselines")).map(({ file }) => file), [
    "packages/http-web/test/crudScreensMaterialBaselines.browser.test.js",
    "packages/shell-web/test/materialBaselines.browser.test.js"
  ]);
  assert.deepEqual(OPT_IN_TAGS, { "@material-baselines": "JSKIT_MATERIAL_BASELINES" });
});

test("no test of this repository is turned on by a browser switch", () => {
  assert.deepEqual(switchedOtherTestFiles(), []);
});

test("test:browser is playwright test; test:material-baselines runs the baselines alone; CI's browser job runs each tag once", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  assert.equal(scripts["test:browser"], "playwright test");
  assert.equal(scripts["test:browser:node"], undefined);
  assert.equal(scripts["test:material-baselines"], "JSKIT_MATERIAL_BASELINES=1 playwright test --grep @material-baselines");
  assert.equal(scripts["material-baselines:accept"], "JSKIT_UPDATE_VISUAL_BASELINES=1 npm run test:material-baselines");

  const workflow = readFileSync(".github/workflows/verify.yml", "utf8");
  const job = workflow.slice(workflow.indexOf("\n  browser-contracts:"), workflow.indexOf("\n  browser-database:"));
  assert.doesNotMatch(job, /jskit test|JSKIT_[A-Z_]+:/u);
  const runs = [...job.matchAll(/^ +run: (.*)$/gmu)].map((match) => match[1]).filter((run) => /playwright test|test:material-baselines/u.test(run));
  const greps = runs.map((run) => /^npx playwright test --grep (@[a-z0-9-]+)$/u.exec(run)?.[1] ?? (run === "npm run test:material-baselines" ? "@material-baselines" : run));
  const tags = [...new Set(browserTestFiles().flatMap((entry) => entry.tags))].sort();
  // Each step runs one group, and each group runs in one step.
  assert.deepEqual([...greps].sort(), tags);
  assert.equal(greps.length, 24);

  // The publish workflow runs no browser spec: jskit-release's CI gate publishes only a commit whose Verify on push
  // passed, and Verify's browser job runs every spec (above). The owner, 11 Dec 2026, asked for a faster publish: the
  // publish workflow's own browser run repeated Verify's on the same commit.
  const publish = readFileSync(".github/workflows/publish-packages.yml", "utf8");
  assert.deepEqual([...publish.matchAll(/^ +run: (.*)$/gmu)].map((match) => match[1]).filter((run) => /playwright|test:browser|baselines/u.test(run)), []);
});
