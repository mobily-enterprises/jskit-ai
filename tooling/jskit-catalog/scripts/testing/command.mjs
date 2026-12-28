import { spawn } from "node:child_process";
import { createWriteStream, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { PassThrough, Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { toPosixPath } from "../files.mjs";
import { BUDGET_VARIABLE, testConcurrency } from "./budget.mjs";
import { DATABASES_OPTION, testDatabaseRunFor } from "./databases.mjs";
import { TEST_RUN_PREFIX, removeLeftRunFolders } from "./app-files.mjs";
import { useTestAppEnvironment } from "./environment.mjs";
import { loadReporter } from "./reporters.mjs";
import { networkGuardEnvironment, withoutNetworkGuard } from "./network-guard.mjs";
import { STOPS_VARIABLE, watchFileStops } from "./file-stop.mjs";
import {
  ADVISORY_TIMES,
  checkTestTimes,
  readRecordedTimes,
  readTestTimeBounds,
  recordTestTimes,
  reportTestTimes,
  testTimesOf,
  writeFileStops
} from "./time-report.mjs";

// `jskit test [node options] [files or globs]`: node --test, running test files in parallel within the machine's test
// budget (budget.mjs), the files whose last run took longest first and a file with no recorded time before them all, so
// a long file never starts last and runs on alone. Each run's process is run-files.mjs, node:test's run() of the files
// in that order, since node --test sorts the files it is given by name; it takes node --test's options as node --test
// does, and its other node options reach every test file's process as from node --test. A file that truly must run
// alone says why on its first line, `// jskit-test: alone - <reason>`, and runs after the others, one such file at a
// time. That second run writes a reporter's file destination beside the first run's (`<name>.alone<ext>`) instead of
// over it. With --test-shard=<index>/<total> each run takes only its shard's files, picked by name as node --test picks
// a shard's files, so a shard is the same files on every machine, whatever times each recorded.
// Given files, it takes them less the browser test files among them, and refuses a run of only browser test files; a file
// or glob it is given that matches no file fails the run, naming it, before anything runs.
// Given no files, it takes node's default files less the helpers and fixtures under a support/ or fixtures/ folder or
// src/test/ and the browser test files (`<name>.browser.test.js`, Playwright specs), names them to node --test, and fails instead of leaving out a file under tests/ named as a test that
// node's default misses, or when it finds no test file at all, before preparing any test database; the run's report
// fails a file it takes that declares no tests.
// Each test gets the command's --test-timeout, else 3 times test-time-bounds.json's testMs (time-report.mjs's default:
// 10 s): a test past testMs itself prints a warning line and passes, one past 3 times it fails (ADVISORY_TIMES).
// Every run also reports to time-report.mjs, which times the command's files against coarse bounds, and preloads
// file-stop.mjs, which stops a file still running at a generous multiple of its time, or at the linger bound
// after its last test and after hooks, naming what its process still has open; this process stops from outside, by
// its process id, a file whose process never yields to take its own stop (watchFileStops; Linux and macOS). Marked
// files get the same.
// With --databases, a run whose
// test databases let fewer files run at once than the budget asked for (no usable TEST_DB_NAME, or copies the database
// user may not create) says so, and why, at its start and its end, and fails once its tests have run: a machine that
// should run files in parallel never silently runs them one at a time. A budget set to what the databases allow
// (V64_TEST_CONCURRENCY) runs that way on purpose. With --list it prints the files that run would take, one per line,
// then `Total: <n> file(s)` (the closing line Playwright's --list prints), and runs nothing: a host checks that a run
// of named files takes exactly those before it sends them anywhere. Every test file, and every process it starts with
// its environment, reaches only this machine and the test database (network-guard.mjs); a file that must reach
// an outside service says why on its first line, `// jskit-test: network - <reason>`, and runs without that guard, in
// a parallel run of its own after the others.
// Each test file's process, and every process it starts with its environment, keeps the files a JSKIT app keeps in its
// own folder by default, its uploads and sign-in's files, in a folder of its own in the run's folder under the system's
// temporary folder, never in the app's (app-files.mjs, given by file-stop.mjs); the run removes that folder however it
// ends, and a folder a killed run left goes once nothing has touched it for a day.

// node --test's own default (Node 26) when it is given no files: files named as tests, and every file under a test/
// folder, of which jskit test leaves out those under a support/ or fixtures/ folder or src/test/ (a package's published
// test helpers), where only a file named as a test is one.
const NAMED_PATTERN = "**/{test,test-*,*[._-]test}.{js,mjs,cjs,ts,mts,cts}";
const FOLDER_PATTERN = "**/test/**/*.{js,mjs,cjs,ts,mts,cts}";
const SET_APART = /(?:^|\/)(?:support|fixtures)\/|(?:^|\/)src\/test\//u;
// A browser test file, `<name>.browser.test.js`, is a Playwright spec, which Playwright runs, not node --test.
const BROWSER_SPEC = /\.browser\.test\.[cm]?[jt]s$/u;
// Those files as the command's messages name them.
const DEFAULT_FILES = "test.js, test-*.js, *.test.js, *_test.js, *-test.js, or any file under a test/ folder; jskit test " +
  "leaves out the helpers under a support/ or fixtures/ folder and src/test/";
// A run of no files would test nothing and pass, so `jskit test` and each runTestPool group refuse it, saying where.
const noTestFiles = (label, cwd, fix) => new Error(`${label}: ${cwd} holds no test files, so this run would test nothing. ` +
  `Given no files, jskit test runs the files node --test's default pattern matches (${DEFAULT_FILES}). ${fix}`);
// Files under a tests/ folder named as tests that the default leaves out (`x.integration.js`, `x.spec.js`, `x.tests.js`);
// every file under a test/ folder already matches it, or is set apart as a helper. Files in Playwright's e2e and browser
// folders, and files that import Vitest or Playwright, belong to those runners.
const TEST_LIKE_PATTERN = "**/tests/**/*[._-]{integration,spec,specs,tests}.{js,mjs,cjs,ts,mts,cts}";
const OTHER_RUNNER_FOLDER = /(?:^|\/)(?:e2e|browser)\//u;
const OTHER_RUNNER_IMPORT = /\b(?:from|import|require)\s*\(?\s*["'](?:vitest|@playwright\/test)["']/u;
// node --test's own name for a test file (NAMED_PATTERN's).
const NAMED_TEST = /(?:^|\/)(?:test|test-[^/]*|[^/]*[._-]test)\.[cm]?[jt]s$/u;
const MARKER = /^\s*\/\/\s*jskit-test:(.*)$/u;
// jskit check's marker for the wait on the line after it (sources.mjs), wherever that is: not a file marker.
const CHECK_MARKER = /^\s*fixed-wait\b/u;
const MARKED = /^\s*(alone|network|by-name)\s+-\s+(\S.*)$/u;
const MARKER_FORMS = Object.freeze({
  alone: "`// jskit-test: alone - <why this file cannot run beside others>`",
  network: "`// jskit-test: network - <why this file must reach an outside service>`",
  "by-name": "`// jskit-test: by-name - <why only a run that names this file runs it>`"
});
// A file marked by-name on its first line (after a shebang) is a test file a run takes only when it names it: never in
// the default run, never reported as one it would miss, whatever its name (an app's group run by a script of its own).
const BY_NAME = /^(?:#![^\n]*\n)?\s*\/\/\s*jskit-test:\s*by-name\s+-\s+\S/u;
const SHARD = "--test-shard";
// A run of only some of its files' tests, by name or `only`, says nothing about how long a whole file takes.
const TEST_FILTER = /^--test-(?:name-pattern|skip-pattern|only)(?:=|$)/u;
const REPORTER = "--test-reporter";
const DESTINATION = "--test-reporter-destination";
const TIME_REPORTER = new URL("./time-report.mjs", import.meta.url).href;
const FILE_STOP = new URL("./file-stop.mjs", import.meta.url).href;
const RUN_FILES = fileURLToPath(new URL("./run-files.mjs", import.meta.url));
// node's own options, node --test's and the others a test command passes, that take a value, which may follow as the
// next argument (`--test-reporter spec`): that argument is the value, never a file.
const VALUE_OPTIONS = new Set([
  "--test-concurrency", "--test-coverage-branches", "--test-coverage-exclude", "--test-coverage-functions",
  "--test-coverage-include", "--test-coverage-lines", "--test-global-setup", "--test-isolation", "--experimental-test-isolation",
  "--test-name-pattern", "--test-random-seed", "--test-reporter", "--test-reporter-destination", "--test-rerun-failures",
  SHARD, "--test-skip-pattern", "--test-timeout", "--experimental-test-tag-filter", "--conditions", "-C",
  "--disable-warning", "--env-file", "--env-file-if-exists", "--experimental-loader", "--import", "--input-type", "--loader",
  "--require", "-r"
]);
// node's test runner options (Node 22 to 26), and --watch, which runs it in watch mode.
const TEST_OPTION = /^--(?:experimental-test|test|watch)(?:-|$)/u;
// What node --test's own process reads of them (parseCommandLine() in node's internal/test_runner/utils.js), as the
// run() option each is. They go to run() alone, never among the runner's own node options: run() gives each file's
// process those it reads (the name, skip and tag patterns, only, timeout, force exit, rerun failures, randomize and
// seed), as node --test does, and node:test in the runner would apply a name pattern or `only` to its own entry for each
// file, named as the file, and leave every file out; --watch would watch the runner itself.
const RUN_OPTIONS = Object.freeze({
  "--test": { flag: true },
  "--test-concurrency": { key: "concurrency", number: true },
  "--test-timeout": { key: "timeout", number: true },
  "--test-name-pattern": { key: "testNamePatterns", list: true },
  "--test-skip-pattern": { key: "testSkipPatterns", list: true },
  "--test-only": { key: "only", flag: true },
  "--test-force-exit": { key: "forceExit", flag: true },
  "--test-global-setup": { key: "globalSetupPath" },
  "--test-isolation": { key: "isolation" },
  "--experimental-test-isolation": { key: "isolation" },
  "--test-coverage-include": { key: "coverageIncludeGlobs", list: true },
  "--test-coverage-exclude": { key: "coverageExcludeGlobs", list: true },
  "--test-coverage-branches": { key: "branchCoverage", number: true },
  "--test-coverage-functions": { key: "functionCoverage", number: true },
  "--test-coverage-lines": { key: "lineCoverage", number: true },
  "--test-rerun-failures": { key: "rerunFailuresFilePath" },
  [REPORTER]: { key: "reporters", list: true },
  [DESTINATION]: { key: "destinations", list: true },
  "--experimental-test-coverage": { key: "coverage", flag: true },
  "--test-randomize": { key: "randomize", flag: true },
  "--test-random-seed": { key: "randomSeed", number: true },
  "--experimental-test-tag-filter": { key: "testTagFilters", list: true },
  "--watch": { key: "watch", flag: true }
});
// The test options each file's process reads itself, which reach it from the runner's own options.
const FILE_OPTIONS = new Set(["--test-update-snapshots", "--experimental-test-module-mocks", "--experimental-test-snapshots"]);
// Every test file's process compiles the same modules; Node's compile cache keeps them for the next process and run.
// A cache the environment names, or NODE_DISABLE_COMPILE_CACHE=1, wins.
const COMPILE_CACHE = path.join("node_modules", ".cache", "jskit-node-compile-cache");
const STREAM_DESTINATIONS = new Set(["stdout", "stderr"]);

function findTestFiles(patterns, cwd) {
  const entries = globSync(patterns, { cwd, withFileTypes: true, exclude: (entry) => entry.name === "node_modules" });
  const files = entries
    .filter((entry) => entry.isFile() || entry.isSymbolicLink())
    .map((entry) => toPosixPath(path.relative(cwd, path.join(entry.parentPath, entry.name))));
  return [...new Set(files)].sort();
}

/**
 * The test files a run given no files takes: node's default files, less the helpers and fixtures set apart and the
 * browser test files (`<name>.browser.test.js`), which are Playwright's.
 */
function defaultTestFiles(cwd) {
  const inTestFolders = findTestFiles([FOLDER_PATTERN], cwd).filter((file) => !SET_APART.test(file));
  return [...new Set([...findTestFiles([NAMED_PATTERN], cwd), ...inTestFolders])].filter((file) => !BROWSER_SPEC.test(file)).sort();
}

/**
 * Whether a file not named as a Node test is another runner's: one in Playwright's e2e or browser folders, or one that
 * imports Vitest or Playwright (`x.vitest.js`, `x.spec.ts`). A file named as a Node test is node's, as in the default
 * files, even when it drives a browser through Playwright's library.
 */
function otherRunnersFile(file, cwd) {
  return !NAMED_TEST.test(file) && (OTHER_RUNNER_FOLDER.test(file) || OTHER_RUNNER_IMPORT.test(readFileSync(path.resolve(cwd, file), "utf8")));
}

/** Whether a file is marked by-name on its first line (BY_NAME). */
function byNameFile(file, cwd) {
  return BY_NAME.test(readFileSync(path.resolve(cwd, file), "utf8"));
}

/** The files named as Node tests that a run of node's default files would silently leave out. */
function missedTestFiles(defaultFiles, cwd) {
  const found = new Set(defaultFiles);
  return findTestFiles([TEST_LIKE_PATTERN], cwd)
    .filter((file) => !found.has(file) && !otherRunnersFile(file, cwd) && !byNameFile(file, cwd));
}

/**
 * The files of a run that must run alone, or reach an outside service, from their first line. A marker that is
 * malformed or not on the first line (after a shebang) is an error, so a file never runs in parallel, or unguarded,
 * because its marker was missed. jskit check's fixed-wait marker is its own, on any line, and left to it.
 * @returns {{ alone: Array<{ file: string, reason: string }>, network: Array<{ file: string, reason: string }>, problems: string[] }}
 */
function readMarkedFiles(files, cwd) {
  const marked = { alone: [], network: [] };
  const problems = [];
  for (const file of files) {
    const lines = readFileSync(path.resolve(cwd, file), "utf8").split("\n");
    const top = lines[0]?.startsWith("#!") ? 1 : 0;
    lines.forEach((line, index) => {
      const marker = MARKER.exec(line);
      if (!marker || CHECK_MARKER.test(marker[1])) return;
      const [, kind, reason] = MARKED.exec(marker[1]) || [];
      const meant = MARKER_FORMS[/^\s*(network|by-name)\b/u.exec(marker[1])?.[1] || "alone"];
      if (index !== top) problems.push(`${file}:${index + 1}: a jskit-test marker belongs on the file's first line.`);
      else if (!reason?.trim()) problems.push(`${file}:${index + 1}: write it as ${meant}.`);
      // A by-name file runs beside the others once named (planTestRuns() picks it).
      else if (kind !== "by-name") marked[kind].push({ file, reason: reason.trim() });
    });
  }
  return { ...marked, problems };
}

/** A reporter's file destination for a run of marked files, beside the parallel run's (`<name>.<kind><ext>`); streams stay. */
function markedDestination(destination, kind) {
  if (STREAM_DESTINATIONS.has(destination)) return destination;
  const { dir, name, ext } = path.parse(destination);
  return path.join(dir, `${name}.${kind}${ext}`);
}

/** A run of marked files' options: the parallel run's, with each file destination moved beside it. */
function markedRunOptions(options, kind) {
  const result = [];
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index];
    if (option === DESTINATION && index + 1 < options.length) {
      result.push(option, markedDestination(options[index + 1], kind));
      index += 1;
    } else if (option.startsWith(`${DESTINATION}=`)) result.push(`${DESTINATION}=${markedDestination(option.slice(DESTINATION.length + 1), kind)}`);
    else result.push(option);
  }
  return result;
}

/**
 * The arguments after `jskit test` as node's options, each with its value, and the files and globs. An option takes the
 * next argument as its value when it is one of VALUE_OPTIONS, or an option jskit does not know and that argument
 * matches no file; any other argument names files.
 */
function splitArguments(args, cwd) {
  const options = [];
  const candidates = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (!argument.startsWith("-")) {
      candidates.push(argument);
      continue;
    }
    options.push(argument);
    const next = args[index + 1];
    if (argument.includes("=") || next === undefined || next.startsWith("-")) continue;
    if (VALUE_OPTIONS.has(argument) || (!TEST_OPTION.test(argument) && findTestFiles([next], cwd).length < 1)) {
      options.push(next);
      index += 1;
    }
  }
  return { options, candidates };
}

/**
 * The shard `--test-shard=<index>/<total>` names, or null, and the options without it: jskit test picks a shard's files
 * itself, by name as node --test picks them, so a shard takes the same files on every machine, whatever times each one
 * recorded.
 */
function takeShard(options) {
  const at = options.findIndex((option) => option === SHARD || option.startsWith(`${SHARD}=`));
  if (at < 0) return { shard: null, options };
  const spaced = options[at] === SHARD;
  const value = spaced ? options[at + 1] : options[at].slice(SHARD.length + 1);
  const [index, total] = String(value).split("/").map(Number);
  if (!(Number.isInteger(total) && total >= 1 && Number.isInteger(index) && index >= 1 && index <= total)) {
    throw new Error(`jskit test: ${SHARD} is <index>/<total>, whole numbers with the index from 1 to the total, not ${value}.`);
  }
  return { shard: { index, total }, options: options.filter((_, position) => position !== at && !(spaced && position === at + 1)) };
}

// The longest recorded time first, a file with none (Infinity) before them all; equal times keep their order.
const longestFirst = (first, second) => (first.ms === second.ms ? 0 : first.ms < second.ms ? 1 : -1);

/**
 * A run's files of its shard, picked by name as node --test picks them, in the order the run starts them: the longest
 * time recorded in the last run first (file-times.json, recordTestTimes()), a file with none before them all, as it may
 * be the longest; equal times by name.
 * @param {string[]} files by name
 * @param {Record<string, number>} recorded
 * @param {{ index: number, total: number } | null} shard
 */
function startOrder(files, recorded, shard) {
  return files.filter((_, position) => !shard || position % shard.total === shard.index - 1)
    .map((file) => ({ file, ms: recorded[file] ?? Infinity })).sort(longestFirst).map(({ file }) => file);
}

/**
 * The node --test runs for these arguments: one in parallel within the budget, then the files that must reach an
 * outside service, in parallel too, then the files that must run alone, each run's files last, in the order it starts
 * them (`runFiles`, startOrder()). `guarded` says, for each run, whether its processes get the network guard: all but
 * the run of network files.
 * @param {string[]} args the arguments after `jskit test`
 * @param {{ cwd?: string, concurrency?: number }} [options]
 */
function planTestRuns(args, { cwd = process.cwd(), concurrency = testConcurrency() } = {}) {
  if (args.some((argument) => /^--test-concurrency(?:=|$)/u.test(argument))) {
    throw new Error("jskit test takes the test concurrency from the machine's budget; remove --test-concurrency.");
  }
  const split = splitArguments(args, cwd);
  // A file or glob that matches no file is a typo or a moved file: the run fails, naming it, before it runs anything,
  // rather than leave it out or, with none that matches, run every default file in its place. Given none, the run is
  // the default files (defaultTestFiles).
  const unmatched = split.candidates.filter((candidate) => findTestFiles([candidate], cwd).length < 1);
  if (unmatched.length > 0) {
    throw new Error(`jskit test: nothing in ${cwd} matches ${unmatched.join(", ")}. Name files that exist, or none to run the default files.`);
  }
  const matched = [...new Set(split.candidates.flatMap((candidate) => findTestFiles([candidate], cwd)))].sort();
  // A browser test file is Playwright's, so a glob such as `test/*.test.js` leaves it to Playwright as the default does;
  // naming only browser test files is refused, never a run of the default files.
  const named = matched.filter((file) => !BROWSER_SPEC.test(file));
  if (matched.length > 0 && named.length === 0) {
    throw new Error(`jskit test: ${matched.join(", ")} ${matched.length === 1 ? "is a browser test file, a Playwright spec" : "are browser " +
      "test files, Playwright specs"} (<name>.browser.test.js), which Playwright runs, not node --test: npx playwright test ${matched.join(" ")}`);
  }
  // So is another runner's test file, named or taken by a glob (12 Dec 2026: a plan check naming an app's Vitest and
  // Playwright files beside its Node tests ran them all with node --test, where each failed): a run takes only its own,
  // so its listing names only those and a host sends the rest to their runner. Naming only such files is refused.
  // A named file is a run's own only when it is one of jskit test's test files (node's default files, one named as a
  // test under tests/, missedTestFiles(), or one marked by-name), never any file that exists: a Vitest file with globals,
  // which imports nothing, or package.json (21 Dec 2026: a host gave such a file to jskit test because its listing named
  // it).
  const testFiles = new Set([...defaultTestFiles(cwd), ...findTestFiles([TEST_LIKE_PATTERN], cwd)]);
  const isTestFile = (file) => testFiles.has(file) || byNameFile(file, cwd);
  const notTests = named.filter((file) => !isTestFile(file));
  const own = named.filter((file) => isTestFile(file) && !otherRunnersFile(file, cwd));
  if (named.length > 0 && own.length === 0) {
    if (notTests.length === named.length) {
      throw new Error(`jskit test: ${named.join(", ")} ${named.length === 1 ? "is not one of its test files" : "are not its test files"} `
        + `(${DEFAULT_FILES}, a file under tests/ named *.integration.js, *.spec.js, *.specs.js or *.tests.js, or one whose `
        + `first line is ${MARKER_FORMS["by-name"]}): run ${named.length === 1 ? "it" : "them"} with the runner that takes `
        + `${named.length === 1 ? "it" : "them"}, or mark ${named.length === 1 ? "it" : "them"} by-name.`);
    }
    throw new Error(`jskit test: ${named.join(", ")} ${named.length === 1 ? "is another runner's test file" : "are another runner's test files"} `
      + "(in an e2e/ or browser/ folder, or importing Vitest or Playwright), which node --test doesn't run: run "
      + `${named.length === 1 ? "it" : "them"} with that runner.`);
  }
  const files = split.candidates.length > 0 ? own : defaultTestFiles(cwd).filter((file) => !byNameFile(file, cwd));
  const missed = split.candidates.length > 0 ? [] : missedTestFiles(files, cwd);
  if (missed.length > 0) {
    throw new Error("jskit test: given no files, node --test runs only the files its default pattern matches " +
      `(${DEFAULT_FILES}), so these test files would never run:\n- ${missed.join("\n- ")}\n` +
      "Rename each to end in .test.js (a database test: <name>.integration.test.js), or name the files to run.");
  }
  const { alone, network, problems } = readMarkedFiles(files, cwd);
  if (problems.length > 0) throw new Error(`jskit test:\n- ${problems.join("\n- ")}`);
  const { shard, options } = takeShard(split.options);
  const recorded = readRecordedTimes(cwd);
  const parallel = ["--test", `--test-concurrency=${concurrency}`];
  const marked = new Set([...alone, ...network].map((entry) => entry.file));
  const others = files.filter((file) => !marked.has(file));
  const runs = [
    { prefix: parallel, options, files: startOrder(others, recorded, shard), guarded: true },
    { prefix: parallel, options: markedRunOptions(options, "network"), files: startOrder(network.map(({ file }) => file), recorded, shard), guarded: false },
    { prefix: ["--test", "--test-concurrency=1"], options: markedRunOptions(options, "alone"), files: startOrder(alone.map(({ file }) => file), recorded, shard), guarded: true }
  ].filter((run) => run.files.length > 0);
  return {
    concurrency,
    // The most files running at once: the guarded ones, then the network ones, each run in parallel.
    files: Math.max(others.length, network.length),
    paths: files,
    alone,
    network,
    runs: runs.map((run) => [...run.prefix, ...run.options, ...run.files]),
    runFiles: runs.map((run) => run.files),
    guarded: runs.map((run) => run.guarded)
  };
}

/**
 * How run-files.mjs runs a run: its node options, the run's options that are not node --test's, and the settings of its
 * run() (node --test's options as run() takes them, and its reporters paired with their destinations as node pairs
 * them, by position, spec on stdout when none is given and stdout for a lone reporter). A test option node knows that
 * jskit test does not is refused, never dropped.
 * @param {string[]} options a run's options, without its files
 * @returns {{ nodeOptions: string[], settings: Record<string, unknown> }}
 */
function runnerInvocation(options) {
  const nodeOptions = [];
  const settings = {};
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index];
    const equals = option.startsWith("--") ? option.indexOf("=") : -1;
    const name = equals > 0 ? option.slice(0, equals) : option;
    const known = RUN_OPTIONS[name];
    if (!known) {
      if (TEST_OPTION.test(name) && !FILE_OPTIONS.has(name)) {
        throw new Error(`jskit test does not take node's ${name}; run node --test for it.`);
      }
      nodeOptions.push(option);
      continue;
    }
    let text = true;
    if (!known.flag) {
      text = equals > 0 ? option.slice(equals + 1) : options[index + 1];
      if (equals < 0) index += 1;
    }
    if (text === undefined) throw new Error(`jskit test: ${name} takes a value.`);
    if (!known.key) continue;
    const value = known.number ? Number(text) : text;
    if (known.list) (settings[known.key] ??= []).push(value);
    else settings[known.key] = value;
  }
  const { reporters = [], destinations = [] } = settings;
  delete settings.destinations;
  if (reporters.length === 0 && destinations.length === 0) reporters.push("spec");
  if (reporters.length === 1 && destinations.length === 0) destinations.push("stdout");
  if (reporters.length !== destinations.length) {
    throw new Error(`jskit test: ${reporters.length} ${REPORTER} and ${destinations.length} ${DESTINATION}: node pairs them ` +
      "by position, so give each reporter its destination.");
  }
  settings.reporters = reporters.map((reporter, index) => ({ name: reporter, destination: destinations[index] }));
  return { nodeOptions, settings };
}

