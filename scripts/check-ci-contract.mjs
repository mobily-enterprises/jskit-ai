import { access, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { load as loadYaml } from "js-yaml";
import { browserTestFiles, switchedOtherTestFiles } from "./test-browser.mjs";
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

// The JSKIT_* switches each step that runs `npm run test:browser:node` sets to "1" on itself, one set per step.
function collectBrowserStepSwitches(workflowSource = "") {
  return workflowSteps(workflowSource)
    .filter((step) => /\bnpm run test:browser:node\b/u.test(step))
    .map((step) => new Set([...step.matchAll(/^\s+(JSKIT_[A-Z0-9_]+):\s*["']?1["']?\s*$/gmu)].map((match) => match[1])));
}

// The Playwright tags each `playwright test` command of a workflow selects with --grep, or "all" for one with no --grep
// (`npm run test:browser` is `playwright test`).
function collectPlaywrightStepTags(workflowSource = "") {
  return [...String(workflowSource).matchAll(/\b(?:playwright test|npm run test:browser)(?![\w:-])([^\n]*)/gu)].map((match) => {
    const grep = /(?:^|\s)(?:--grep|-g)(?:=|\s+)(["']?)(\S+?)\1(?=\s|$)/u.exec(match[1]);
    return grep ? new Set(grep[2].match(/@[a-z0-9-]+/gu) ?? []) : "all";
  });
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
  switchedOtherTests = switchedOtherTestFiles(repoRoot)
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
            "`npx playwright test --grep @tag` (or set a node:test file's JSKIT_* switch to \"1\" on a step that runs " +
            "`npm run test:browser:node`), which picks every browser test file of that group, so none is left out."
          );
        }
      }
    }
  }

  // Every browser test file runs in CI. A Playwright spec's tags are each selected by a `playwright test` command (one
  // with no --grep selects every tag); a node:test file's switches are all set by a step that runs
  // `npm run test:browser:node`.
  const browserSteps = Object.values(workflows || {}).flatMap((workflowSource) => collectBrowserStepSwitches(workflowSource));
  const playwrightSteps = Object.values(workflows || {}).flatMap((workflowSource) => collectPlaywrightStepTags(workflowSource));
  for (const { file, runner = "node", switches, tags = [] } of browserTests) {
    if (runner === "playwright") {
      if (switches.length > 0) {
        issues.push(`Browser test file "${file}" is a Playwright spec yet compares ${switches.join(" and ")} with "1": a ` +
          "spec runs whenever Playwright selects it, by its tag; remove the switch.");
      } else if (tags.length < 1) {
        issues.push(`Browser test file "${file}" declares no Playwright tag ({ tag: "@group" } on its tests), so no CI ` +
          "step's `--grep @group` selects it.");
      } else {
        const missing = tags.filter((tag) => !playwrightSteps.some((step) => step === "all" || step.has(tag)));
        if (missing.length > 0) {
          issues.push(`No CI step runs browser test file "${file}"'s ${missing.join(" and ")} tests: run ` +
            `\`npx playwright test --grep ${missing[0]}\` on a step.`);
        }
      }
    } else if (switches.length < 1) {
      issues.push(`Browser test file "${file}" has no JSKIT_* switch (process.env.JSKIT_X === "1"), so \`npm run test:browser:node\` never picks it.`);
    } else if (!browserSteps.some((step) => switches.every((name) => step.has(name)))) {
      issues.push(
        `No CI step runs browser test file "${file}": set ${switches.map((name) => `${name}: "1"`).join(" and ")} ` +
        "on a step that runs `npm run test:browser:node`."
      );
    }
  }

  // Only `npm run test:browser:node` sets the JSKIT_* switches, and it picks browser test files only: a test a switch turns on
  // in any other file runs nowhere (`npm run verify` skips it).
  for (const { file, switches } of switchedOtherTests) {
    issues.push(
      `Test file "${file}" turns a test on with ${switches.map((name) => `${name}: "1"`).join(" and ")}, but it is not a ` +
      "browser test file, and `npm run test:browser:node` picks only *.browser.test.js files, so no run runs that test: move it " +
      "into a .browser.test.js file."
    );
  }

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
  const issues = await collectCiContractIssues({ packageJson, workflows });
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
  main
};
