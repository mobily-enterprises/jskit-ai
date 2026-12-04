import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import {
  collectCiContractIssues,
  collectEngineMajors,
  collectMatrixMajors
} from "./check-ci-contract.mjs";

const VALID_VERIFY_WORKFLOW = `
concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}
env:
  npm_config_engine_strict: "true"
jobs:
  verify:
    strategy:
      matrix:
        node:
          - 24
          - 26
    services:
      mariadb:
        image: mariadb:11.4
    steps:
      - run: npm run verify
        env:
          DB_CLIENT: mysql2
          TEST_DB_NAME: jskit_data_test
      - run: npx jskit test packages/example/test/example.test.js packages/example/test/other.test.js
      - run: npx jskit test packages/example/test/*.postgres.test.js
`;

test("CI runtime parsing keeps the workflow matrix aligned with package engines", () => {
  assert.deepEqual(collectEngineMajors("^24.0.0 || ^26.0.0"), [24, 26]);
  assert.deepEqual(collectMatrixMajors(VALID_VERIFY_WORKFLOW), [24, 26]);
});

test("CI contract verification accepts current scripts, test targets, and runtime coverage", async () => {
  const issues = await collectCiContractIssues({
    packageJson: {
      engines: { node: "^24.0.0 || ^26.0.0" },
      scripts: { verify: "node verify.mjs" }
    },
    workflows: { "verify.yml": VALID_VERIFY_WORKFLOW },
    pathExists: async (targetPath) => /packages\/example\/test\/(?:example|other)\.test\.js$/u.test(targetPath),
    listDirectory: async (directoryPath) => (directoryPath.endsWith("packages/example/test") ? ["example.test.js", "store.postgres.test.js"] : []),
    browserTests: []
  });

  assert.deepEqual(issues, []);
});

test("CI contract verification refuses a workflow GitHub cannot read, naming its file and line", async () => {
  const check = (verifyWorkflow) => collectCiContractIssues({
    packageJson: { engines: { node: "^24.0.0 || ^26.0.0" }, scripts: { verify: "node verify.mjs" } },
    workflows: { "verify.yml": verifyWorkflow },
    pathExists: async () => true,
    listDirectory: async (directoryPath) => (directoryPath.endsWith("packages/example/test") ? ["store.postgres.test.js"] : []),
    browserTests: []
  });
  const named = (name) => VALID_VERIFY_WORKFLOW.replace("      - run: npm run verify\n", `      - name: ${name}\n        run: npm run verify\n`);
  const unquoted = named("Verify the conversation UI: scrolling and focus");
  const line = unquoted.split("\n").findIndex((text) => text.includes("Verify the conversation UI")) + 1;
  const issues = await check(unquoted);
  assert.equal(issues.length, 1);
  assert.match(issues[0], new RegExp(`^verify\\.yml:${line} is not valid YAML, so GitHub runs none of its jobs: `, "u"));
  assert.deepEqual(await check(named("\"Verify the conversation UI: scrolling and focus\"")), []);
});

test("CI contract verification reads every workflow of this repository as YAML", async () => {
  const workflows = Object.fromEntries(readdirSync(".github/workflows").filter((name) => /\.ya?ml$/u.test(name))
    .map((name) => [name, readFileSync(`.github/workflows/${name}`, "utf8")]));
  assert.ok(Object.keys(workflows).length >= 2);
  const issues = await collectCiContractIssues({ packageJson: JSON.parse(readFileSync("package.json", "utf8")), workflows });
  assert.deepEqual(issues.filter((issue) => issue.includes("is not valid YAML")), []);
});

test("CI contract verification reports stale scripts, files, and runtime matrices", async () => {
  const issues = await collectCiContractIssues({
    packageJson: {
      engines: { node: "^24.0.0 || ^26.0.0" },
      scripts: {}
    },
    workflows: {
      "verify.yml": VALID_VERIFY_WORKFLOW.replace("          - 24\n", "")
        .replace("npx jskit test", "node --test --test-concurrency=1")
    },
    pathExists: async () => false,
    listDirectory: async () => ["example.test.js"],
    browserTests: []
  });

  assert.deepEqual(issues, [
    "verify.yml runs missing root package script \"verify\".",
    "verify.yml runs node --test directly; run `npx jskit test`, which keeps test files within the machine's test budget.",
    "verify.yml runs missing test target \"packages/example/test/example.test.js\".",
    "verify.yml runs missing test target \"packages/example/test/other.test.js\".",
    "verify.yml runs test target \"packages/example/test/*.postgres.test.js\", which matches no file.",
    "verify workflow Node matrix (26) must match engines.node (24, 26)."
  ]);
});