/**
 * The run with the time reporter added before its own options (node takes the arguments after a file as files), writing
 * to `destination`. Node pairs reporters and destinations by position, and gives a run with no reporter `spec` on
 * stdout, and a lone reporter with no destination stdout; the run keeps those.
 * @param {string[]} run ["--test", "--test-concurrency=<n>", ...its options and files]
 */
function withTimeReporter(run, destination) {
  const count = (option) => run.filter((argument) => argument === option || argument.startsWith(`${option}=`)).length;
  const reporters = count(REPORTER);
  const destinations = count(DESTINATION);
  return [
    ...run.slice(0, 2),
    ...(reporters === 0 && destinations === 0 ? [`${REPORTER}=spec`, `${DESTINATION}=stdout`] : []),
    `${REPORTER}=${TIME_REPORTER}`,
    `${DESTINATION}=${destination}`,
    ...(reporters === 1 && destinations === 0 ? [`${DESTINATION}=stdout`] : []),
    ...run.slice(2)
  ];
}

/**
 * What a run says, at its start and its end, when its test databases let fewer files run at once than it asked for, or
 * "" when they gave all it asked. An installed @jskit-ai/database-runtime from before `shortfall` is read by its summary.
 * @param {{ concurrency: number, shortfall?: string, summary: string }} databases
 * @param {number} asked
 */
