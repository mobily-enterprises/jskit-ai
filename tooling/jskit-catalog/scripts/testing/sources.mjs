import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileExists } from "../files.mjs";
import { formatSkipped, lintSkipped } from "../lint-ignores.mjs";
import { defaultTestFiles, findTestFiles, missedTestFiles } from "./command.mjs";
import { excusedWait, parameterAt, scanSource } from "./sources-scan.mjs";

// The test-source part of plain `jskit check`: what an app's tests, test scripts, CI workflows and Vite config hold that
// makes a run slow, fragile or unsafe, each found by its shape:
// - test/fixed-sleep: a test file waits a fixed time instead of for its condition: a number of milliseconds, or a
//   delay computed from numbers, the file's constants, variables or objects' values (`SETTLE_MS * 2`,
//   `timings.settle`); an own wait()'s only when it comes to a number. A delay that comes to 0 yields a turn, a
//   string is none, and a parameter of a function around the wait is a helper's, whose callers' waits are read. A
//   timer racing another wait in
//   `Promise.race([...])` bounds that wait, and a wait in a loop that re-reads its condition each round is a poll's
//   interval: neither is reported (sources-scan.mjs). The fixed waits a test needs, a window that proves nothing
//   happens (no second read within it) or the latency a stand-in simulates, say so on the line before:
//   `// jskit-test: fixed-wait - <what the window proves, or the latency the stand-in simulates>`; a marker without a
//   reason is a finding itself.
// - test/fixed-database-name: a test script, Playwright or Vitest config, or test source names the test database
//   itself, so two runs (two sessions, two checkouts) share it and wipe each other's rows. The run's test-only env file
//   or its host names it, `jskit test --databases` gives each file its own copy, and browserTestConfig()'s prepare module
//   derives each browser worker's. A name in a thrown error's message text names no database.
// - test/test-database-is-app-database: a CI workflow gives TEST_DB_NAME or BROWSER_TEST_DB_NAME the value of its DB_NAME.
// - test/data-test-skip: a data test skips by its own reading of the environment: a `skip:` (or `{ skip }`) whose value
//   reads process.env, directly or through a name of the file declared from it, in a file that uses the run's test
//   database (it reads TEST_DB_NAME from the environment or uses @jskit-ai/database-runtime/server/testDatabases), or
//   that reads DB_CLIENT or TEST_DB_NAME wherever it is. A string or comment naming TEST_DB_NAME makes no data test. A data test
//   never skips for want of a database: skipUnlessDialect() (@jskit-ai/database-runtime/server/testDatabases) skips it
//   only on a run for another explicit DB_CLIENT and fails it without TEST_DB_NAME. A name imported from another file
//   is not followed.
// - test/script-files: a script gives `jskit test` the files it takes given none anyway (node's default pattern, less
//   the helpers and fixtures it sets apart), so `npm test -- <file>` runs every file and that one. While a tests/ file
//   named as a test is one the pattern leaves out (x.integration.js), which jskit test given no files refuses, the
//   finding names it to rename first. A script that runs some of them, or files the pattern leaves out (x.bench.js),
//   names them for a reason.
// - test/generated-into-src: the app's Vite config writes a generated file (`dts`) into src, which the browser tests'
//   frontend build reads, so a build is never kept for reuse.
// No other comment excuses them. Like the data part, it reads none of what the app's ESLint config ignores outside server
// source (lint-ignores.mjs), such as a vendored copy of old code kept beside the app, and lists what it skipped.

const GUIDE = "https://mobily-enterprises.github.io/jskit-ai/guide/framework/typed-features#test-source-rules";
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "coverage", "test-results", "playwright-report", "blob-report"]);
const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const TEST_NAME = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/u;
const TEST_DIRECTORY = /^(?:tests?)$/u;
const RUNNER_CONFIG = /^(?:playwright|vitest)(?:\.[\w-]+)*\.config\.[cm]?[jt]s$/u;
const VITE_CONFIG = /^vite\.config\.[cm]?[jt]s$/u;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/u;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/u;

