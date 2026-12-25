import { existsSync, globSync, readFileSync } from "node:fs";
import { access, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { load as loadYaml } from "js-yaml";
import { OPT_IN_TAGS, browserTestFiles, switchedOtherTestFiles } from "./test-browser.mjs";
import { namedTestGroups, scriptsTestGroup, workspaceTestGroups } from "./test-packages.mjs";
import { postgresTestFiles } from "./test-postgres.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");
const WORKFLOW_ROOT = path.join(REPO_ROOT, ".github", "workflows");

function collectEngineMajors(engineRange = "") {
  return [...String(engineRange).matchAll(/\^(\d+)(?:\.\d+){0,2}/gu)]
    .map((match) => Number(match[1]))
    .filter(Number.isInteger)
    .sort((left, right) => left - right);
}

// The Node majors a package's engines.node names: each `^N` and each `>=N` floor.
function namedEngineMajors(engineRange = "") {
  return [...new Set([...String(engineRange).matchAll(/(?:\^|>=\s*)(\d+)/gu)].map((match) => Number(match[1])))]
    .sort((left, right) => left - right);
}

// Each workspace package (the root package.json's workspaces patterns, without node_modules) with its engines.
function workspacePackageEngines(repoRoot = REPO_ROOT) {
  const { workspaces = [] } = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  return [...new Set(workspaces.flatMap((pattern) => globSync(pattern, { cwd: repoRoot })))]
    .filter((directory) => !directory.split(path.sep).includes("node_modules") && existsSync(path.join(repoRoot, directory, "package.json")))
    .sort()
    .map((directory) => ({
      directory: directory.split(path.sep).join("/"),
      engines: JSON.parse(readFileSync(path.join(repoRoot, directory, "package.json"), "utf8")).engines
    }));
}

function collectMatrixMajors(workflowSource = "") {
  const matrixMatch = String(workflowSource).match(
    /\bmatrix:\s*\n(?:(?: {6}|\t).*(?:\n|$))*?(?: {8}|\t{2})node:\s*\n((?:(?: {10}|\t{3})-\s+\d+\s*(?:\n|$))+)/u
  );
  if (!matrixMatch) {
    return [];
  }
  return [...matrixMatch[1].matchAll(/-\s+(\d+)/gu)]
    .map((match) => Number(match[1]))
    .filter(Number.isInteger)
    .sort((left, right) => left - right);
}