function databaseShortfall(databases, asked) {
  if (databases.concurrency >= asked) return "";
  const copies = asked > 2 ? `\`<TEST_DB_NAME>_1\` to \`<TEST_DB_NAME>_${asked - 1}\`` : "`<TEST_DB_NAME>_1`";
  return `test files run ${databases.concurrency} at a time, not the ${asked} this machine's test budget allows: ` +
    `${databases.shortfall || databases.summary}. Each file running at once needs a database of its own: TEST_DB_NAME, ` +
    `then ${copies}, which the database user creates and drops (MySQL and MariaDB: grant it \`<TEST_DB_NAME>\\_%\`; ` +
    `PostgreSQL: CREATEDB). To run this way on purpose, set ${BUDGET_VARIABLE}=${databases.concurrency}.`;
}

function runNode(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: "inherit", env: { ...process.env, ...env } });
    const forward = (signal) => child.kill(signal);
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
      resolve({ code: code ?? 128 + (os.constants.signals[signal] ?? 0), signal });
    });
  });
}

/**
 * Runs `jskit test` and resolves to its exit code: the first failing run's, or 0. With `--databases`, each file running
 * at once has a test database of its own (databases.mjs), and the run's concurrency is how many there are.
 * @param {string[]} args
 */
const LIST_OPTION = "--list";