const MARKER = /^\s*\/\/\s*jskit-test:\s*fixed-wait\b(.*)$/u;
const MARKER_REASON = /^\s+-\s+\S/u;
const WAIT_FOR_TIMEOUT = /(?:[\w$]+\.)*waitForTimeout\s*\([^)]*\)/u;
// A promise that resolves on a timer, up to the timer's delay: `new Promise((resolve) => setTimeout(resolve, `,
// `new Promise((r) => { setTimeout(() => r(), `, or one that keeps its timer in a name to clear it afterwards,
// `new Promise((resolve) => { const timer = setTimeout(resolve, `.
const PROMISE_SLEEP = new RegExp(
  "\\bnew\\s+Promise\\s*\\(\\s*\\(?\\s*([A-Za-z_$][\\w$]*)\\s*\\)?\\s*=>\\s*\\{?\\s*" +
  "(?:(?:(?:const|let|var)\\s+)?[A-Za-z_$][\\w$]*\\s*=\\s*)?setTimeout\\s*\\(\\s*" +
  "(?:\\1|\\(\\s*\\)\\s*=>\\s*\\{?\\s*\\1\\s*\\(\\s*\\)\\s*;?\\s*\\}?)\\s*,",
  "gu"
);
// After the timer's `)`, the rest of that promise: its executor's `}` and its own `)`.
const PROMISE_SLEEP_END = /\s*;?\s*\}?\s*\)?/uy;
// An awaited setTimeout, sleep, delay or pause, its own or an object's (timers.setTimeout), and wait: its own or node's
// scheduler.wait, up to its delay. Another object's wait is that object's method, such as a fake clock's advance
// (page.wait(60_000)), and an own wait is often a helper that waits for an event (wait("accept", intervene)), so its
// delay counts only when it comes to a number. So does an object's sleep, delay or pause: helpers.sleep(50) waits, while
// computers.sleep(computer) puts a computer to sleep.
const AWAITED_SLEEP = /\bawait\s+((?:[A-Za-z_$][\w$]*\.)?(?:setTimeout|sleep|delay|pause)|(?:scheduler\.)?wait)\s*\(/gu;
const OBJECT_SLEEP = /\.(?:sleep|delay|pause)$/u;
// A delay's parts: a number, a name or an object's value (`timings.settle`), an operator or a bracket.
const DELAY_PART = /\s*(?:(\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)|([A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*)*)|([-+*/%()]))/uy;
// A name a delay reads, not another's property (`timings`, not `settle`, in `timings.settle`).
const DELAY_NAME = /(?<![\w$.])[A-Za-z_$][\w$]*/gu;
// A constant a delay may read (`const SETTLE_MS = 250;`, `const TICK = SETTLE_MS / 5;`), and a variable it may not.
const CONSTANT = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+)/gu;
const VARIABLE = /\b(?:let|var)\s+([A-Za-z_$][\w$]*)/gu;
const QUOTES = "\"'`";