test("CI contract verification requires a newer commit on a pull request to cancel its running verification, and a run on main to finish", async () => {
  const check = (verifyWorkflow) => collectCiContractIssues({
    packageJson: { engines: { node: "^24.0.0 || ^26.0.0" }, scripts: { verify: "node verify.mjs" } },
    workflows: { "verify.yml": verifyWorkflow },
    pathExists: async () => true,
    listDirectory: async () => ["example.test.js", "store.postgres.test.js"],
    browserTests: []
  });
  const issue = "verify workflow must cancel only a pull request's superseded run, so a run on main always finishes: " +
    "a top-level concurrency group on github.ref with cancel-in-progress: ${{ github.event_name == 'pull_request' }}.";
  const cancelling = "cancel-in-progress: ${{ github.event_name == 'pull_request' }}";
  assert.deepEqual(await check(VALID_VERIFY_WORKFLOW), []);
  assert.deepEqual(await check(VALID_VERIFY_WORKFLOW.replace(/^concurrency:\n(?: {2}.*\n)+/mu, "")), [issue]);
  // A run on main is cancelled by the next push to main: refused, as is never cancelling a pull request's run.
  assert.deepEqual(await check(VALID_VERIFY_WORKFLOW.replace(cancelling, "cancel-in-progress: true")), [issue]);
  assert.deepEqual(await check(VALID_VERIFY_WORKFLOW.replace(cancelling, "cancel-in-progress: false")), [issue]);
  assert.deepEqual(await check(VALID_VERIFY_WORKFLOW.replace("-${{ github.ref }}", "")), [issue]);
});

test("CI contract verification reads a * in a test target's file name, and no other pattern", async () => {
  const workflow = (target) => ({ "x.yml": `steps:\n  - run: npx jskit test ${target}\n` });
  const check = (target) => collectCiContractIssues({
    packageJson: { engines: { node: "^24.0.0" }, scripts: {} },
    workflows: workflow(target),
    pathExists: async () => true,
    listDirectory: async () => ["a.postgres.test.js", "b.test.js"]
  }).then((issues) => issues.filter((issue) => issue.startsWith("x.yml")));

  assert.deepEqual(await check("packages/x/test/*.postgres.test.js"), []);
  assert.deepEqual(await check("packages/x/test/*.mysql.test.js"), ["x.yml runs test target \"packages/x/test/*.mysql.test.js\", which matches no file."]);
  for (const target of ["packages/*/test/a.test.js", "packages/x/test/?.test.js", "packages/x/test/{a,b}.test.js"]) {
    assert.deepEqual(await check(target), [
      `x.yml runs test target "${target}", a pattern the CI check cannot read; name the files, or use * in the file name only.`
    ]);
  }
});

test("CI contract verification refuses a data test file a workflow names by hand, by name or by a * pattern", async () => {
  const check = (target) => collectCiContractIssues({
    packageJson: { engines: { node: "^24.0.0" }, scripts: {} },
    workflows: { "x.yml": `steps:\n  - run: npx jskit test ${target}\n` },
    pathExists: async () => true,
    listDirectory: async () => ["store.postgres.test.js", "records.test.js", "page.browser.test.js", "store.mysql.test.js"],
    pickedDataTestFiles: new Set(["packages/example/test/store.postgres.test.js", "packages/example/test/records.test.js"])
  }).then((issues) => issues.filter((issue) => issue.startsWith("x.yml runs data test")));
  const refusal = (target) => `x.yml runs data test target "${target}" by hand; run \`npm run verify\`, ` +
    "`npm run test:sqlite` or `npm run test:postgres`, which pick every data test file themselves, so none is left out.";

  for (const target of [
    "packages/example/test/store.postgres.test.js",
    "./packages/example/test/records.test.js",
    "packages/example/test/*.postgres.test.js",
    "packages/example/test/*.test.js"
  ]) {
    assert.deepEqual(await check(target), [refusal(target)], target);
  }
  for (const target of ["packages/example/test/page.browser.test.js", "packages/example/test/*.browser.test.js", "packages/example/test/store.mysql.test.js"]) {
    assert.deepEqual(await check(target), [], target);
  }
});