/**
 * The files a run of `args` in `cwd` would take, without running them or preparing a database (`jskit test --list`'s,
 * and `jskit verify --list`'s for a part that is `jskit test`).
 * @param {string[]} args
 * @param {{ cwd?: string }} [where]
 */
export function testFilesOf(args, { cwd = process.cwd() } = {}) {
  return planTestRuns(args.filter((argument) => argument !== LIST_OPTION && argument !== DATABASES_OPTION), { cwd }).paths;
}

/** The files a run of `args` would take, and their count, without running them or preparing a database. */
function listTestFiles(args) {
  const paths = testFilesOf(args);
  process.stdout.write(`${[...paths, `Total: ${paths.length} ${paths.length === 1 ? "file" : "files"}`].join("\n")}\n`);
  return 0;
}

async function runTests(args) {
  if (args.includes(LIST_OPTION)) return listTestFiles(args);
  // Every run, and its test databases, is APP_ENV=test.
  useTestAppEnvironment(process.env, "jskit test");
  const nodeArgs = args.filter((argument) => argument !== DATABASES_OPTION);
  let plan = planTestRuns(nodeArgs);
  // A run of no files would test nothing and pass: it fails, before it prepares a test database for nothing.
  if (plan.paths.length < 1) {
    throw noTestFiles("jskit test", process.cwd(), "Add the tests, or name the files to run.");
  }
  const source = process.env[BUDGET_VARIABLE] ? BUDGET_VARIABLE : "half of this machine";
  // A database for each file that can run at once: a focused run of one file prepares one.
  const asked = Math.max(1, Math.min(plan.concurrency, plan.files));
  // When files follow others, spares the run keeps ready, so a file that ends leaves its database to be restored in the
  // background while the next starts at once: one for each four files at once, since a restore takes under a quarter
  // of a file's time (12-17% of the slot time measured on an application's suite), so about that share of the
  // databases are being restored at any moment.
  const spares = plan.files > asked ? Math.ceil(asked / 4) : 0;
  const databases = nodeArgs.length < args.length ? await testDatabaseRunFor(asked, { spares }) : null;
  const shortfall = databases ? databaseShortfall(databases, asked) : "";
  if (databases) {
    process.stderr.write(`jskit test: ${databases.summary}.\n`);
    if (shortfall) process.stderr.write(`jskit test: ${shortfall}\n`);
    plan = planTestRuns(nodeArgs, { concurrency: databases.concurrency });
  }
  process.stderr.write(`jskit test: ${plan.concurrency} test file(s) at a time (${databases ? "test databases" : source}).\n`);
  for (const { file, reason } of plan.alone) process.stderr.write(`jskit test: ${file} runs alone: ${reason}\n`);
  for (const { file, reason } of plan.network) process.stderr.write(`jskit test: ${file} reaches the network: ${reason}\n`);
  const preload = [...(databases?.preload ? ["--import", pathToFileURL(databases.preload).href] : []), "--import", FILE_STOP];
  // The run's own folder, which it removes however it ends; those killed runs left go first (app-files.mjs).
  removeLeftRunFolders();
  const timesDirectory = mkdtempSync(path.join(os.tmpdir(), TEST_RUN_PREFIX));
  const stops = writeFileStops({ cwd: process.cwd(), files: plan.paths, directory: timesDirectory });
  const collected = plan.runs.map((_run, index) => path.join(timesDirectory, `run-${index}.json`));
  // Each test's timeout: the command's --test-timeout, else ADVISORY_TIMES test-time-bounds.json's testMs, past which
  // the report warns.
  const { testMs } = readTestTimeBounds(process.cwd());
  const ownTimeout = nodeArgs.some((argument) => /^--test-timeout(?:=|$)/u.test(argument));
  const started = performance.now();
  let exitCode = 0;
  let interrupted = false;
  // A signal to this process ends the command: runNode passes it to the run's runner, which stops its files and exits
  // as a run that failed, with no signal of its own, so the command keeps the signal here (as runTestPool does).
  let received = null;
  const receive = (signal) => {
    received = signal;
  };
  process.on("SIGINT", receive);
  process.on("SIGTERM", receive);
  const stopWatching = watchFileStops([{ directory: timesDirectory }]);
  try {
    for (const [index, run] of plan.runs.entries()) {
      if (received) break;
      const env = {
        NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || path.resolve(COMPILE_CACHE),
        [STOPS_VARIABLE]: stops,
        ...databases?.env,
        // Its test files, and what they start, reach only this machine and the test database; network files, anywhere.
        ...(plan.guarded[index]
          ? networkGuardEnvironment(process.env, "jskit test")
          : { NODE_OPTIONS: withoutNetworkGuard(process.env.NODE_OPTIONS) })
      };
      // run-files.mjs runs the files in their start order, with the run's node options as its own.
      const files = plan.runFiles[index];
      const timed = withTimeReporter(run, collected[index]);
      const { nodeOptions, settings } = runnerInvocation(timed.slice(0, timed.length - files.length));
      const settingsFile = path.join(timesDirectory, `run-${index}.settings.json`);
      writeFileSync(settingsFile, JSON.stringify({ timeout: ADVISORY_TIMES * testMs, ...settings, files }));
      const { code, signal } = await runNode([...preload, ...nodeOptions, RUN_FILES, settingsFile], env);
      if (exitCode === 0) exitCode = code;
      // An interrupted run ends the whole command.
      received ??= signal;
      if (received) break;
    }
    // An interrupted command ends with the signal's code, and records no times: its files did not all run.
    interrupted = Boolean(received);
    if (interrupted) exitCode = 128 + (os.constants.signals[received] ?? 0);
    // The watch ends, timing the last files' exits, before the report reads its records.
    stopWatching();
    const times = interrupted
      ? null
      : reportTestTimes({ cwd: process.cwd(), collected, directory: timesDirectory, wallMs: performance.now() - started,
        filtered: nodeArgs.some((argument) => TEST_FILTER.test(argument)), testMs: ownTimeout ? undefined : testMs });
    if (times) process.stderr.write(times.report);
    if ((times?.overruns.length > 0 || times?.empty.length > 0) && exitCode === 0) exitCode = 1;
    if (shortfall && !interrupted) {
      process.stderr.write(`jskit test: ${shortfall}\njskit test: the run fails: its test databases cost it concurrency.\n`);
      if (exitCode === 0) exitCode = 1;
    }
  } finally {
    stopWatching();
    process.off("SIGINT", receive);
    process.off("SIGTERM", receive);
    // However the run ended, its settings and its copies of TEST_DB_NAME go; TEST_DB_NAME and its snapshot stay for the
    // next run, which restores TEST_DB_NAME. A restore of the run's own that failed fails it.
    const ended = await databases?.cleanup();
    if (ended?.summary) process.stderr.write(`jskit test: ${ended.summary}.\n`);
    if (ended?.failure) {
      process.stderr.write(`jskit test: ${ended.failure}\n`);
      if (exitCode === 0) exitCode = 1;
    }
    rmSync(timesDirectory, { recursive: true, force: true });
  }
  return exitCode;
}

