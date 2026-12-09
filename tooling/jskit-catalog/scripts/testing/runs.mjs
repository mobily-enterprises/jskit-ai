import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileExists, toPosixPath } from "../files.mjs";
import { BOUNDS_FILE, boundEntries, unexplainedBounds } from "./time-report.mjs";

// The test-run part of plain `jskit check`: every test run uses the machine's test budget, so a suite neither runs one
// file at a time nor overwhelms the machine. A package script runs node's test runner through `jskit test`, passes no
// fixed worker count, and the configs its scripts use set their workers from the budget: Vitest's from
// testConcurrency(), Playwright's from browserTestWorkers(), half of it, since each worker drives a browser and often
// its own app server, about two threads (browserTestConfig() does that itself).
// The one exception is a test file's own first line, `// jskit-test: alone - <reason>`, which `jskit test` honours.
// A Playwright config those scripts use bounds its whole run (globalTimeout) and, when it starts the app (webServer),
// does so through browserTestConfig(): the production build, and a server, port and database for each worker.
// An app's server/lib/loggerOptions.js (the foundation patterns') takes its level from LOG_LEVEL, which `jskit test` and
// the browser test servers set to warn, so a test server does not log every request.
// The app's test-time-bounds.json names only files that exist (a renamed or removed file's bound bounds nothing), and
// its measured exceptions only shrink without a stated reason: a bound added or raised since the base it is compared
// with (baseBounds) carries its `reason`.

const GUIDE = "https://mobily-enterprises.github.io/jskit-ai/guide/framework/typed-features#test-files-run-in-parallel";
const BUDGET_MODULE = "@jskit-ai/jskit-catalog/test-budget";
const BROWSER_TESTS_MODULE = "@jskit-ai/jskit-catalog/browser-tests";
const BROWSER_TEST_TIMES_REPORTER = "@jskit-ai/jskit-catalog/browser-test-times";
// `npm run develop`, `npm run dev[:surface]`, `node ./bin/develop.js`, `vite` and `vite dev`/`vite serve`: not
// `vite build` or `vite preview`.
const DEVELOPMENT_SERVER = /\bnpm\s+run\s+(?:develop|dev(?::[\w-]+)?)(?:\s|$)|\bbin\/develop\.js\b|(?:^|[\s/])vite(?:\s+(?:dev|serve)\b|\s+-|\s*$)/u;
const PINNED_BUDGET = /^(?:V64_TEST_CONCURRENCY|PLAYWRIGHT_WORKERS)=/u;
const CONFIG_EXTENSIONS = Object.freeze(["ts", "mts", "cts", "js", "mjs", "cjs"]);
const SCRIPT_FILE = /\.(?:[cm]?[jt]s|jsx|tsx)$/u;
const FIXED_PLAYWRIGHT_WORKERS = /^(?:--workers(?:=.*)?|-j.*)$/u;
const LOGGER_OPTIONS = "server/lib/loggerOptions.js";
const FIXED_VITEST_WORKERS = /^--(?:max-?[wW]orkers|min-?[wW]orkers|no-file-?[pP]arallelism|file-?[pP]arallelism)(?:=.*)?$/u;