test("CI contract verification refuses this repository's PostgreSQL files and data tests on the run's Knex named by hand", async () => {
  const targets = ["packages/resource-runtime/test/*.postgres.test.js", "packages/crud-core/test/crudOnHandles.test.js"];
  const issues = await collectCiContractIssues({
    packageJson: { engines: { node: "^24.0.0" }, scripts: {} },
    workflows: { "x.yml": `steps:\n  - run: npx jskit test ${targets.join(" ")} packages/database-runtime-mysql/test/testDatabases.mysql.test.js\n` }
  });
  assert.deepEqual(issues.filter((issue) => issue.startsWith("x.yml")).map((issue) => issue.match(/"([^"]+)"/u)[1]), targets);
});

test("CI contract verification refuses a browser test file a workflow names by hand, by name or by a * pattern", async () => {
  const check = (target) => collectCiContractIssues({
    packageJson: { engines: { node: "^24.0.0" }, scripts: {} },
    workflows: { "x.yml": `steps:\n  - run: npx jskit test ${target}\n` },
    pathExists: async () => true,
    listDirectory: async () => ["page.browser.test.js", "store.mysql.test.js"],
    pickedDataTestFiles: new Set(),
    browserTests: []
  }).then((issues) => issues.filter((issue) => issue.startsWith("x.yml")));
  const refusal = (target) => `x.yml runs browser test target "${target}" by hand; select its Playwright tag with ` +
    "`npx playwright test --grep @tag` (or set a node:test file's JSKIT_* switch to \"1\" on a step that runs " +
    "`npm run test:browser:node`), which picks every browser test file of that group, so none is left out.";

  for (const target of ["packages/example/test/page.browser.test.js", "packages/example/test/*.browser.test.js"]) {
    assert.deepEqual(await check(target), [refusal(target)], target);
  }
  assert.deepEqual(await check("packages/example/test/store.mysql.test.js"), []);
});

test("CI contract verification refuses a node:test browser test file whose switches no step that runs test:browser:node sets", async () => {
  const workflow = [
    "jobs:",
    "  browser:",
    "    steps:",
    "      - name: Shell",
    "        env:",
    "          JSKIT_SHELL: \"1\"",
    "        run: npm run test:browser:node",
    "      - name: Not a browser run",
    "        env:",
    "          JSKIT_UNUSED: \"1\"",
    "        run: npm run lint",
    "  next:",
    "    env:",
    "      JSKIT_JOB_LEVEL: \"1\"",
    "    steps:",
    "      - run: npm run test:browser:node",
    ""
  ].join("\n");
  const browserTests = [
    { file: "packages/a/test/shell.browser.test.js", switches: ["JSKIT_SHELL"] },
    { file: "packages/a/test/both.browser.test.js", switches: ["JSKIT_SHELL", "JSKIT_OTHER"] },
    { file: "packages/a/test/unused.browser.test.js", switches: ["JSKIT_UNUSED"] },
    { file: "packages/a/test/job.browser.test.js", switches: ["JSKIT_JOB_LEVEL"] },
    { file: "packages/a/test/unswitched.browser.test.js", switches: [] }
  ];
  const issues = await collectCiContractIssues({
    packageJson: { engines: { node: "^24.0.0" }, scripts: { lint: "x", "test:browser:node": "x" } },
    workflows: { "x.yml": workflow },
    browserTests
  });

  assert.deepEqual(issues.filter((issue) => /browser test file/iu.test(issue)), [
    "No CI step runs browser test file \"packages/a/test/both.browser.test.js\": set JSKIT_SHELL: \"1\" and JSKIT_OTHER: \"1\" on a step that runs `npm run test:browser:node`.",
    "No CI step runs browser test file \"packages/a/test/unused.browser.test.js\": set JSKIT_UNUSED: \"1\" on a step that runs `npm run test:browser:node`.",
    "No CI step runs browser test file \"packages/a/test/job.browser.test.js\": set JSKIT_JOB_LEVEL: \"1\" on a step that runs `npm run test:browser:node`.",
    "Browser test file \"packages/a/test/unswitched.browser.test.js\" has no JSKIT_* switch (process.env.JSKIT_X === \"1\"), so `npm run test:browser:node` never picks it."
  ]);
});

test("CI contract verification refuses a Playwright browser spec whose tags no playwright test --grep selects", async () => {
  const workflow = [
    "jobs:",
    "  browser:",
    "    steps:",
    "      - name: Shell",
    "        run: npx playwright test --grep @shell-web",
    "      - name: Both",
    "        run: npm run test:browser -- --grep \"@assistant-core|@assistant-runtime\"",
    "      - name: Not a Playwright run",
    "        run: npm run lint -- --grep @unused",
    ""
  ].join("\n");
  const spec = (name, fields) => ({ file: `packages/a/test/${name}.browser.test.js`, runner: "playwright", switches: [], tags: [], ...fields });
  const browserTests = [
    spec("shell", { tags: ["@shell-web"] }),
    spec("both", { tags: ["@assistant-core", "@assistant-runtime"] }),
    spec("unused", { tags: ["@unused"] }),
    spec("untagged"),
    spec("switched", { switches: ["JSKIT_SHELL"], tags: ["@shell-web"] })
  ];
  const check = (source) => collectCiContractIssues({
    packageJson: { engines: { node: "^24.0.0" }, scripts: { lint: "x", "test:browser": "x" } },
    workflows: { "x.yml": source },
    browserTests
  }).then((issues) => issues.filter((issue) => /browser test file/iu.test(issue)));

  assert.deepEqual(await check(workflow), [
    "No CI step runs browser test file \"packages/a/test/unused.browser.test.js\"'s @unused tests: run `npx playwright test --grep @unused` on a step.",
    "Browser test file \"packages/a/test/untagged.browser.test.js\" declares no Playwright tag ({ tag: \"@group\" } on its tests), so no CI step's `--grep @group` selects it.",
    "Browser test file \"packages/a/test/switched.browser.test.js\" is a Playwright spec yet compares JSKIT_SHELL with \"1\": a spec runs whenever Playwright selects it, by its tag; remove the switch."
  ]);
  // A run with no --grep selects every tag.
  assert.equal((await check(`${workflow}      - run: npx playwright test\n`)).filter((issue) => issue.includes("unused")).length, 0);
});

// The mounted voice starter's test sat in a test file that is not a browser test file, turned on by
// JSKIT_ASSISTANT_RUNTIME_BROWSER_INTEGRATION: `npm run verify` skipped it and no browser step picked it, so no run ran it.
test("CI contract verification refuses a test that a browser switch turns on in a file that is not a browser test file", async () => {
  const issues = await collectCiContractIssues({
    packageJson: { engines: { node: "^24.0.0" }, scripts: { "test:browser:node": "x" } },
    workflows: { "x.yml": "jobs:\n  browser:\n    steps:\n      - env:\n          JSKIT_SHELL: \"1\"\n        run: npm run test:browser:node\n" },
    browserTests: [],
    switchedOtherTests: [
      { file: "packages/a/test/example.test.js", switches: ["JSKIT_SHELL"] },
      { file: "packages/a/test/both.test.js", switches: ["JSKIT_SHELL", "JSKIT_OTHER"] }
    ]
  });

  assert.deepEqual(issues.filter((issue) => /not a browser test file/u.test(issue)), [
    "Test file \"packages/a/test/example.test.js\" turns a test on with JSKIT_SHELL: \"1\", but it is not a browser test file, " +
      "and `npm run test:browser:node` picks only *.browser.test.js files, so no run runs that test: move it into a .browser.test.js file.",
    "Test file \"packages/a/test/both.test.js\" turns a test on with JSKIT_SHELL: \"1\" and JSKIT_OTHER: \"1\", but it is not a browser " +
      "test file, and `npm run test:browser:node` picks only *.browser.test.js files, so no run runs that test: move it into a .browser.test.js file."
  ]);
});

// From 0.2.140 (1 Dec 2026) the publish workflow ran `npm run verify` with no database: its 44 data test files fail
// without TEST_DB_NAME (they never skip), so the publish check could never pass, and releases were verified elsewhere.
test("CI contract verification refuses a step that runs the data tests without a test database of its client", async () => {
  const workflow = (job) => `jobs:\n  publish:\n${job}`;
  const mariadb = "    services:\n      mariadb:\n        image: mariadb:11.4\n";
  const postgres = "    services:\n      postgres:\n        image: postgres:17\n";
  const database = (client) => `        env:\n          DB_CLIENT: ${client}\n          DB_HOST: 127.0.0.1\n          TEST_DB_NAME: jskit_data_test\n`;
  const check = (job) => collectCiContractIssues({
    packageJson: { engines: { node: "^24.0.0" }, scripts: { verify: "x", "test:packages": "x", "test:postgres": "x", lint: "x" } },
    workflows: { "publish.yml": workflow(job) },
    browserTests: [],
    switchedOtherTests: []
  }).then((issues) => issues.filter((issue) => issue.startsWith("publish.yml")));
  const refusal = (script) => `publish.yml job publish runs \`npm run ${script}\`, whose data tests need a test database, and ` +
    "never skip: give the job a MariaDB or PostgreSQL service, and the step DB_CLIENT (mysql2 or pg, matching the " +
    "service), DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME and TEST_DB_NAME, as verify.yml's verify job does.";

  assert.deepEqual(await check("    steps:\n      - name: Verify release source\n        run: npm run verify\n"), [refusal("verify")]);
  assert.deepEqual(await check(`${mariadb}    steps:\n      - run: npm run test:packages\n`), [refusal("test:packages")]);
  assert.deepEqual(await check(`    steps:\n      - run: npm run verify\n${database("mysql2")}`), [refusal("verify")]);
  assert.deepEqual(await check(`${postgres}    steps:\n      - run: npm run verify\n${database("mysql2")}`), [refusal("verify")]);
  assert.deepEqual(await check(`${mariadb}    steps:\n      - run: |\n          set -e\n          npm run verify\n${database("pg")}`), [refusal("verify")]);
  assert.deepEqual(await check(`${mariadb}    steps:\n      - run: npm run verify\n${database("mysql2")}`), []);
  assert.deepEqual(await check(`${postgres}    steps:\n      - run: npm run test:postgres\n${database("pg")}`), []);
  // The job's env counts for its steps, and a step that runs no data tests needs no database.
  assert.deepEqual(await check(`${mariadb}${database("mysql2").replace(/^ {4}/gmu, "")}    steps:\n      - run: npm run verify\n`), []);
  assert.deepEqual(await check("    steps:\n      - run: npm run lint\n"), []);
});

test("CI contract verification passes every workflow of this repository", async () => {
  const workflows = Object.fromEntries(readdirSync(".github/workflows").filter((name) => /\.ya?ml$/u.test(name))
    .map((name) => [name, readFileSync(`.github/workflows/${name}`, "utf8")]));
  assert.deepEqual(Object.keys(workflows).sort(), ["publish-packages.yml", "verify.yml"]);
  assert.deepEqual(await collectCiContractIssues({ packageJson: JSON.parse(readFileSync("package.json", "utf8")), workflows }), []);
});

test("CI contract verification finds every browser test file of this repository run by a CI step", async () => {
  const workflows = { "verify.yml": readFileSync(".github/workflows/verify.yml", "utf8") };
  const issues = await collectCiContractIssues({ packageJson: JSON.parse(readFileSync("package.json", "utf8")), workflows });
  assert.deepEqual(issues, []);
  // Without its step, a browser test file is refused by name.
  const withoutPayments = workflows["verify.yml"].replace(/ +- name: [^\n]+\n +run: npx playwright test --grep @payments-web-browser-integration\n/u, "");
  assert.notEqual(withoutPayments, workflows["verify.yml"]);
  assert.deepEqual(await collectCiContractIssues({ packageJson: JSON.parse(readFileSync("package.json", "utf8")), workflows: { "verify.yml": withoutPayments } }), [
    "No CI step runs browser test file \"packages/payments-web/test/paymentAccount.browser.test.js\"'s @payments-web-browser-integration " +
      "tests: run `npx playwright test --grep @payments-web-browser-integration` on a step."
  ]);
});

test("CI contract verification finds every Playwright spec of this repository selected by a CI step's --grep", async () => {
  const workflow = readFileSync(".github/workflows/verify.yml", "utf8");
  const withoutCore = workflow.replace(/ +- name: [^\n]+\n +run: npx playwright test --grep @assistant-core-browser-integration\n/u, "");
  assert.notEqual(withoutCore, workflow);
  const issues = await collectCiContractIssues({ packageJson: JSON.parse(readFileSync("package.json", "utf8")), workflows: { "verify.yml": withoutCore } });
  assert.deepEqual(issues, ["assistantScroll", "messageDelivery", "transcriptTheme"].map((name) =>
    `No CI step runs browser test file "packages/assistant-core/test/${name}.browser.test.js"'s @assistant-core-browser-integration ` +
    "tests: run `npx playwright test --grep @assistant-core-browser-integration` on a step."));
});