/** A pooled file's name in the pool's output: its group's name, then its path in the group's directory. */
const pooledName = ({ group, file }) => `${group.name}: ${file}`;

/**
 * The files of a pool's groups (runTestPool), each with its group, why it runs alone or reaches the network (or
 * undefined), and its time in its group's record, the longest first. A group takes files and globs only: a node option
 * would apply to all of its files in a run of its own, which a pool has not.
 * @param {Array<{ name: string, cwd: string, args?: string[] }>} groups
 */
function planTestPool(groups, { concurrency = testConcurrency() } = {}) {
  return groups.flatMap((group) => {
    const args = group.args ?? [];
    const options = args.filter((argument) => argument.startsWith("-"));
    if (options.length > 0) {
      throw new Error(`${group.name}: runTestPool takes test files and globs, not node options (${options.join(", ")}).`);
    }
    const plan = planTestRuns(args, { cwd: group.cwd, concurrency });
    if (plan.paths.length < 1) {
      throw noTestFiles(group.name, group.cwd, "Add the tests, name the files to run, or remove the group's test script.");
    }
    const alone = new Map(plan.alone.map(({ file, reason }) => [file, reason]));
    const network = new Map(plan.network.map(({ file, reason }) => [file, reason]));
    const recorded = readRecordedTimes(group.cwd);
    return plan.paths.map((file) => ({ group, file, alone: alone.get(file), network: network.get(file), ms: recorded[file] ?? Infinity }));
  }).sort(longestFirst);
}