function commandsOf(script) {
  return String(script || "")
    .split(/&&|\|\||[;|\n]/u)
    .map((command) => command.trim().split(/\s+/u).map((token) => token.replace(/^['"(]+|['")]+$/gu, "")).filter(Boolean))
    .filter((tokens) => tokens.length > 0);
}

const isProgram = (token, name) => token === name || token.endsWith(`/${name}`);

// node's own options come before its script; --test among them runs the test runner.
function runsNodeTest(tokens) {
  return tokens.some((token, index) => {
    if (!isProgram(token, "node")) return false;
    for (const option of tokens.slice(index + 1)) {
      if (option === "--test") return true;
      if (SCRIPT_FILE.test(option)) return false;
    }
    return false;
  });
}

function runnerArguments(tokens, runner) {
  const index = tokens.findIndex((token, position) => isProgram(token, runner) &&
    (runner !== "playwright" || tokens[position + 1] === "test"));
  return index < 0 ? null : tokens.slice(index + 1);
}

function configOption(args) {
  const index = args.findIndex((token) => token === "--config" || token === "-c" || token.startsWith("--config="));
  if (index < 0) return "";
  return args[index].startsWith("--config=") ? args[index].slice("--config=".length) : args[index + 1] || "";
}

function lineOf(contents, needle, after = "") {
  const text = String(contents);
  const offset = text.indexOf(needle, after ? Math.max(0, text.indexOf(after)) : 0);
  return offset < 0 ? 1 : text.slice(0, offset).split("\n").length;
}

async function findConfig(directory, explicit, names) {
  if (explicit) return path.resolve(directory, explicit);
  for (const name of names) {
    for (const extension of CONFIG_EXTENSIONS) {
      const candidate = path.join(directory, `${name}.config.${extension}`);
      if (await fileExists(candidate)) return candidate;
    }
  }
  return "";
}

const RUNNERS = Object.freeze({
  playwright: {
    rule: "test/playwright-workers",
    configNames: ["playwright"],
    setting: "workers",
    budget: { module: BROWSER_TESTS_MODULE, call: "browserTestWorkers" },
    fixedArgument: FIXED_PLAYWRIGHT_WORKERS
  },
  vitest: {
    rule: "test/vitest-workers",
    configNames: ["vitest", "vite"],
    setting: "maxWorkers",
    budget: { module: BUDGET_MODULE, call: "testConcurrency" },
    fixedArgument: FIXED_VITEST_WORKERS
  }
});

// The browser-test harness: one production-build server, port and database per Playwright worker, its workers from the
// budget and a globalTimeout.
const usesBrowserHarness = (source) => source.includes(BROWSER_TESTS_MODULE) && /\bbrowserTestConfig\s*\(/u.test(source);

// A webServer command that runs the development server instead of the production build.
function developmentServerCommand(source) {
  for (const [, , command] of String(source).matchAll(/\bcommand\s*:\s*(["'`])(.*?)\1/gu)) {
    if (DEVELOPMENT_SERVER.test(command)) return command;
  }
  return "";
}

// A Playwright config tests the production build, gives each worker its own server and data, and bounds the whole run.
// What browserTestConfig() gives a config that keeps JSKIT's time reporter: its reporters, which hold each test to its
// budget, and its global teardowns, which say when a command line's --reporter left that reporter out.
const TIME_REPORTER_PARTS = [
  { key: "reporter", kept: /(?:\.reporter\b|@jskit-ai\/jskit-catalog\/browser-test-times|browser-test-times\.mjs)/u,
    message: "the config's own reporter replaces browserTestConfig()'s, so no browser test is held to its time budget: keep " +
      `JSKIT's beside yours, reporter: [...harness.reporter, ["./yours.mjs"]] or [["list"], ["${BROWSER_TEST_TIMES_REPORTER}"]], ` +
      "in every case the config chooses between." },
  // The harness's teardowns spread into an array, or the array itself (alone, or concatenated), never nested in another.
  { key: "globalTeardown",
    kept: /(?:\.\.\.\s*[\w$.()]*\.globalTeardown\b|^\s*[\w$.()]*\.globalTeardown\b|concat\(\s*[\w$.()]*\.globalTeardown\b|browser-test-teardown(?:\.mjs)?)/u,
    message: "the config's own globalTeardown replaces browserTestConfig()'s, which says when a run's --reporter left JSKIT's " +
      "time reporter out: keep it beside yours, globalTeardown: [...harness.globalTeardown, \"./yours.mjs\"]." }
];

/** `source` with its comments and import statements blanked, each line where it was, its strings left as they are. */
function codeOf(source) {
  let code = "";
  for (let index = 0; index < source.length;) {
    const [char, next] = [source[index], source[index + 1]];
    let end = index + 1;
    if (char === "/" && (next === "/" || next === "*")) {
      const close = next === "/" ? source.indexOf("\n", index) : source.indexOf("*/", index + 2) + 2;
      end = close < (next === "/" ? 0 : 2) ? source.length : close;
      code += source.slice(index, end).replace(/[^\n]/gu, " ");
    } else {
      if (char === "\"" || char === "'" || char === "`") {
        while (end < source.length && source[end] !== char) end += source[end] === "\\" ? 2 : 1;
        end += 1;
      }
      code += source.slice(index, end);
    }
    index = end;
  }
  return code.replace(/^\s*import\b[^;]*?(?:from\s*)?(["'])[^"'\n]*\1\s*;?/gmsu, (statement) => statement.replace(/[^\n]/gu, " "));
}

/** The expression that starts at `start` in `code`: up to a comma, closing bracket or semicolon outside brackets. */
function expressionAt(code, start) {
  let depth = 0;
  for (let index = start; index < code.length; index += 1) {
    const char = code[index];
    if (char === "\"" || char === "'" || char === "`") {
      for (index += 1; index < code.length && code[index] !== char; index += code[index] === "\\" ? 2 : 1);
    } else if ("([{".includes(char)) {
      depth += 1;
    } else if (")]}".includes(char)) {
      if (depth === 0) return code.slice(start, index);
      depth -= 1;
    } else if (depth === 0 && (char === "," || char === ";")) {
      return code.slice(start, index);
    }
  }
  return code.slice(start);
}

/**
 * The cases an expression chooses between: each branch of a conditional and each side of `||` or `??`, outside brackets
 * and strings, recursively; the expression itself when it chooses none.
 */
function casesOf(expression) {
  let depth = 0;
  let question = -1;
  let nested = 0;
  let sideStart = 0;
  const sides = [];
  for (let index = 0; index < expression.length; index += 1) {
    const [char, next] = [expression[index], expression[index + 1]];
    if (char === "\"" || char === "'" || char === "`") {
      for (index += 1; index < expression.length && expression[index] !== char; index += expression[index] === "\\" ? 2 : 1);
    } else if ("([{".includes(char)) {
      depth += 1;
    } else if (")]}".includes(char)) {
      depth -= 1;
    } else if (depth === 0 && ((char === "|" && next === "|") || (char === "?" && next === "?"))) {
      if (question < 0) {
        sides.push(expression.slice(sideStart, index));
        sideStart = index + 2;
      }
      index += 1;
    } else if (depth === 0 && char === "?" && next !== ".") {
      if (question < 0) question = index;
      else nested += 1;
    } else if (depth === 0 && char === ":" && question >= 0) {
      if (nested > 0) nested -= 1;
      else return [...casesOf(expression.slice(question + 1, index)), ...casesOf(expression.slice(index + 1))];
    }
  }
  return sides.length > 0 ? [...sides, expression.slice(sideStart)].flatMap(casesOf) : [expression];
}

/** Whether the object literal around `at` in `code` is a destructuring pattern: `{ … } =`, not `==` or `=>`. */
function inPattern(code, at) {
  let depth = 0;
  let open = -1;
  for (let index = at; index >= 0; index -= 1) {
    if (")]}".includes(code[index])) depth += 1;
    else if ("([{".includes(code[index])) {
      if (depth === 0) {
        open = index;
        break;
      }
      depth -= 1;
    }
  }
  if (open < 0 || code[open] !== "{") return false;
  // Its closing brace: past every comma and bracket inside it.
  let close = open + 1;
  for (let inside = expressionAt(code, close); code[close + inside.length] === ","; inside = expressionAt(code, close)) {
    close += inside.length + 1;
  }
  close += expressionAt(code, close).length;
  return /^\s*=(?![=>])/u.test(code.slice(close + 1));
}

/**
 * A config built by browserTestConfig() that sets its own reporter or globalTeardown keeps the harness's in every case
 * it chooses between (`[...harness.reporter, …]`, `harness.reporter.concat(…)`, the reporter's package or file path),
 * also as a shorthand property whose value a `const`, `let` or `var` of that name holds; comments and imports do not
 * count. A binding it cannot read (destructured, imported, a parameter) is left alone, as is a destructuring pattern.
 */
function checkTimeReporterKept({ file, source, report }) {
  const code = codeOf(source);
  const lineAt = (offset) => code.slice(0, offset).split("\n").length;
  for (const { key, kept, message } of TIME_REPORTER_PARTS) {
    for (const match of code.matchAll(new RegExp(`[{,]\\s*(${key})\\s*([:,}])`, "gu"))) {
      const at = match.index + match[0].indexOf(key);
      if (inPattern(code, at)) continue;
      let value;
      if (match[2] === ":") {
        value = expressionAt(code, match.index + match[0].length);
      } else {
        const declaration = new RegExp(`\\b(?:const|let|var)\\s+${key}\\s*=`, "u").exec(code);
        if (!declaration) continue;
        value = expressionAt(code, declaration.index + declaration[0].length);
      }
      if (casesOf(value).every((option) => kept.test(option))) continue;
      report({ file, line: lineAt(at), rule: "test/playwright-time-reporter", message });
    }
  }
}

function checkPlaywrightIsolation({ file, source, report }) {
  const harness = `use browserTestConfig() from ${BROWSER_TESTS_MODULE}`;
  const command = developmentServerCommand(source);
  if (command) {
    report({ file, line: lineOf(source, command), rule: "test/playwright-dev-server",
      message: `webServer runs the development server (${command}); ${harness}, which serves the production build.` });
  }
  if (usesBrowserHarness(source)) {
    if (/\bglobalTimeout\s*:\s*0\b/u.test(source)) {
      report({ file, line: lineOf(source, "globalTimeout"), rule: "test/playwright-global-timeout",
        message: "globalTimeout: 0 lets a run go on for hours; keep the harness's bound." });
    }
    checkTimeReporterKept({ file, source, report });
    return;
  }
  if (/\bwebServer\b/u.test(source) && !/\bworkers\s*:\s*1\b/u.test(source)) {
    report({ file, line: lineOf(source, "webServer"), rule: "test/playwright-isolation",
      message: `Playwright workers share one webServer and its database; ${harness}, which gives each worker its own.` });
  }
  if (!/\bglobalTimeout\s*:\s*[1-9]/u.test(source)) {
    report({ file, line: lineOf(source, "globalTimeout"), rule: "test/playwright-global-timeout",
      message: `nothing bounds the whole run; ${harness}, or set a globalTimeout.` });
  }
}

// The app's logger options take their level from LOG_LEVEL.
async function checkLoggerLevel({ root, report }) {
  const file = path.join(root, LOGGER_OPTIONS);
  if (!(await fileExists(file))) return;
  const source = await readFile(file, "utf8");
  if (source.includes("LOG_LEVEL")) return;
  report({ file: LOGGER_OPTIONS, line: lineOf(source, "function buildLoggerOptions"), rule: "test/log-level",
    message: "buildLoggerOptions() takes no level from LOG_LEVEL, so a test server logs every request at info: give its " +
      'options `level: String(runtimeEnv.LOG_LEVEL || "").trim() || "info"` and pass it server.js\'s runtimeEnv; ' +
      "`jskit test` and the browser test servers set LOG_LEVEL=warn." });
}

// A config sets the runner's workers from the budget, and Vitest's never turns file parallelism off.
async function checkRunnerConfig({ root, configPath, directory, runner, report }) {
  const { rule, setting, configNames, budget } = RUNNERS[runner];
  const wanted = `set \`${setting}: ${budget.call}()\` from ${budget.module}`;
  if (!configPath || !(await fileExists(configPath))) {
    const missing = configPath || path.join(directory, `${configNames[0]}.config.*`);
    report({ file: toPosixPath(path.relative(root, missing)), line: 1, rule,
      message: `A script runs ${runner} without this config: add it and ${wanted}.` });
    return;
  }
  const file = toPosixPath(path.relative(root, configPath));
  const source = await readFile(configPath, "utf8");
  if (runner === "playwright" && usesBrowserHarness(source)) {
    // The harness takes its workers from the budget; a config that sets them itself overrides it.
    if (/\bworkers\s*:/u.test(source)) {
      report({ file, line: lineOf(source, "workers:"), rule,
        message: "playwright's workers are set over browserTestConfig()'s; drop them, so the machine's test budget sets them." });
    }
  } else if (!source.includes(budget.module) || !new RegExp(`\\b${setting}\\s*:\\s*${budget.call}\\(\\s*\\)`, "u").test(source)) {
    // A Playwright worker drives a browser, and its own app server where the config starts one: two of the budget.
    const message = runner === "playwright"
      ? "playwright's workers are not browserTestWorkers(): each worker drives a browser, and its own app server where it " +
        `starts one, about two threads, so it takes half the test budget (1 on a managed target); ${wanted}.`
      : `${runner} runs at a fixed or default worker count; ${wanted}.`;
    report({ file, line: lineOf(source, `${setting}:`), rule, message });
  }
  if (runner === "playwright") checkPlaywrightIsolation({ file, source, report });
  if (runner === "vitest" && /\bfileParallelism\s*:\s*false\b/u.test(source)) {
    report({ file, line: lineOf(source, "fileParallelism"), rule,
      message: "Vitest runs one file at a time; remove fileParallelism: false and isolate the files instead." });
  }
}

/**
 * The bounds file as it was where this checkout's work began, which the reason rule compares with: at the merge base of
 * HEAD with the remote's default branch (origin/HEAD, else origin/main), or at HEAD's first parent when HEAD is on that
 * branch (a run on the default branch itself, such as CI's after a merge; HEAD itself when it is the first commit), {}
 * when the file was not there yet; with why, and no base, when Git cannot say (no Git checkout, no such remote branch,
 * a shallow clone without that commit).
 * @returns {{ own: object, where: string } | { why: string }}
 */
function baseBounds(root) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const attempt = (...args) => {
    try {
      return git(...args);
    } catch {
      return "";
    }
  };
  if (!attempt("rev-parse", "--verify", "--quiet", "HEAD")) return { why: "it is not a Git checkout with a commit" };
  const remote = ["origin/HEAD", "origin/main"].find((ref) => attempt("rev-parse", "--verify", "--quiet", `${ref}^{commit}`));
  if (!remote) return { why: "Git has no origin/HEAD or origin/main to compare with" };
  const head = attempt("rev-parse", "HEAD");
  let base = attempt("merge-base", "HEAD", remote);
  let where = `its merge base with ${remote}, ${base.slice(0, 12)}`;
  if (base === head) {
    const parent = attempt("rev-parse", "--verify", "--quiet", "HEAD^1^{commit}");
    if (parent) {
      base = parent;
      where = `HEAD's parent, ${base.slice(0, 12)}`;
    } else if (attempt("rev-parse", "--is-shallow-repository") === "true") {
      return { why: "it is a shallow clone, without HEAD's parent" };
    } else {
      where = `HEAD, ${base.slice(0, 12)}, the first commit`;
    }
  }
  if (!base) return { why: `Git found no merge base of HEAD and ${remote} (a shallow clone has none)` };
  const text = attempt("show", `${base}:./${BOUNDS_FILE}`);
  return { own: text ? JSON.parse(text) : {}, where };
}

/**
 * The bounds file's rules: each entry names a file that exists (test/time-bound-stale), and each bound added or raised
 * since the base carries its reason (test/time-bound-reason). Returns why the bounds were not compared with a base, or
 * "" (no file, or compared).
 */
async function checkTimeBounds({ root, report }) {
  const file = path.join(root, BOUNDS_FILE);
  if (!await fileExists(file)) return "";
  const contents = await readFile(file, "utf8");
  const own = JSON.parse(contents);
  // An entry's line: its title after its file's, its file's, or a suite bound's (the top level's indented by at most two
  // spaces, as the file is written; browser.testMs after "browser").
  const at = (entry) => {
    if (entry.title) return lineOf(contents, JSON.stringify(entry.title), JSON.stringify(entry.file));
    if (entry.file) return lineOf(contents, JSON.stringify(entry.file));
    if (entry.name === "browser.testMs") return lineOf(contents, "\"testMs\"", "\"browser\"");
    const topLevel = new RegExp(`^ {0,2}"${entry.name}"`, "mu").exec(contents);
    return topLevel ? contents.slice(0, topLevel.index).split("\n").length : 1;
  };
  // A browser test's title is what Playwright makes of the spec's code, which only a run knows: `jskit test-bounds
  // record --browser` drops an entry whose test a run of the whole suite did not have. Here, each entry's file exists.
  for (const entry of boundEntries(own).filter((bound) => bound.file)) {
    if (await fileExists(path.join(root, entry.file))) continue;
    report({ file: BOUNDS_FILE, line: at(entry), rule: "test/time-bound-stale",
      message: `${entry.name} bounds ${entry.file}, which does not exist, so it bounds nothing: move the entry to the ` +
        "file's new path, or remove it." });
  }
  const base = baseBounds(root);
  if (base.why) return base.why;
  for (const entry of unexplainedBounds(base.own, own, { exists: (file) => existsSync(path.join(root, file)) })) {
    report({ file: BOUNDS_FILE, line: at(entry), rule: "test/time-bound-reason",
      message: `${entry.name} is ${entry.raised ? "raised" : "added"} since ${base.where}, ` +
        `${entry.keptReason ? "keeping the reason it had" : "without a reason"}: find what got slow and fix it, or, when ` +
        `the work itself needs it, write it as { "ms": ${entry.ms}, "reason": "<why the work needs it, with the ` +
        "measurement>\" }. Lowering or removing a bound needs none." });
  }
  return "";
}

/**
 * @param {{ projectRoot: string, manifests: ReadonlyArray<{ absolutePath: string, contents: string, value: object }> }} input
 */
async function checkTestRuns({ projectRoot, manifests }) {
  const root = path.resolve(projectRoot);
  const findings = [];
  const report = (finding) => findings.push(finding);
  const configs = new Map();
  for (const manifest of manifests) {
    const file = toPosixPath(path.relative(root, manifest.absolutePath)) || "package.json";
    const directory = path.dirname(manifest.absolutePath);
    for (const [name, script] of Object.entries(manifest.value?.scripts || {})) {
      const line = lineOf(manifest.contents, `"${name}"`, '"scripts"');
      const at = (rule, message) => report({ file, line, rule, message: `scripts.${name} ${message}` });
      for (const tokens of commandsOf(script)) {
        if (runsNodeTest(tokens)) at("test/node-test", "runs node --test directly; use `jskit test`, which runs test files in parallel within the machine's test budget.");
        if (tokens.some((token) => /^--test-concurrency(?:=|$)/u.test(token))) {
          at("test/fixed-concurrency", "sets --test-concurrency; drop it, so `jskit test` takes the concurrency from the machine's test budget.");
        }
        const pinned = tokens.find((token) => PINNED_BUDGET.test(token));
        if (pinned) {
          at("test/fixed-concurrency", `pins ${pinned.split("=")[0]}; drop it, so the test runner or the machine sets the budget.`);
        }
        for (const runner of Object.keys(RUNNERS)) {
          const args = runnerArguments(tokens, runner);
          if (!args) continue;
          if (args.some((token) => RUNNERS[runner].fixedArgument.test(token))) {
            at(RUNNERS[runner].rule, `passes ${runner} a fixed worker count; drop it, so the config's ${RUNNERS[runner].budget.call}() sets it.`);
          }
          const configPath = await findConfig(directory, configOption(args), RUNNERS[runner].configNames);
          configs.set(`${runner}\0${configPath || directory}`, { runner, configPath, directory });
        }
      }
    }
  }
  for (const config of configs.values()) await checkRunnerConfig({ root, report, ...config });
  await checkLoggerLevel({ root, report });
  const uncompared = await checkTimeBounds({ root, report });
  findings.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line);
  return { ok: findings.length < 1, findings, manifests: manifests.length, uncompared };
}

function formatTestRunsReport(result) {
  const lines = result.findings.flatMap(({ file, line, rule, message }) => [`${file}:${line}  ${rule}  ${message}`, `  ${GUIDE}`]);
  if (result.uncompared) {
    lines.push(`JSKIT test runs: ${BOUNDS_FILE} was not compared with an earlier version, as ${result.uncompared}, so ` +
      "the bounds it adds or raises were not checked for a reason.");
  }
  lines.push(result.ok
    ? `JSKIT test runs use the machine's test budget in ${result.manifests} manifest(s).`
    : `JSKIT test runs: ${result.findings.length} error(s). Each test run takes its concurrency from the machine's test budget; ` +
      "a file that must run alone says why on its first line (`// jskit-test: alone - <reason>`).");
  return lines.join("\n");
}

export { checkTestRuns, formatTestRunsReport };