// The options of `jskit test` (node's test runner) that take the next argument as their value.
const VALUE_OPTIONS = new Set([
  "--test-name-pattern", "--test-skip-pattern", "--test-reporter", "--test-reporter-destination", "--test-global-setup",
  "--test-timeout", "--test-shard", "--test-coverage-include", "--test-coverage-exclude", "--test-isolation", "--import",
  "--require", "-r", "--env-file", "--watch-path", "--conditions", "-C", "--experimental-loader", "--loader"
]);
const DATABASE_VARIABLE = "(?:BROWSER_TEST_|TEST_)?DB_NAME";
const STRING_LITERAL = "(?:\"[^\"\\n]+\"|'[^'\\n]+'|`[^`$\\n]+`)";
const ENV_READ = `process\\.env(?:\\.(${DATABASE_VARIABLE})\\b|\\[\\s*["'](${DATABASE_VARIABLE})["']\\s*\\])`;
const LITERAL_FALLBACK = new RegExp(`${ENV_READ}\\s*(?:\\|\\||\\?\\?)\\s*${STRING_LITERAL}`, "u");
const LITERAL_ASSIGNMENT = new RegExp(`${ENV_READ}\\s*=(?!=)\\s*${STRING_LITERAL}`, "u");
const LITERAL_PROPERTY = new RegExp(`(?:^|[\\s{,])["']?(${DATABASE_VARIABLE})["']?\\s*:\\s*${STRING_LITERAL}`, "u");
const SCRIPT_PIN = new RegExp(`^(${DATABASE_VARIABLE})=(.+)$`, "u");
const TEST_SCRIPT_NAME = /(?:^|:)(?:test|e2e|verify)(?::|$)/u;
const TEST_COMMAND = /\bjskit\s+(?:test|migration-history)\b|\bplaywright\s+test\b|\bvitest\b|\bnode\b[^&|;]*\s--test\b/u;
const YAML_PAIR = new RegExp(`^\\s*-?\\s*["']?(${DATABASE_VARIABLE})["']?\\s*:\\s*(.*?)\\s*$`, "u");
const SHELL_PAIR = new RegExp(`(?:^|[\\s"'])(${DATABASE_VARIABLE})=([^\\s"';&|]+)`, "gu");
const REFERS_TO_DB_NAME = /^(?:\$\{\{\s*env\.DB_NAME\s*\}\}|\$\{?DB_NAME\}?)$/u;
const GENERATED_INTO_SRC = /\bdts\s*:\s*(["'`])((?:\.\/)?src\/[^"'`]+)\1/gu;
// What makes a file a data test: it uses the run's test database, reading TEST_DB_NAME from the environment (a member,
// an index or a destructured name) or using JSKIT's test-database helpers. A string naming TEST_DB_NAME, such as a
// binding in sample settings, or a comment, uses no database. The variables that make a skip one wherever it is.
const DATA_TEST = new RegExp([
  String.raw`\bcreatePackageTestKnex\b`,
  String.raw`["'\x60]@jskit-ai\/database-runtime\/server\/testDatabases["'\x60]`,
  String.raw`\.\s*TEST_DB_NAME\b`,
  String.raw`\[\s*(["'\x60])TEST_DB_NAME\1\s*\]`,
  String.raw`\{[^{}]*\bTEST_DB_NAME\b[^{}]*\}\s*=\s*[\w$.]*\benv\b`
].join("|"), "u");
const DATABASE_SKIP_VARIABLE = /\b(?:DB_CLIENT|TEST_DB_NAME)\b/u;
const ENVIRONMENT_READ = /\bprocess\.env\b/u;
// A name declared to a value, the value running on over lines that go on with ?, :, && or ||, up to its `;`.
const DECLARATION = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=(?!=)([^;\n]*(?:\n\s*(?:\?|:|&&|\|\|)[^;\n]*)*)/gu;
// A test option's skip, `skip: <value>`, or its shorthand, `{ skip }`.
const SKIP_OPTION = /(?<![\w$.'"`])skip:(?!:)|(?<=[{,]\s*)skip(?=\s*[,}])/gu;
const SHARED_SKIP = /\bskipUnlessDialect\s*\(/u;
const SKIP_FIX = "a data test never skips for want of a database: use skipUnlessDialect(\"pg\" or \"mysql2\", " +
  "process.env) from @jskit-ai/database-runtime/server/testDatabases, which skips it only on a run for another " +
  "explicit DB_CLIENT and fails it without TEST_DB_NAME.";

const DATABASE_FIX = "the run's test-only env file or the host names the database, `jskit test --databases` gives each " +
  "test file its own copy of TEST_DB_NAME, and browserTestConfig()'s prepare module derives each worker's from " +
  "BROWSER_TEST_DB_NAME.";
const MARKER_FORM = "// jskit-test: fixed-wait - <what the window proves, or the latency the stand-in simulates>";
const SLEEP_FIX = "wait for the condition instead: a web-first assertion (await expect(locator).toBeVisible()), " +
  "expect.poll(), the event itself, or a fake clock (mock.timers, vi.useFakeTimers(), page.clock). A window that proves " +
  `nothing happens, or the latency a stand-in simulates, says so on the line before: ${MARKER_FORM}.`;
// A database name in a thrown error's message text, `throw new Error(\`DB_NAME (${process.env.DB_NAME || "unset"}) ...\`)`.
const IN_THROWN_MESSAGE = /\bthrow\s+new\s+[A-Za-z_$][\w$.]*\s*\(\s*`(?:[^`\\]|\\.)*\$\{[^`}]*$/u;

/** Every file of the app outside dependencies, builds, test output and dot-directories, relative and POSIX. */
async function listFiles(root, relative = "") {
  const files = [];
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
    const file = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!entry.name.startsWith(".") && !SKIPPED_DIRECTORIES.has(entry.name)) files.push(...await listFiles(root, file));
    } else if (entry.isFile()) {
      files.push(file);
    }
  }
  return files;
}

async function listWorkflows(root) {
  const directory = path.join(root, ".github", "workflows");
  if (!(await fileExists(directory))) return [];
  const entries = await readdir(directory, { withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => `.github/workflows/${entry.name}`)
    .filter((file) => WORKFLOW.test(file));
}

const isTestFile = (file) => SOURCE_FILE.test(file) &&
  (TEST_NAME.test(file) || file.split("/").slice(0, -1).some((part) => TEST_DIRECTORY.test(part)));

const asNumber = (literal) => Number(String(literal).replace(/_/gu, ""));

/** What arithmetic parts (numbers, operators and brackets) come to, or null for parts that are not arithmetic. */
function arithmetic(parts) {
  let at = 0;
  const factor = () => {
    const part = parts[at++];
    if (part === "-" || part === "+") {
      const value = factor();
      return part === "-" ? -value : value;
    }
    if (part !== "(") return typeof part === "number" ? part : NaN;
    const value = sum();
    return parts[at++] === ")" ? value : NaN;
  };
  const product = () => {
    let value = factor();
    while (["*", "/", "%"].includes(parts[at])) {
      const operator = parts[at++];
      const right = factor();
      value = operator === "*" ? value * right : operator === "/" ? value / right : value % right;
    }
    return value;
  };
  const sum = () => {
    let value = product();
    while (parts[at] === "+" || parts[at] === "-") value = parts[at++] === "+" ? value + product() : value - product();
    return value;
  };
  const value = sum();
  return at === parts.length && Number.isFinite(value) ? value : null;
}

/** The number a delay comes to, its names read from `constants`; null for one that reads anything else. */
function delayValue(expression, constants) {
  const parts = [];
  let at = 0;
  for (;;) {
    DELAY_PART.lastIndex = at;
    const part = DELAY_PART.exec(expression);
    if (!part) break;
    at = DELAY_PART.lastIndex;
    if (part[2] && !constants.has(part[2])) return null;
    parts.push(part[1] ? asNumber(part[1]) : part[2] ? constants.get(part[2]) : part[3]);
  }
  return expression.slice(at).trim() ? null : arithmetic(parts);
}

/**
 * The file's constants a delay may read, each a number: a name declared with const (never let or var, and always to
 * the same value) to arithmetic of numbers and such constants.
 */
function numericConstants(text) {
  const declared = new Map();
  const variable = new Set([...text.matchAll(VARIABLE)].map((match) => match[1]));
  for (const [, name, value] of text.matchAll(CONSTANT)) {
    if (declared.has(name) && declared.get(name) !== value.trim()) variable.add(name);
    declared.set(name, value.trim());
  }
  const constants = new Map();
  for (let found = true; found;) {
    found = false;
    for (const [name, value] of declared) {
      const number = constants.has(name) || variable.has(name) ? null : delayValue(value, constants);
      if (number !== null) constants.set(name, number);
      found ||= number !== null;
    }
  }
  return constants;
}

/**
 * The first argument of the call whose `(` ends at `at`, to its `,` or `)` at its own depth, where it starts, and where
 * the call ends: past its `)`, or at the line's end when it goes on to the next line; null when the argument does.
 */
function callArgument(line, at) {
  const start = at + line.slice(at).search(/\S|$/u);
  let depth = 0;
  let delayEnd = -1;
  for (let index = start; index < line.length; index += 1) {
    const char = line[index];
    if (QUOTES.includes(char)) {
      index += 1;
      while (index < line.length && line[index] !== char) index += line[index] === "\\" ? 2 : 1;
    } else if ("([{".includes(char)) {
      depth += 1;
    } else if (")]}".includes(char) && depth > 0) {
      depth -= 1;
    } else if (depth === 0 && (char === "," || char === ")")) {
      delayEnd = delayEnd < 0 ? index : delayEnd;
      if (char === ")") return { delay: line.slice(start, delayEnd).trim(), start, end: index + 1, closed: true };
    }
  }
  return delayEnd < 0 ? null : { delay: line.slice(start, delayEnd).trim(), start, end: line.length, closed: false };
}

/**
 * The timed waits a line makes, in order: each as written, where it starts, and its delay's code and where that
 * starts (a page.waitForTimeout(…) has none to read: any is a fixed wait). A call with no delay waits for no time.
 */
function timedWaits(line) {
  const waits = [];
  const waitForTimeout = line.match(WAIT_FOR_TIMEOUT);
  if (waitForTimeout) waits.push({ wait: waitForTimeout[0], column: waitForTimeout.index });
  for (const pattern of [PROMISE_SLEEP, AWAITED_SLEEP]) {
    for (const match of line.matchAll(pattern)) {
      const call = callArgument(line, match.index + match[0].length);
      if (!call?.delay) continue;
      PROMISE_SLEEP_END.lastIndex = call.end;
      const end = pattern === PROMISE_SLEEP && call.closed ? call.end + PROMISE_SLEEP_END.exec(line)[0].length : call.end;
      waits.push({ wait: line.slice(match.index, end).trimEnd(), column: match.index, delay: call.delay, delayColumn: call.start,
        numberOnly: pattern === AWAITED_SLEEP && (match[1] === "wait" || OBJECT_SLEEP.test(match[1])) });
    }
  }
  return waits.sort((left, right) => left.column - right.column);
}

function checkFixedWaits(file, text, report) {
  const lines = text.split("\n");
  let tokens;
  let constants;
  let offset = 0;
  // A string is never a delay, and a delay that reads a parameter of a function around it is a helper's own, whatever a
  // constant of that name holds elsewhere in the file. Any other that comes to a number waits that long (0 for no
  // time), and one that reads anything else, such as a variable, a call or an object's value, waits a fixed time,
  // except an own wait()'s.
  const fixed = (wait, lineStart) => {
    if (wait.delay === undefined) return true;
    if (QUOTES.includes(wait.delay[0])) return false;
    const names = [...wait.delay.matchAll(DELAY_NAME)].map(([name]) => name);
    if (names.length > 0) {
      tokens = tokens === undefined ? scanSource(text) : tokens;
      if (names.some((name) => parameterAt(text, lineStart + wait.delayColumn, name, tokens))) return false;
    }
    constants ??= numericConstants(text);
    const value = delayValue(wait.delay, constants);
    return value === null ? !wait.numberOnly : value > 0;
  };
  lines.forEach((line, index) => {
    const lineStart = offset;
    offset += line.length + 1;
    if (COMMENT_LINE.test(line)) return;
    const waits = timedWaits(line).filter((wait) => fixed(wait, lineStart));
    if (waits.length < 1) return;
    tokens = tokens === undefined ? scanSource(text) : tokens;
    const found = waits.find((wait) => !excusedWait(text, lineStart + wait.column, tokens));
    if (!found) return;
    const marker = index > 0 ? lines[index - 1].match(MARKER) : null;
    if (!marker) {
      report({ file, line: index + 1, rule: "test/fixed-sleep", message: `waits a fixed time (${found.wait}); ${SLEEP_FIX}` });
    } else if (!MARKER_REASON.test(marker[1])) {
      report({ file, line: index, rule: "test/fixed-sleep",
        message: "has a jskit-test: fixed-wait marker without a reason; write after it what the window proves, or the " +
          `latency the stand-in simulates (${MARKER_FORM}), or wait for the condition instead.` });
    }
  });
}

function checkDatabaseNames(file, lines, { configFile }, report) {
  lines.forEach((line, index) => {
    if (COMMENT_LINE.test(line)) return;
    const match = line.match(LITERAL_FALLBACK) || line.match(LITERAL_ASSIGNMENT) || (configFile && line.match(LITERAL_PROPERTY));
    if (!match || IN_THROWN_MESSAGE.test(line.slice(0, match.index))) return;
    report({ file, line: index + 1, rule: "test/fixed-database-name",
      message: `names the test database itself (${match[0].replace(/^[\s{,]+/u, "")}); drop the name and read the variable ` +
        `as the run gives it: ${DATABASE_FIX}` });
  });
}

/** The value of an option that starts at `at`, to its `,`, `}` or `)` at its own depth or the line's end. */
function optionValue(line, at) {
  let depth = 0;
  for (let index = at; index < line.length; index += 1) {
    const char = line[index];
    if (QUOTES.includes(char)) {
      index += 1;
      while (index < line.length && line[index] !== char) index += line[index] === "\\" ? 2 : 1;
    } else if ("([{".includes(char)) {
      depth += 1;
    } else if (")]}".includes(char) || char === ",") {
      if (depth === 0) return line.slice(at, index).trim();
      if (char !== ",") depth -= 1;
    }
  }
  return line.slice(at).trim();
}

function checkDataTestSkips(file, text, report) {
  const dataTest = DATA_TEST.test(text);
  // The file's names declared from the environment, each with whether it reads a database variable.
  const environmentNames = new Map();
  for (const [, name, value] of text.matchAll(DECLARATION)) {
    if (ENVIRONMENT_READ.test(value) && !SHARED_SKIP.test(value)) environmentNames.set(name, DATABASE_SKIP_VARIABLE.test(value));
  }
  text.split("\n").forEach((line, index) => {
    if (COMMENT_LINE.test(line)) return;
    for (const match of line.matchAll(SKIP_OPTION)) {
      const shorthand = !match[0].endsWith(":");
      const value = shorthand ? "skip" : optionValue(line, match.index + match[0].length);
      if (!value || SHARED_SKIP.test(value)) continue;
      const names = [...value.matchAll(DELAY_NAME)].map(([name]) => name).filter((name) => environmentNames.has(name));
      const direct = ENVIRONMENT_READ.test(value);
      if (!direct && names.length < 1) continue;
      const database = (direct && DATABASE_SKIP_VARIABLE.test(value)) || names.some((name) => environmentNames.get(name));
      if (!dataTest && !database) continue;
      report({ file, line: index + 1, rule: "test/data-test-skip",
        message: `skips a data test by its own reading of the environment (${shorthand ? "skip" : `skip: ${value}`}); ${SKIP_FIX}` });
    }
  });
}

function lineOf(contents, needle, after = "") {
  const text = String(contents);
  const offset = text.indexOf(needle, after ? Math.max(0, text.indexOf(after)) : 0);
  return offset < 0 ? 1 : text.slice(0, offset).split("\n").length;
}

/** The files and globs a script's `jskit test` commands name, past their options and the options' values. */
function jskitTestFiles(script) {
  const files = [];
  for (const command of String(script).split(/&&|\|\||[;|\n]/u)) {
    const tokens = command.trim().split(/\s+/u).map((token) => token.replace(/^['"(]+|['")]+$/gu, "")).filter(Boolean);
    const at = tokens.findIndex((token, index) => (token === "jskit" || token.endsWith("/jskit")) && tokens[index + 1] === "test");
    if (at < 0) continue;
    for (let index = at + 2; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (VALUE_OPTIONS.has(token)) index += 1;
      else if (!token.startsWith("-") && !token.startsWith("$") && !/^\d*>/u.test(token)) files.push(token);
    }
  }
  return files;
}

/**
 * Whether the files a script names are the ones `jskit test` runs given none: node's default pattern, less the helpers
 * and fixtures it sets apart (defaultTestFiles). A glob or folder that matches no file leaves `jskit test` with the
 * default's files too.
 */
function selectsDefaultFiles(directory, files, defaults) {
  const named = findTestFiles(files, directory);
  const chosen = named.length > 0 ? named : defaults();
  return chosen.length === defaults().length && chosen.every((file, index) => file === defaults()[index]);
}

function checkScripts(root, file, contents, report) {
  let manifest;
  try {
    manifest = JSON.parse(contents);
  } catch {
    return;
  }
  const directory = path.join(root, path.posix.dirname(file));
  let defaultFiles;
  const defaults = () => (defaultFiles ??= defaultTestFiles(directory));
  for (const [name, script] of Object.entries(manifest?.scripts || {})) {
    const line = lineOf(contents, `"${name}"`, '"scripts"');
    const files = jskitTestFiles(script);
    if (files.length > 0 && selectsDefaultFiles(directory, files, defaults)) {
      const run = name === "test" ? "npm test" : `npm run ${name}`;
      // Given no files, jskit test refuses while a tests/ file named as a test is one the pattern leaves out: the list
      // goes once those files are renamed, which the finding says first.
      const missed = missedTestFiles(defaults(), directory);
      report({ file, line, rule: "test/script-files",
        message: missed.length > 0
          ? `${file}'s ${name} script names ${files.join(" ")}, the files \`jskit test\` takes given none, but given none it ` +
            "refuses to run while these test files under tests/ end in no .test.js, so node's default pattern leaves them " +
            `out: ${missed.join(", ")}. Rename each to end in .test.js (a database test: <name>.integration.test.js), then ` +
            `drop ${files.join(" ")}, so \`${run} -- <file>\` runs exactly that file.`
          : `${file}'s ${name} script names ${files.join(" ")}: drop ${files.length > 1 ? "them" : "it"}. \`jskit test\` ` +
            `finds test files by node's default pattern, so \`${run} -- <file>\` runs exactly that file.` });
    }
    if (!TEST_SCRIPT_NAME.test(name) && !TEST_COMMAND.test(String(script))) continue;
    for (const token of String(script).split(/\s+/u).map((part) => part.replace(/^['"(]+|['");]+$/gu, ""))) {
      const pin = token.match(SCRIPT_PIN);
      if (!pin) continue;
      report({ file, line, rule: "test/fixed-database-name", message: `scripts.${name} pins ${pin[1]}=${pin[2]}; drop it: ${DATABASE_FIX}` });
    }
  }
}

const unquoted = (value) => value.replace(/\s+#.*$/u, "").trim().replace(/^(["'])(.*)\1$/u, "$2");

function workflowPairs(lines) {
  const pairs = [];
  lines.forEach((line, index) => {
    const yaml = line.match(YAML_PAIR);
    if (yaml) pairs.push({ name: yaml[1], value: unquoted(yaml[2]), line: index + 1 });
    for (const shell of line.matchAll(SHELL_PAIR)) pairs.push({ name: shell[1], value: shell[2], line: index + 1 });
  });
  return pairs.filter(({ value }) => value);
}

function checkWorkflow(file, lines, report) {
  const pairs = workflowPairs(lines);
  const appDatabases = pairs.filter(({ name }) => name === "DB_NAME").map(({ value }) => value);
  for (const { name, value, line } of pairs) {
    if (name === "DB_NAME" || (!appDatabases.includes(value) && !REFERS_TO_DB_NAME.test(value))) continue;
    const appDatabase = appDatabases.find((database) => !REFERS_TO_DB_NAME.test(database)) || "<DB_NAME>";
    const own = `${appDatabase}_${name === "TEST_DB_NAME" ? "test" : "e2e"}`;
    report({ file, line, rule: "test/test-database-is-app-database",
      message: `${name} is ${value}, the app's DB_NAME in this workflow; give it a name of its own, such as ${own}: a test ` +
        "run replaces its test databases from the snapshot, and JSKIT refuses to run one on DB_NAME." });
  }
}

function checkViteConfig(file, contents, report) {
  for (const match of String(contents).matchAll(GENERATED_INTO_SRC)) {
    const generated = match[2].replace(/^\.\//u, "");
    const outside = generated.replace(/^src\//u, "types/");
    report({ file, line: String(contents).slice(0, match.index).split("\n").length, rule: "test/generated-into-src",
      message: `writes ${generated} into src, which the browser tests' frontend build reads, so that build is never kept ` +
        `for reuse ("not kept for reuse, as src changed while it ran"): set dts: "${outside}", move the file there and ` +
        "its .gitignore line with it." });
  }
}

// What the rules read a file as: a CI workflow, a package manifest's scripts, the root Vite config, a runner config or a
// test file; null for a file they do not read.
function kindOf(file) {
  const name = path.posix.basename(file);
  if (WORKFLOW.test(file)) return "workflow";
  if (name === "package.json") return "scripts";
  if (VITE_CONFIG.test(file)) return "vite";
  if (RUNNER_CONFIG.test(name)) return "runner";
  return isTestFile(file) ? "test" : null;
}

/**
 * @param {{ projectRoot: string }} input
 * @returns {Promise<{ ok: boolean, findings: Array<{ file: string, line: number, rule: string, message: string }>,
 *   files: number, skipped: string[] }>} `skipped` the paths left out as the app's ESLint config ignores them.
 */
async function checkTestSources({ projectRoot }) {
  const root = path.resolve(projectRoot);
  const findings = [];
  const report = (finding) => findings.push(finding);
  const candidates = [...await listFiles(root), ...await listWorkflows(root)].filter(kindOf);
  const { skipped, paths } = await lintSkipped(root, candidates);
  let testFiles = 0;
  for (const file of candidates.filter((candidate) => !skipped.has(candidate))) {
    const text = await readFile(path.join(root, file), "utf8");
    const kind = kindOf(file);
    if (kind === "workflow") {
      checkWorkflow(file, text.split("\n"), report);
    } else if (kind === "scripts") {
      checkScripts(root, file, text, report);
    } else if (kind === "vite") {
      checkViteConfig(file, text, report);
    } else if (kind === "runner") {
      checkDatabaseNames(file, text.split("\n"), { configFile: true }, report);
    } else {
      testFiles += 1;
      checkFixedWaits(file, text, report);
      checkDatabaseNames(file, text.split("\n"), { configFile: false }, report);
      checkDataTestSkips(file, text, report);
    }
  }
  findings.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line);
  return { ok: findings.length < 1, findings, files: testFiles, skipped: paths };
}

function formatTestSourcesReport(result) {
  const lines = result.findings.flatMap(({ file, line, rule, message }) => [`${file}:${line}  ${rule}  ${message}`, `  ${GUIDE}`]);
  lines.push(...formatSkipped(result.skipped));
  lines.push(result.ok
    ? "JSKIT test sources: no fixed waits, pinned test database names or generated files in src " +
      `(${result.files} test file(s) read).`
    : `JSKIT test sources: ${result.findings.length} error(s). Tests wait for conditions, never for time, and leave the ` +
      "test databases to the run; the app's generated files stay out of src.");
  return lines.join("\n");
}

export { checkTestSources, formatTestSourcesReport };