/**
 * Records each group's file times where `jskit test` in its directory reads them, and checks them all as one run: each
 * file against its own group's bound and each test against its group's testMs, the whole pool against the bound of this
 * process's directory; a file stopped past its linger bound, and one that declares no tests, are named by their group
 * and path, as `jskit test` names them.
 */
function reportPoolTimes(groups, wallMs) {
  const files = {};
  const fileBounds = {};
  const previous = {};
  const finished = {};
  const tests = [];
  const stopped = [];
  const lingered = [];
  const exited = [];
  const exitTook = [];
  const empty = [];
  for (const { group, directory, collected } of groups) {
    const times = recordTestTimes({ cwd: group.cwd, collected, directory });
    if (!times) continue;
    const bounds = readTestTimeBounds(group.cwd);
    const name = (file) => pooledName({ group, file });
    const named = (entry) => ({ ...entry, file: name(entry.file) });
    for (const [file, ms] of Object.entries(times.files)) {
      files[name(file)] = ms;
      fileBounds[name(file)] = bounds.files[file] ?? bounds.fileMs;
    }
    for (const [file, ms] of Object.entries(times.finished)) finished[name(file)] = ms;
    for (const [file, ms] of Object.entries(times.previous)) previous[name(file)] = ms;
    tests.push(...times.tests.map((entry) => ({ ...named(entry), limit: bounds.testMs })));
    stopped.push(...times.stopped.map(named));
    lingered.push(...times.lingered.map(named));
    exited.push(...times.exited.map(named));
    exitTook.push(...times.exitTook.map(named));
    empty.push(...times.empty.map(name));
  }
  if (Object.keys(files).length === 0 && stopped.length === 0 && lingered.length === 0) return null;
  return checkTestTimes({ bounds: { ...readTestTimeBounds(process.cwd()), files: fileBounds }, files, tests, wallMs, stopped,
    lingered, exited, exitTook, empty, previous, finished });
}