function sameNumbers(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

// GitHub runs none of the jobs of a workflow it cannot read, and the push shows no check at all: from 73f61d8a0, two step
// names with an unquoted ": " left verify.yml and publish-packages.yml unread.
function workflowYamlIssue(workflowName, workflowSource = "") {
  try {
    loadYaml(String(workflowSource), { filename: workflowName });
    return null;
  } catch (error) {
    const line = Number.isInteger(error.mark?.line) ? error.mark.line + 1 : 0;
    return `${workflowName}:${line} is not valid YAML, so GitHub runs none of its jobs: ${error.reason || error.message}.`;
  }
}

// The root scripts that run package data tests, which never skip: each needs TEST_DB_NAME on a server of the run's
// DB_CLIENT. From 0.2.140 the publish workflow ran `npm run verify` with neither, so its publish check could never pass.
const DATA_TEST_SCRIPTS = new Set(["verify", "test:packages", "test:postgres"]);
// The service images that serve each DB_CLIENT, by the image's name (`mariadb:11.4`, `postgres:17`).
const DATABASE_IMAGES = Object.freeze({ mysql2: /^(?:[\w./-]+\/)?(?:mariadb|mysql)(?:[:@]|$)/u, pg: /^(?:[\w./-]+\/)?postgres(?:[:@]|$)/u });
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// Each job's steps that run a data-test script with no test database: no TEST_DB_NAME, a DB_CLIENT that is not
// mysql2 or pg (SQLite in memory runs only `npm run test:sqlite`), or no service of that client in the job. A
// workflow that is not valid YAML has its own issue.
function dataTestDatabaseIssues(workflowName, workflowSource = "") {
  let workflow;
  try {
    workflow = loadYaml(String(workflowSource));
  } catch {
    return [];
  }
  const issues = [];
  const workflowEnv = isObject(workflow?.env) ? workflow.env : {};
  for (const [jobId, job] of Object.entries(isObject(workflow?.jobs) ? workflow.jobs : {})) {
    const images = Object.values(isObject(job?.services) ? job.services : {})
      .map((service) => String(isObject(service) ? service.image ?? "" : service ?? ""));
    for (const step of Array.isArray(job?.steps) ? job.steps : []) {
      const scripts = collectNpmScriptReferences(String(step?.run ?? "")).filter((name) => DATA_TEST_SCRIPTS.has(name));
      if (scripts.length < 1) continue;
      const env = { ...workflowEnv, ...(isObject(job.env) ? job.env : {}), ...(isObject(step.env) ? step.env : {}) };
      const client = String(env.DB_CLIENT ?? "").trim();
      const served = /^\$\{\{/u.test(client)
        ? images.some((image) => Object.values(DATABASE_IMAGES).some((pattern) => pattern.test(image)))
        : Object.hasOwn(DATABASE_IMAGES, client) && images.some((image) => DATABASE_IMAGES[client].test(image));
      if (String(env.TEST_DB_NAME ?? "").trim() && served) continue;
      for (const script of new Set(scripts)) {
        issues.push(`${workflowName} job ${jobId} runs \`npm run ${script}\`, whose data tests need a test database, and ` +
          "never skip: give the job a MariaDB or PostgreSQL service, and the step DB_CLIENT (mysql2 or pg, matching the " +
          "service), DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME and TEST_DB_NAME, as verify.yml's verify job does.");
      }
    }
  }
  return issues;
}

function collectNpmScriptReferences(workflowSource = "") {
  return [...String(workflowSource).matchAll(/\bnpm\s+run(?:\s+--if-present)?\s+([A-Za-z0-9:_-]+)/gu)]
    .map((match) => match[1]);
}

// Each test-runner command of a workflow (`jskit test` or a direct `node --test`) with the files it names.
function collectTestRuns(workflowSource = "") {
  return [...String(workflowSource).matchAll(/\b(node\s+--test|jskit\s+test)(?=\s|$)([^\n|>&;]*)/gu)]
    .map((match) => ({
      direct: match[1].startsWith("node"),
      targets: match[2].trim().split(/\s+/u)
        .map((target) => target.replace(/^['"]|['"]$/gu, ""))
        .filter((target) => target && !target.startsWith("-"))
    }));
}

// A test target the shell expands: `*` in its file name only, as `packages/x/test/*.postgres.test.js`.
const GLOB_CHARACTERS = /[*?[\]{}]/u;

// The issue with one test target, or null when it names a file, or a `*` pattern in the file name that matches one.
async function testTargetIssue(workflowName, relativeTarget, { repoRoot, pathExists, listDirectory }) {
  if (!GLOB_CHARACTERS.test(relativeTarget)) {
    return (await pathExists(path.resolve(repoRoot, relativeTarget))) ? null : `${workflowName} runs missing test target "${relativeTarget}".`;
  }
  const directory = path.posix.dirname(relativeTarget);
  const pattern = path.posix.basename(relativeTarget);
  if (GLOB_CHARACTERS.test(directory) || /[?[\]{}]/u.test(pattern)) {
    return `${workflowName} runs test target "${relativeTarget}", a pattern the CI check cannot read; name the files, or use * in the file name only.`;
  }
  const matcher = fileNameMatcher(pattern);
  const names = await listDirectory(path.resolve(repoRoot, directory));
  return names.some((name) => matcher.test(name)) ? null : `${workflowName} runs test target "${relativeTarget}", which matches no file.`;
}

// A file name pattern with `*` only: the pattern has no ?, [ ] or { }, so only the other regular-expression characters
// need escaping.
function fileNameMatcher(pattern) {
  const parts = pattern.split("*").map((part) => part.replace(/[.+^$()|\\]/gu, "\\$&"));
  return new RegExp(`^${parts.join("[^/]*")}$`, "u");
}

// The files a readable test target names: itself, or the files its `*` matches.
async function targetFiles(relativeTarget, { repoRoot, listDirectory }) {
  if (!GLOB_CHARACTERS.test(relativeTarget)) {
    return [path.posix.normalize(relativeTarget)];
  }
  const directory = path.posix.normalize(path.posix.dirname(relativeTarget));
  const matcher = fileNameMatcher(path.posix.basename(relativeTarget));
  return (await listDirectory(path.resolve(repoRoot, directory)))
    .filter((name) => matcher.test(name))
    .map((name) => path.posix.join(directory, name));
}

// A workflow's steps, and each job's own lines: it splits at each step and at each job, so a job's own lines never count
// as its previous job's last step.
function workflowSteps(workflowSource = "") {
  return String(workflowSource).split(/^(?=[ \t]*- (?:name|run|uses):| {2}[A-Za-z0-9_-]+:[ \t]*$)/mu);
}

// The tags each `playwright test` command of a workflow selects, with the JSKIT_* switches "1" where it runs (its step's
// env, or its npm script's own `JSKIT_X=1`). `npm run <script>` counts as its script's command when that runs
// `playwright test` (`npm run test:browser` is `playwright test`), with what follows its `--`. A command selects the tags
// its --grep names, or with none, "all".
function collectPlaywrightStepTags(workflowSource = "", scripts = {}) {
  const selections = [];
  for (const step of workflowSteps(workflowSource)) {
    const stepSwitches = [...step.matchAll(/^\s+(JSKIT_[A-Z0-9_]+):\s*["']?1["']?\s*$/gmu)].map((match) => match[1]);
    const commands = [];
    for (const match of step.matchAll(/\bplaywright test(?![\w:-])([^\n]*)/gu)) commands.push({ args: match[1], switches: [] });
    for (const match of step.matchAll(/\bnpm run ([\w:-]+)([^\n]*)/gu)) {
      const script = String(scripts[match[1]] ?? "");
      const run = /\bplaywright test(?![\w:-])(.*)$/u.exec(script);
      if (!run) continue;
      const extra = /(?:^|\s)--(?:\s+(.*))?$/u.exec(match[2])?.[1] ?? "";
      commands.push({ args: `${run[1]} ${extra}`, switches: [...script.matchAll(/\b(JSKIT_[A-Z0-9_]+)=1\b/gu)].map((found) => found[1]) });
    }
    for (const { args, switches } of commands) {
      const grep = /(?:^|\s)(?:--grep|-g)(?:=|\s+)(["']?)(\S+?)\1(?=\s|$)/u.exec(args);
      selections.push({
        tags: grep ? new Set(grep[2].match(/@[a-z0-9-]+/gu) ?? []) : "all",
        switches: new Set([...stepSwitches, ...switches])
      });
    }
  }
  return selections;
}

/** Whether a `playwright test` command's selection runs `tag`'s tests: an opt-in tag's only where its switch is "1". */
function selectsTag({ tags, switches }, tag) {
  return (tags === "all" || tags.has(tag)) && (!Object.hasOwn(OPT_IN_TAGS, tag) || switches.has(OPT_IN_TAGS[tag]));
}

// A test-shaped file: one named as a Node test (`*.test.js`, `*.test.mjs`, a browser test's `*.browser.test.js`) or a
// spec (`*.spec.js`), and a pattern example's test of any runner (`patterns/<name>/example/**`'s `*.test.js`,
// `*.spec.ts`, `*.vitest.js`). Each runs only when some run selects it: test:packages (every workspace's `jskit test`
// files, test:sqlite's and scripts/*.test.mjs), test:postgres or test:browser.
const TEST_ROOTS = Object.freeze(["packages", "tooling", "scripts"]);
const TEST_SHAPED = /\.(?:test\.m?js|spec\.js)$/u;
const PATTERN_EXAMPLE_TEST = /(?:^|\/)patterns\/(?:[^/]+\/)+example\/(?:[^/]+\/)*[^/]+\.(?:test|spec|vitest)\.[cm]?[jt]s$/u;
const isTestShaped = (file) => TEST_SHAPED.test(file) || PATTERN_EXAMPLE_TEST.test(file);

// The test-shaped files no run selects on purpose, each with the reason, by a pattern of its path from the repository.
const UNSELECTED_TEST_FILES = Object.freeze([
  {
    match: /^packages\/[^/]+\/(?:[^/]+\/)*patterns\/(?:[^/]+\/)+example\/tests\/(?:client|e2e)\//u,
    reason: "a pattern example's Vitest and Playwright tests run in the application that copies the pattern, with that " +
      "application's own runners; JSKIT has neither run"
  },
  {
    match: /^packages\/agent-docs\/skills\/jskit\/references\/patterns\//u,
    reason: "npm run agent-docs:build copies each pattern into the jskit skill's references as text for agents; the " +
      "pattern's own copy is the one a run selects"
  }
]);

/**
 * Every test-shaped file under packages/, tooling/ and scripts/ (outside node_modules), from the repository, sorted, and
 * the files test:packages, test:sqlite, test:postgres and test:browser select there, and an issue when test:packages
 * cannot list its files (a workspace test script it cannot read, a glob that matches nothing).
 */
function repositoryTestSelection(repoRoot = REPO_ROOT) {
  const testFiles = globSync(TEST_ROOTS.map((root) => `${root}/**/*.{js,mjs,cjs,ts,mts,cts}`), {
    cwd: repoRoot,
    exclude: (entry) => path.basename(String(entry)) === "node_modules"
  }).map((file) => file.split(path.sep).join("/")).filter(isTestShaped).sort();
  const issues = [];
  let packagesFiles = [];
  try {
    packagesFiles = namedTestGroups(workspaceTestGroups(repoRoot), [], repoRoot).files;
  } catch (error) {
    issues.push(`test:packages cannot list its files, so no test file is known to run: ${error.message}`);
  }
  // test:packages' SQLite and scripts groups run from the repository, where jskit test's listing globs the whole tree
  // twice, so their files come straight from what each group names: scripts/*.test.mjs here, and test:sqlite's files
  // within postgresTestFiles(), which holds them.
  const selectedFiles = new Set([
    ...packagesFiles,
    ...globSync(scriptsTestGroup(repoRoot).args, { cwd: repoRoot }),
    ...postgresTestFiles(repoRoot),
    ...browserTestFiles(repoRoot).map(({ file }) => file)
  ].map((file) => file.split(path.sep).join("/")));
  return { testFiles, selectedFiles, issues };
}

/** Each test-shaped file no run selects and no UNSELECTED_TEST_FILES entry excuses, as an issue naming it. */
function unselectedTestFileIssues({ testFiles = [], selectedFiles = new Set(), issues = [] } = {}, allowlist = UNSELECTED_TEST_FILES) {
  const unselected = testFiles.filter((file) => !selectedFiles.has(file) && !allowlist.some(({ match }) => match.test(file)));
  return [
    ...issues,
    ...unselected.map((file) => `Test file "${file}" is selected by no run (test:packages, test:sqlite, test:postgres or ` +
      "test:browser), so it never runs: name it as its package's `jskit test` script takes it (`test/<name>.test.js`), " +
      "as a Playwright spec `test/<name>.browser.test.js`, or add it to UNSELECTED_TEST_FILES in " +
      "scripts/check-ci-contract.mjs with the reason no run takes it.")
  ];
}

async function collectCiContractIssues({
  packageJson,
  workflows,
  repoRoot = REPO_ROOT,
  pathExists = async (targetPath) => {
    try {
      await access(targetPath);
      return true;
    } catch {
      return false;
    }
  },
  listDirectory = async (directoryPath) => readdir(directoryPath).catch(() => []),
  pickedDataTestFiles = new Set(postgresTestFiles(repoRoot)),
  browserTests = browserTestFiles(repoRoot),
  switchedOtherTests = switchedOtherTestFiles(repoRoot),
  // The workspace packages whose engines.node is checked against the matrix; main() passes every one.
  workspacePackages = [],
  // The test-shaped files and the files the runs select (repositoryTestSelection()); main() passes the repository's.
  testSelection = { testFiles: [], selectedFiles: new Set() }
} = {}) {
  const issues = [];
  const scripts = packageJson?.scripts && typeof packageJson.scripts === "object"
    ? packageJson.scripts
    : {};

  for (const [workflowName, workflowSource] of Object.entries(workflows || {})) {
    const yamlIssue = workflowYamlIssue(workflowName, workflowSource);
    if (yamlIssue) {
      issues.push(yamlIssue);
    }
    for (const scriptName of collectNpmScriptReferences(workflowSource)) {
      if (!Object.hasOwn(scripts, scriptName)) {
        issues.push(`${workflowName} runs missing root package script "${scriptName}".`);
      }
    }
    issues.push(...dataTestDatabaseIssues(workflowName, workflowSource));
    for (const { direct, targets } of collectTestRuns(workflowSource)) {
      if (direct) {
        issues.push(`${workflowName} runs node --test directly; run \`npx jskit test\`, which keeps test files within the machine's test budget.`);
      }
      for (const relativeTarget of targets) {
        const issue = await testTargetIssue(workflowName, relativeTarget, { repoRoot, pathExists, listDirectory });
        if (issue) {
          issues.push(issue);
          continue;
        }
        // A test file a workflow names by hand is a list a new file is left out of, as CI's PostgreSQL job once left
        // out six data tests and its browser job ten browser tests.
        const files = await targetFiles(relativeTarget, { repoRoot, listDirectory });
        if (files.some((file) => pickedDataTestFiles.has(file))) {
          issues.push(
            `${workflowName} runs data test target "${relativeTarget}" by hand; run \`npm run verify\`, ` +
            "`npm run test:sqlite` or `npm run test:postgres`, which pick every data test file themselves, so none is left out."
          );
        } else if (files.some((file) => file.endsWith(".browser.test.js"))) {
          issues.push(
            `${workflowName} runs browser test target "${relativeTarget}" by hand; select its Playwright tag with ` +
            "`npx playwright test --grep @tag`, which picks every browser test file of that group, so none is left out."
          );
        }
      }
    }
  }

  // Every browser test file is a Playwright spec that runs in CI: each of its tags is selected by a `playwright test`
  // command (one with no --grep selects every tag but an opt-in one, which runs only where its switch is "1").
  const playwrightSteps = Object.values(workflows || {}).flatMap((workflowSource) => collectPlaywrightStepTags(workflowSource, scripts));
  for (const { file, runner = "playwright", switches, tags = [] } of browserTests) {
    if (runner !== "playwright") {
      issues.push(`Browser test file "${file}" imports node:test, which no run runs: write it as a Playwright spec on ` +
        "tooling/testUtils/browserTest.mjs, tagged for its CI group.");
    } else if (switches.length > 0) {
      issues.push(`Browser test file "${file}" is a Playwright spec yet compares ${switches.join(" and ")} with "1": a ` +
        "spec runs whenever Playwright selects it, by its tag; remove the switch.");
    } else if (tags.length < 1) {
      issues.push(`Browser test file "${file}" declares no Playwright tag ({ tag: "@group" } on its tests), so no CI ` +
        "step's `--grep @group` selects it.");
    } else {
      const missing = tags.filter((tag) => !playwrightSteps.some((step) => selectsTag(step, tag)));
      if (missing.length > 0) {
        const optIn = OPT_IN_TAGS[missing[0]];
        issues.push(`No CI step runs browser test file "${file}"'s ${missing.join(" and ")} tests: run ` +
          `\`npx playwright test --grep ${missing[0]}\` on a step${optIn ? ` that sets ${optIn}: "1"` : ""}.`);
      }
    }
  }

  // No run sets a JSKIT_* switch for a test: a test a switch turns on runs nowhere (`npm run verify` skips it).
  for (const { file, switches } of switchedOtherTests) {
    issues.push(
      `Test file "${file}" turns a test on with ${switches.map((name) => `${name}: "1"`).join(" and ")}, which no run ` +
      "sets, so no run runs that test: a browser test belongs in a .browser.test.js Playwright spec, which CI selects by its tag."
    );
  }

  // Every test-shaped file runs in some run: a file none selects (a `.spec.js` beside a package's `test/*.test.js`
  // script, a test in a folder no glob reaches) passes every check while testing nothing.
  issues.push(...unselectedTestFileIssues(testSelection));

  const verifyWorkflow = workflows?.["verify.yml"] || workflows?.["verify.yaml"] || "";
  const supportedMajors = collectEngineMajors(packageJson?.engines?.node);
  const matrixMajors = collectMatrixMajors(verifyWorkflow);
  if (supportedMajors.length < 1) {
    issues.push("package.json engines.node must declare supported Node major versions.");
  } else if (!sameNumbers(matrixMajors, supportedMajors)) {
    issues.push(
      `verify workflow Node matrix (${matrixMajors.join(", ") || "none"}) must match engines.node ` +
      `(${supportedMajors.join(", ")}).`
    );
  }
  // Each Node major a workspace package says it supports is one CI verifies.
  for (const { directory, engines } of workspacePackages) {
    const range = engines?.node;
    const unverified = namedEngineMajors(range).filter((major) => !matrixMajors.includes(major));
    if (range && unverified.length > 0) {
      issues.push(
        `${directory}'s engines.node (${range}) names Node ${unverified.join(" and ")}, which the verify workflow's Node ` +
        `matrix (${matrixMajors.join(", ") || "none"}) never runs: drop it from engines.node, or add it to the matrix and the root engines.node.`
      );
    }
  }
  if (!/\bnpm_config_engine_strict:\s*["']?true["']?\s*$/mu.test(verifyWorkflow)) {
    issues.push("verify workflow must enable npm_config_engine_strict.");
  }
  // A new commit on the same pull request supersedes its running verification. A run on main always finishes, so main's
  // history shows a verdict for every pushed commit.
  const concurrency = /^concurrency:[ \t]*\n((?:[ \t]+\S.*(?:\n|$))+)/mu.exec(verifyWorkflow)?.[1] || "";
  if (!/^\s*group:.*\bgithub\.ref\b/mu.test(concurrency) ||
    !/^\s*cancel-in-progress:\s*\$\{\{\s*github\.event_name\s*==\s*'pull_request'\s*\}\}\s*$/mu.test(concurrency)) {
    issues.push("verify workflow must cancel only a pull request's superseded run, so a run on main always finishes: " +
      "a top-level concurrency group on github.ref with cancel-in-progress: ${{ github.event_name == 'pull_request' }}.");
  }

  return issues;
}

async function loadWorkflows() {
  const workflowNames = (await readdir(WORKFLOW_ROOT))
    .filter((fileName) => /\.ya?ml$/u.test(fileName))
    .sort();
  return Object.fromEntries(await Promise.all(workflowNames.map(async (workflowName) => [
    workflowName,
    await readFile(path.join(WORKFLOW_ROOT, workflowName), "utf8")
  ])));
}

async function main() {
  const packageJson = JSON.parse(await readFile(path.join(REPO_ROOT, "package.json"), "utf8"));
  const workflows = await loadWorkflows();
  const issues = await collectCiContractIssues({ packageJson, workflows, workspacePackages: workspacePackageEngines(),
    testSelection: repositoryTestSelection() });
  if (issues.length > 0) {
    throw new Error(`CI contract verification failed:\n- ${issues.join("\n- ")}`);
  }
  process.stdout.write(`Verified ${Object.keys(workflows).length} CI workflows against current package scripts, tests, and runtimes.\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  await main();
}

export {
  collectCiContractIssues,
  collectEngineMajors,
  collectMatrixMajors,
  collectTestRuns,
  collectNpmScriptReferences,
  main,
  repositoryTestSelection,
  unselectedTestFileIssues,
  workspacePackageEngines
};
