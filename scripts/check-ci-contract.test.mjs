import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  collectCiContractIssues,
  collectEngineMajors,
  collectMatrixMajors,
  repositoryTestSelection,
  workspacePackageEngines
} from "./check-ci-contract.mjs";
import { browserTestFiles, switchedOtherTestFiles } from "./test-browser.mjs";
import { postgresTestFiles } from "./test-postgres.mjs";

// The repository's picked data test files, browser test files and switched test files, which collectCiContractIssues()
// otherwise scans the whole tree for on every call: scanned once for the file, and given to every call that does not
// name its own.
const REPOSITORY = Object.freeze({
  pickedDataTestFiles: new Set(postgresTestFiles()),
  browserTests: browserTestFiles(),
  switchedOtherTests: switchedOtherTestFiles()
});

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
  const issues = await collectCiContractIssues({ ...REPOSITORY,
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

test("CI contract verification refuses a workspace package whose engines.node names a Node major the verify matrix never runs", async () => {
  const check = (workspacePackages) => collectCiContractIssues({ ...REPOSITORY,
    packageJson: { engines: { node: "^24.0.0 || ^26.0.0" }, scripts: { verify: "node verify.mjs" } },
    workflows: { "verify.yml": VALID_VERIFY_WORKFLOW },
    pathExists: async () => true,
    listDirectory: async (directoryPath) => (directoryPath.endsWith("packages/example/test") ? ["example.test.js", "store.postgres.test.js"] : []),
    browserTests: [],
    workspacePackages
  });
  assert.deepEqual(await check([
    { directory: "packages/a", engines: { node: "^22.13.0 || ^24.0.0 || ^26.0.0" } },
    { directory: "packages/b", engines: { node: ">=24.0.0" } },
    { directory: "packages/c", engines: { node: ">=22.0.0" } },
    { directory: "packages/d" }
  ]), [
    "packages/a's engines.node (^22.13.0 || ^24.0.0 || ^26.0.0) names Node 22, which the verify workflow's Node matrix " +
      "(24, 26) never runs: drop it from engines.node, or add it to the matrix and the root engines.node.",
    "packages/c's engines.node (>=22.0.0) names Node 22, which the verify workflow's Node matrix " +
      "(24, 26) never runs: drop it from engines.node, or add it to the matrix and the root engines.node."
  ]);
});

test("CI contract verification refuses a workflow GitHub cannot read, naming its file and line", async () => {
  const check = (verifyWorkflow) => collectCiContractIssues({ ...REPOSITORY,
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

test("CI contract verification reports stale scripts, files, and runtime matrices", async () => {
  const issues = await collectCiContractIssues({ ...REPOSITORY,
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
  const check = (verifyWorkflow) => collectCiContractIssues({ ...REPOSITORY,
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
  const check = (target) => collectCiContractIssues({ ...REPOSITORY,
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
  const check = (target) => collectCiContractIssues({ ...REPOSITORY,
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
  const issues = await collectCiContractIssues({ ...REPOSITORY,
    packageJson: { engines: { node: "^24.0.0" }, scripts: {} },
    workflows: { "x.yml": `steps:\n  - run: npx jskit test ${targets.join(" ")} packages/database-runtime-mysql/test/testDatabases.mysql.test.js\n` }
  });
  assert.deepEqual(issues.filter((issue) => issue.startsWith("x.yml")).map((issue) => issue.match(/"([^"]+)"/u)[1]), targets);
});

test("CI contract verification refuses a browser test file a workflow names by hand, by name or by a * pattern", async () => {
  const check = (target) => collectCiContractIssues({ ...REPOSITORY,
    packageJson: { engines: { node: "^24.0.0" }, scripts: {} },
    workflows: { "x.yml": `steps:\n  - run: npx jskit test ${target}\n` },
    pathExists: async () => true,
    listDirectory: async () => ["page.browser.test.js", "store.mysql.test.js"],
    pickedDataTestFiles: new Set(),
    browserTests: []
  }).then((issues) => issues.filter((issue) => issue.startsWith("x.yml")));
  const refusal = (target) => `x.yml runs browser test target "${target}" by hand; select its Playwright tag with ` +
    "`npx playwright test --grep @tag`, which picks every browser test file of that group, so none is left out.";

  for (const target of ["packages/example/test/page.browser.test.js", "packages/example/test/*.browser.test.js"]) {
    assert.deepEqual(await check(target), [refusal(target)], target);
  }
  assert.deepEqual(await check("packages/example/test/store.mysql.test.js"), []);
});

test("CI contract verification refuses a browser test file still written for node:test, which no run runs", async () => {
  const issues = await collectCiContractIssues({ ...REPOSITORY,
    packageJson: { engines: { node: "^24.0.0" }, scripts: { "test:browser": "playwright test" } },
    workflows: { "x.yml": "jobs:\n  browser:\n    steps:\n      - run: npm run test:browser\n" },
    browserTests: [
      { file: "packages/a/test/shell.browser.test.js", runner: "node", switches: ["JSKIT_SHELL"], tags: [] },
      { file: "packages/a/test/spec.browser.test.js", runner: "playwright", switches: [], tags: ["@shell"] }
    ]
  });

  assert.deepEqual(issues.filter((issue) => /browser test file/iu.test(issue)), [
    "Browser test file \"packages/a/test/shell.browser.test.js\" imports node:test, which no run runs: write it as a " +
      "Playwright spec on tooling/testUtils/browserTest.mjs, tagged for its CI group."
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
  const check = (source) => collectCiContractIssues({ ...REPOSITORY,
    packageJson: { engines: { node: "^24.0.0" }, scripts: { lint: "x", "test:browser": "playwright test" } },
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

test("CI contract verification runs an opt-in tag's specs only where its switch is \"1\", as playwright.config.mjs does", async () => {
  const baselines = { file: "packages/a/test/baselines.browser.test.js", runner: "playwright", switches: [], tags: ["@material-baselines"] };
  const scripts = {
    "test:browser": "playwright test",
    "test:material-baselines": "JSKIT_MATERIAL_BASELINES=1 playwright test --grep @material-baselines"
  };
  const check = (steps) => collectCiContractIssues({ ...REPOSITORY,
    packageJson: { engines: { node: "^24.0.0" }, scripts },
    workflows: { "x.yml": `jobs:\n  browser:\n    steps:\n${steps}` },
    browserTests: [baselines]
  }).then((issues) => issues.filter((issue) => /browser test file/iu.test(issue)));
  const refusal = "No CI step runs browser test file \"packages/a/test/baselines.browser.test.js\"'s @material-baselines " +
    "tests: run `npx playwright test --grep @material-baselines` on a step that sets JSKIT_MATERIAL_BASELINES: \"1\".";

  // Every other run leaves the baselines out: with no --grep, or with their tag but not their switch.
  assert.deepEqual(await check("      - run: npm run test:browser\n      - run: npx playwright test --grep @material-baselines\n"), [refusal]);
  // The script that sets the switch, or a step whose env does, runs them.
  assert.deepEqual(await check("      - run: npm run test:material-baselines\n"), []);
  assert.deepEqual(await check("      - env:\n          JSKIT_MATERIAL_BASELINES: \"1\"\n        run: npx playwright test --grep @material-baselines\n"), []);
});

// The mounted voice starter's test sat in a test file that is not a browser test file, turned on by
// JSKIT_ASSISTANT_RUNTIME_BROWSER_INTEGRATION: `npm run verify` skipped it and no browser step picked it, so no run ran it.
test("CI contract verification refuses a test that a browser switch turns on in a file that is not a browser test file", async () => {
  const issues = await collectCiContractIssues({ ...REPOSITORY,
    packageJson: { engines: { node: "^24.0.0" }, scripts: { "test:browser": "playwright test" } },
    workflows: { "x.yml": "jobs:\n  browser:\n    steps:\n      - env:\n          JSKIT_SHELL: \"1\"\n        run: npm run test:browser\n" },
    browserTests: [],
    switchedOtherTests: [
      { file: "packages/a/test/example.test.js", switches: ["JSKIT_SHELL"] },
      { file: "packages/a/test/both.test.js", switches: ["JSKIT_SHELL", "JSKIT_OTHER"] }
    ]
  });

  assert.deepEqual(issues.filter((issue) => /^Test file /u.test(issue)), [
    "Test file \"packages/a/test/example.test.js\" turns a test on with JSKIT_SHELL: \"1\", which no run sets, so no run runs that " +
      "test: a browser test belongs in a .browser.test.js Playwright spec, which CI selects by its tag.",
    "Test file \"packages/a/test/both.test.js\" turns a test on with JSKIT_SHELL: \"1\" and JSKIT_OTHER: \"1\", which no run sets, so no " +
      "run runs that test: a browser test belongs in a .browser.test.js Playwright spec, which CI selects by its tag."
  ]);
});

// From 0.2.140 (1 Dec 2026) the publish workflow ran `npm run verify` with no database: its 44 data test files fail
// without TEST_DB_NAME (they never skip), so the publish check could never pass, and releases were verified elsewhere.
test("CI contract verification refuses a step that runs the data tests without a test database of its client", async () => {
  const workflow = (job) => `jobs:\n  publish:\n${job}`;
  const mariadb = "    services:\n      mariadb:\n        image: mariadb:11.4\n";
  const postgres = "    services:\n      postgres:\n        image: postgres:17\n";
  const database = (client) => `        env:\n          DB_CLIENT: ${client}\n          DB_HOST: 127.0.0.1\n          TEST_DB_NAME: jskit_data_test\n`;
  const check = (job) => collectCiContractIssues({ ...REPOSITORY,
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
  // A DB_CLIENT the workflow fills in (a matrix's) is served by any database service, and by none without one.
  const expression = database("${{ matrix.db }}");
  assert.deepEqual(await check(`${mariadb}    steps:\n      - run: npm run verify\n${expression}`), []);
  assert.deepEqual(await check(`${postgres}    steps:\n      - run: npm run test:postgres\n${expression}`), []);
  assert.deepEqual(await check(`    steps:\n      - run: npm run verify\n${expression}`), [refusal("verify")]);
  assert.deepEqual(await check("    services:\n      cache:\n        image: redis:7\n" +
    `    steps:\n      - run: npm run verify\n${expression}`), [refusal("verify")]);
});

test("CI contract verification passes every workflow of this repository", async () => {
  const workflows = Object.fromEntries(readdirSync(".github/workflows").filter((name) => /\.ya?ml$/u.test(name))
    .map((name) => [name, readFileSync(`.github/workflows/${name}`, "utf8")]));
  assert.deepEqual(Object.keys(workflows).sort(), ["publish-packages.yml", "verify.yml"]);
  const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
  // Each workspace package's engines.node, as main() reads them: a Node major one names is one CI verifies.
  const workspacePackages = workspacePackageEngines();
  assert.ok(workspacePackages.length > 40);
  assert.deepEqual(await collectCiContractIssues({ ...REPOSITORY, packageJson, workflows, workspacePackages }), []);
});

test("CI contract verification finds every browser test file of this repository run by a CI step", async () => {
  const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
  const workflows = { "verify.yml": readFileSync(".github/workflows/verify.yml", "utf8") };
  assert.deepEqual(await collectCiContractIssues({ ...REPOSITORY, packageJson, workflows }), []);
  // Without the browser job's one run of every group, each browser test file but the baselines is refused by name.
  const withoutBrowserRun = workflows["verify.yml"].replace(/ +- name: [^\n]+\n +run: npm run test:browser\n/u, "");
  assert.notEqual(withoutBrowserRun, workflows["verify.yml"]);
  const issues = await collectCiContractIssues({ ...REPOSITORY, packageJson, workflows: { "verify.yml": withoutBrowserRun } });
  const unrun = REPOSITORY.browserTests.filter(({ tags }) => !tags.includes("@material-baselines"));
  assert.ok(unrun.length > 50);
  assert.deepEqual(issues, unrun.map(({ file, tags }) =>
    `No CI step runs browser test file "${file}"'s ${tags.join(" and ")} tests: run \`npx playwright test --grep ${tags[0]}\` on a step.`));
});

const unselectedIssue = (file) => `Test file "${file}" is selected by no run (test:packages, test:sqlite, test:postgres or ` +
  "test:browser), so it never runs: name it as its package's `jskit test` script takes it (`test/<name>.test.js`), " +
  "as a Playwright spec `test/<name>.browser.test.js`, or add it to UNSELECTED_TEST_FILES in " +
  "scripts/check-ci-contract.mjs with the reason no run takes it.";

test("CI contract verification refuses a test-shaped file that no run selects, naming it", async () => {
  const issues = await collectCiContractIssues({ ...REPOSITORY,
    packageJson: { engines: { node: "^24.0.0 || ^26.0.0" }, scripts: { verify: "node verify.mjs" } },
    workflows: { "verify.yml": VALID_VERIFY_WORKFLOW },
    pathExists: async () => true,
    listDirectory: async (directoryPath) => (directoryPath.endsWith("packages/example/test") ? ["store.postgres.test.js"] : []),
    browserTests: [],
    testSelection: {
      testFiles: ["packages/x/test/a.spec.js", "packages/x/test/a.test.js", "scripts/new.test.mjs", "scripts/tools/new.test.mjs"],
      selectedFiles: new Set(["packages/x/test/a.test.js", "scripts/new.test.mjs"])
    }
  });
  assert.deepEqual(issues, [unselectedIssue("packages/x/test/a.spec.js"), unselectedIssue("scripts/tools/new.test.mjs")]);
});

test("CI contract verification lists a repository's test-shaped files against what its runs select", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "jskit-ci-test-selection-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    "package.json": JSON.stringify({ name: "fixture", workspaces: ["packages/*"] }),
    "packages/x/package.json": JSON.stringify({ name: "@fixture/x", scripts: { test: "jskit test test/*.test.js" } }),
    "packages/x/test/a.test.js": "",
    // A spec beside a `test/*.test.js` script: no run takes it.
    "packages/x/test/a.spec.js": "",
    "packages/x/test/store.postgres.test.js": "",
    "packages/x/test/page.browser.test.js": "",
    "packages/x/patterns/app/example/tests/e2e/shell.spec.ts": "",
    "packages/x/patterns/app/example/tests/server/smoke.test.js": "",
    // scripts/*.test.mjs is test:packages' scripts group; a test in a folder below it is in none.
    "scripts/new.test.mjs": "",
    "scripts/tools/new.test.mjs": "",
    "tooling/node_modules/dependency/index.test.js": ""
  };
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), source);
  }

  const selection = repositoryTestSelection(root);
  assert.deepEqual(selection.testFiles, [
    "packages/x/patterns/app/example/tests/e2e/shell.spec.ts",
    "packages/x/patterns/app/example/tests/server/smoke.test.js",
    "packages/x/test/a.spec.js",
    "packages/x/test/a.test.js",
    "packages/x/test/page.browser.test.js",
    "packages/x/test/store.postgres.test.js",
    "scripts/new.test.mjs",
    "scripts/tools/new.test.mjs"
  ]);
  const issues = await collectCiContractIssues({ ...REPOSITORY,
    packageJson: { engines: { node: "^24.0.0 || ^26.0.0" }, scripts: { verify: "node verify.mjs" } },
    workflows: { "verify.yml": VALID_VERIFY_WORKFLOW },
    pathExists: async () => true,
    listDirectory: async (directoryPath) => (directoryPath.endsWith("packages/example/test") ? ["store.postgres.test.js"] : []),
    browserTests: [],
    testSelection: selection
  });
  // The pattern example's Playwright spec is excused (its application runs it); its server test, which no script
  // names here, is not.
  assert.deepEqual(issues, [
    unselectedIssue("packages/x/patterns/app/example/tests/server/smoke.test.js"),
    unselectedIssue("packages/x/test/a.spec.js"),
    unselectedIssue("scripts/tools/new.test.mjs")
  ]);
});

test("CI contract verification finds every test-shaped file of this repository selected by some run, or excused", async () => {
  const selection = repositoryTestSelection();
  assert.ok(selection.testFiles.length > 1000);
  const issues = await collectCiContractIssues({ ...REPOSITORY,
    packageJson: JSON.parse(readFileSync("package.json", "utf8")),
    workflows: { "verify.yml": readFileSync(".github/workflows/verify.yml", "utf8") },
    testSelection: selection
  });
  assert.deepEqual(issues, []);
});