/** All a stream's chunks as one string. */
async function textOf(stream) {
  let text = "";
  for await (const chunk of stream) text += chunk;
  return text;
}

// node:test's run() gives each file's process its own environment (`env`) from Node 24.14.
const POOL_NODE = Object.freeze({ major: 24, minor: 14 });
// The counts node --test's run reports once, at its end, after its tests (`tests 13`, `pass 12`, ...).
const COUNT_DIAGNOSTIC = /^(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) (\d+(?:\.\d+)?)$/u;

/**
 * Runs the files of several `jskit test` runs as one pool within the machine's test budget, so many packages' tests take
 * about their files' summed time over the budget, not the sum of one run after another. Each group, `{ name, cwd, args,
 * env }`, is one such run: its directory, its files and globs as its `jskit test` script names them (none: node's
 * default files) and what it adds to this process's environment. Every file runs as `jskit test` in the group's
 * directory would run it, in a process of its own with the group's environment, the file stop and the network guard,
 * reported by node --test's spec reporter: the longest first by its group's record (a file with none before them), as
 * many at once as the budget allows, a network file without the guard, and the alone files after every other file of
 * every group, one at a time. node:test's run() of one file, in this process, starts it: a runner process for each
 * file cost kernel's 87 files 0.14 s of CPU each on office. Each file's report is printed whole when it ends, under
 * `# <group>: <file>`; given reporters, each file's events go instead, as it ends, to each reporter, which writes the
 * whole run's report to its destination as node --test's would (a check reads which tests ran from its JUnit report).
 * Then the files that failed, and one time report over every file, each group recording its own files' times. Resolves
 * to the exit code: 1 when a file failed, was stopped or went past a bound.
 * @param {Array<{ name?: string, cwd: string, args?: string[], env?: Record<string, string> }>} groups `name`: by
 *   default, the directory relative to this process's
 * @param {{ reporters?: Array<{ name: string, destination: string }> }} [options] node --test's reporters, each paired
 *   with its destination (`stdout`, `stderr` or a file), as runnerInvocation() pairs them
 */
async function runTestPool(groups, { reporters = [] } = {}) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < POOL_NODE.major || (major === POOL_NODE.major && minor < POOL_NODE.minor)) {
    throw new Error(`runTestPool needs Node ${POOL_NODE.major}.${POOL_NODE.minor} or later, where node:test's run() gives ` +
      `each file its own environment; this is Node ${process.versions.node}.`);
  }
  const { run: runTestFiles } = await import("node:test");
  const { spec } = await import("node:test/reporters");
  const counts = new Map();
  // Every reporter is ready before the first file runs, so each sees every file's events.
  const outputs = await Promise.all(reporters.map(async ({ name, destination }) => {
    const report = new PassThrough({ objectMode: true }).compose(await loadReporter(name));
    const stream = { stdout: process.stdout, stderr: process.stderr }[destination];
    if (stream) {
      report.pipe(stream, { end: false });
      return { report, done: finished(report) };
    }
    const file = createWriteStream(destination, { flush: true });
    report.pipe(file);
    return { report, done: finished(file) };
  }));
  const named = groups.map((group) => {
    const cwd = path.resolve(group.cwd);
    return { ...group, cwd, name: group.name ?? (toPosixPath(path.relative(process.cwd(), cwd)) || ".") };
  });
  const concurrency = testConcurrency();
  const files = planTestPool(named, { concurrency });
  // Every run, and so every pooled file, is APP_ENV=test.
  useTestAppEnvironment(process.env, "jskit test");
  const source = process.env[BUDGET_VARIABLE] ? BUDGET_VARIABLE : "half of this machine";
  process.stderr.write(`jskit test: ${files.length} test file(s) of ${named.length} group(s), ${concurrency} at a time ` +
    `(${source}), the longest first.\n`);
  for (const entry of files.filter(({ alone }) => alone)) process.stderr.write(`jskit test: ${pooledName(entry)} runs alone: ${entry.alone}\n`);
  for (const entry of files.filter(({ network }) => network)) {
    process.stderr.write(`jskit test: ${pooledName(entry)} reaches the network: ${entry.network}\n`);
  }
  // The run's own folder, which it removes however it ends; those killed runs left go first (app-files.mjs).
  removeLeftRunFolders();
  const timesDirectory = mkdtempSync(path.join(os.tmpdir(), TEST_RUN_PREFIX));
  const runs = new Map(named.map((group, index) => {
    const directory = path.join(timesDirectory, String(index));
    mkdirSync(directory);
    const stops = writeFileStops({ cwd: group.cwd, files: files.filter((entry) => entry.group === group).map(({ file }) => file), directory });
    return [group, { group, directory, stops, testMs: readTestTimeBounds(group.cwd).testMs, collected: [] }];
  }));
  // Its stops name each file by its group, as the pool names it.
  const stopWatching = watchFileStops([...runs.values()].map((run) => ({ directory: run.directory, label: run.group.name })));
  const abort = new AbortController();
  const failed = [];
  let interruption = null;
  const interrupt = (signal) => {
    interruption = signal;
    abort.abort();
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);

  // A file runs as node --test's own run of that one file (node:test's run(), the runner `jskit test` starts), here
  // instead of in a runner process of its own: one process per file, as in a run of a group's files.
  async function runFile(entry) {
    const { group, file } = entry;
    const run = runs.get(group);
    const groupEnv = { ...process.env, ...group.env };
    const env = {
      ...groupEnv,
      NODE_COMPILE_CACHE: groupEnv.NODE_COMPILE_CACHE || path.resolve(group.cwd, COMPILE_CACHE),
      [STOPS_VARIABLE]: run.stops,
      // The file, and what it starts, reach only this machine and the test database; a network file, anywhere.
      ...(entry.network ? { NODE_OPTIONS: withoutNetworkGuard(groupEnv.NODE_OPTIONS) } : networkGuardEnvironment(groupEnv, "jskit test"))
    };
    const events = await Array.fromAsync(runTestFiles({
      // By its absolute path, so each event names it whatever directory reads them.
      files: [path.resolve(group.cwd, file)],
      cwd: group.cwd,
      env,
      concurrency: 1,
      // Each test's timeout, ADVISORY_TIMES its group's test-time-bounds.json testMs, as `jskit test` there gives it.
      timeout: ADVISORY_TIMES * run.testMs,
      execArgv: ["--import", FILE_STOP],
      signal: abort.signal
    }));
    const collected = path.join(run.directory, `run-${run.collected.length}.json`);
    run.collected.push(collected);
    writeFileSync(collected, await textOf(testTimesOf(Readable.from(events), group.cwd)));
    if (outputs.length === 0) process.stdout.write(`\n# ${pooledName(entry)}\n${await textOf(Readable.from(events).compose(spec()))}`);
    // Each file's run reports its own counts; the reporters get the pool's, once, as node --test's run gives them.
    const reported = events.filter((event) => {
      const count = event.type === "test:diagnostic" && event.data.nesting === 0 && COUNT_DIAGNOSTIC.exec(event.data.message);
      if (count) counts.set(count[1], { event, value: (counts.get(count[1])?.value ?? 0) + Number(count[2]) });
      return !count;
    });
    for (const { report } of outputs) for (const event of reported) report.write(event);
    // The run's own summary, as node --test sets its exit code from it: no failed or cancelled test, no other error.
    const summary = events.find((event) => event.type === "test:summary" && !event.data.file)?.data;
    if (!summary || summary.success === false || summary.counts.failed > 0 || summary.counts.cancelled > 0) failed.push(entry);
  }

  // A file whose run could not start or report fails with what went wrong, and the pool goes on with the others. Given
  // reporters, which may own stdout, what went wrong goes to stderr, and each reporter gets the file as a failed test.
  function runFileOrFail(entry) {
    return runFile(entry).catch((error) => {
      const said = `\n# ${pooledName(entry)}\n${error?.stack ?? error}\n`;
      if (outputs.length === 0) process.stdout.write(said);
      else process.stderr.write(said);
      const event = { type: "test:fail", data: { name: pooledName(entry), nesting: 0, testNumber: 1, details: { duration_ms: 0, error } } };
      for (const { report } of outputs) report.write(event);
      failed.push(entry);
    });
  }

  const started = performance.now();
  let exitCode = 0;
  try {
    const pending = files.filter(({ alone }) => !alone);
    await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, async () => {
      while (!interruption && pending.length > 0) await runFileOrFail(pending.shift());
    }));
    for (const entry of files.filter(({ alone }) => alone)) {
      if (interruption) break;
      await runFileOrFail(entry);
    }
    // The reporters finish with the files that ran, an interrupted pool's too.
    const wallMs = performance.now() - started;
    for (const [name, { event, value }] of counts) {
      const message = `${name} ${name === "duration_ms" ? wallMs : value}`;
      for (const { report } of outputs) report.write({ ...event, data: { ...event.data, message } });
    }
    for (const { report } of outputs) report.end();
    await Promise.all(outputs.map(({ done }) => done));
    if (failed.length > 0) {
      process.stderr.write(`jskit test: ${failed.length} of ${files.length} test file(s) failed:\n` +
        `${failed.map((entry) => `  ${pooledName(entry)}`).sort().join("\n")}\n`);
      exitCode = 1;
    }
    // An interrupted pool ends with the signal's code, and records no times: its files did not all run.
    if (interruption) return 128 + (os.constants.signals[interruption] ?? 0);
    // The watch ends, timing the last files' exits, before the report reads its records.
    stopWatching();
    const times = reportPoolTimes([...runs.values()], performance.now() - started);
    if (times) process.stderr.write(times.report);
    if (times?.overruns.length > 0 || times?.empty.length > 0) exitCode = 1;
  } finally {
    stopWatching();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    rmSync(timesDirectory, { recursive: true, force: true });
  }
  return exitCode;
}

export { defaultTestFiles, findTestFiles, missedTestFiles, planTestPool, planTestRuns, runTestPool, runTests, runnerInvocation, withTimeReporter };
