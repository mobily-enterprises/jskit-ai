import { spawn } from "node:child_process";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { toPosixPath } from "../files.mjs";
import { BUDGET_VARIABLE, testConcurrency } from "./budget.mjs";
import { DATABASES_OPTION, testDatabaseRunFor } from "./databases.mjs";
import { useTestAppEnvironment } from "./environment.mjs";
import { networkGuardEnvironment, withoutNetworkGuard } from "./network-guard.mjs";
import { STOPS_VARIABLE } from "./file-stop.mjs";
import {
  checkTestTimes,
  readRecordedTimes,
  readTestTimeBounds,
  recordTestTimes,
  reportTestTimes,
  testTimesOf,
  writeFileStops
} from "./time-report.mjs";

// `jskit test [node options] [files or globs]`: node --test, running test files in parallel within the machine's test
// budget (budget.mjs). Its arguments go to node --test unchanged. A file that truly must run alone says why on its
// first line, `// jskit-test: alone - <reason>`, and runs after the others, one such file at a time. That second run
// writes a reporter's file destination beside the first run's (`<name>.alone<ext>`) instead of over it, and with
// --test-shard=<index>/<total> it runs only its shard's alone files, picked the way node --test picks a shard's files.
// Given no files, it takes node's default files less the helpers and fixtures under a support/ or fixtures/ folder or
// src/test/, names them to node --test, and fails instead of leaving out a file under tests/ named as a test that
// node's default misses, or when it finds no test file at all, before preparing any test database; the run's report
// fails a file it takes that declares no tests.
// Every run also reports to time-report.mjs, which times the command's files against coarse bounds, and preloads
// file-stop.mjs, which stops a file still running at a generous multiple of its time, or at the linger bound
// after its last test, naming what its process still has open. Marked files get the same. With --databases, a run whose
// test databases let fewer files run at once than the budget asked for (no usable TEST_DB_NAME, or copies the database
// user may not create) says so, and why, at its start and its end, and fails once its tests have run: a machine that
// should run files in parallel never silently runs them one at a time. A budget set to what the databases allow
// (V64_TEST_CONCURRENCY) runs that way on purpose. With --list it prints the files that run would take, one per line,
// then `Total: <n> file(s)` (the closing line Playwright's --list prints), and runs nothing: a host checks that a run
// of named files takes exactly those before it sends them anywhere. Every test file, and every process it starts with
// its environment, reaches only this machine and the test database (network-guard.mjs); a file that must reach
// an outside service says why on its first line, `// jskit-test: network - <reason>`, and runs without that guard, in
// a parallel run of its own after the others.

// node --test's own default (Node 26) when it is given no files: files named as tests, and every file under a test/
// folder, of which jskit test leaves out those under a support/ or fixtures/ folder or src/test/ (a package's published
// test helpers), where only a file named as a test is one.
const NAMED_PATTERN = "**/{test,test-*,*[._-]test}.{js,mjs,cjs,ts,mts,cts}";
const FOLDER_PATTERN = "**/test/**/*.{js,mjs,cjs,ts,mts,cts}";
const SET_APART = /(?:^|\/)(?:support|fixtures)\/|(?:^|\/)src\/test\//u;
// Those files as the command's messages name them.
const DEFAULT_FILES = "test.js, test-*.js, *.test.js, *_test.js, *-test.js, or any file under a test/ folder; jskit test " +
  "leaves out the helpers under a support/ or fixtures/ folder and src/test/";
// Files under a tests/ folder named as tests that the default leaves out (`x.integration.js`, `x.spec.js`, `x.tests.js`);
// every file under a test/ folder already matches it, or is set apart as a helper. Files in Playwright's e2e and browser
// folders, and files that import Vitest or Playwright, belong to those runners.
const TEST_LIKE_PATTERN = "**/tests/**/*[._-]{integration,spec,specs,tests}.{js,mjs,cjs,ts,mts,cts}";
const OTHER_RUNNER_FOLDER = /(?:^|\/)(?:e2e|browser)\//u;
const OTHER_RUNNER_IMPORT = /\b(?:from|import|require)\s*\(?\s*["'](?:vitest|@playwright\/test)["']/u;
const MARKER = /^\s*\/\/\s*jskit-test:(.*)$/u;
// jskit check's marker for the wait on the line after it (sources.mjs), wherever that is: not a file marker.
const CHECK_MARKER = /^\s*fixed-wait\b/u;
const MARKED = /^\s*(alone|network)\s+-\s+(\S.*)$/u;
const MARKER_FORMS = Object.freeze({
  alone: "`// jskit-test: alone - <why this file cannot run beside others>`",
  network: "`// jskit-test: network - <why this file must reach an outside service>`"
});
const SHARD = "--test-shard";
// A run of only some of its files' tests, by name or `only`, says nothing about how long a whole file takes.
const TEST_FILTER = /^--test-(?:name-pattern|skip-pattern|only)(?:=|$)/u;
const REPORTER = "--test-reporter";
const DESTINATION = "--test-reporter-destination";
const TIME_REPORTER = new URL("./time-report.mjs", import.meta.url).href;
const FILE_STOP = new URL("./file-stop.mjs", import.meta.url).href;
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

/** The test files a run given no files takes: node's default files, less the helpers and fixtures set apart. */
function defaultTestFiles(cwd) {
  const inTestFolders = findTestFiles([FOLDER_PATTERN], cwd).filter((file) => !SET_APART.test(file));
  return [...new Set([...findTestFiles([NAMED_PATTERN], cwd), ...inTestFolders])].sort();
}

/** The files named as Node tests that a run of node's default files would silently leave out. */
function missedTestFiles(defaultFiles, cwd) {
  const found = new Set(defaultFiles);
  return findTestFiles([TEST_LIKE_PATTERN], cwd).filter((file) => !found.has(file) && !OTHER_RUNNER_FOLDER.test(file) &&
    !OTHER_RUNNER_IMPORT.test(readFileSync(path.resolve(cwd, file), "utf8")));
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
      const meant = /^\s*network\b/u.test(marker[1]) ? MARKER_FORMS.network : MARKER_FORMS.alone;
      if (index !== top) problems.push(`${file}:${index + 1}: a jskit-test marker belongs on the file's first line.`);
      else if (!reason?.trim()) problems.push(`${file}:${index + 1}: write it as ${meant}.`);
      else marked[kind].push({ file, reason: reason.trim() });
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

/**
 * A run of marked files' options: the parallel run's, with each file destination moved beside it and without the
 * shard, which `markedShard` has already applied to those files.
 * @param {string[]} options
 * @param {"alone" | "network"} kind
 */
function markedRunOptions(options, kind) {
  const result = [];
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index];
    if (option === SHARD) index += 1;
    else if (option.startsWith(`${SHARD}=`)) continue;
    else if (option === DESTINATION && index + 1 < options.length) {
      result.push(option, markedDestination(options[index + 1], kind));
      index += 1;
    } else if (option.startsWith(`${DESTINATION}=`)) result.push(`${DESTINATION}=${markedDestination(option.slice(DESTINATION.length + 1), kind)}`);
    else result.push(option);
  }
  return result;
}

/**
 * The marked files (alone or network) of this run's shard (`--test-shard=<index>/<total>`), as node --test picks a
 * shard's files.
 */
function markedShard(files, options) {
  const at = options.findIndex((option) => option === SHARD || option.startsWith(`${SHARD}=`));
  if (at < 0) return files;
  const [index, total] = (options[at] === SHARD ? options[at + 1] : options[at].slice(SHARD.length + 1)).split("/").map(Number);
  return files.filter((_, position) => position % total === index - 1);
}

/**
 * The node --test runs for these arguments: one in parallel within the budget, then the files that must reach an
 * outside service, in parallel too, then the files that must run alone. `guarded` says, for each run, whether its
 * processes get the network guard: all but the run of network files.
 * @param {string[]} args the arguments after `jskit test`
 * @param {{ cwd?: string, concurrency?: number }} [options]
 */
function planTestRuns(args, { cwd = process.cwd(), concurrency = testConcurrency() } = {}) {
  if (args.some((argument) => /^--test-concurrency(?:=|$)/u.test(argument))) {
    throw new Error("jskit test takes the test concurrency from the machine's budget; remove --test-concurrency.");
  }
  const candidates = args.filter((argument) => !argument.startsWith("-"));
  // An argument that matches no file is an option's value (--test-reporter spec) or a typo node reports itself; with
  // none that matches, the run is the default files (defaultTestFiles).
  const matched = new Map(candidates.map((candidate) => [candidate, findTestFiles([candidate], cwd)]));
  const named = [...new Set([...matched.values()].flat())].sort();
  const files = named.length > 0 ? named : defaultTestFiles(cwd);
  const missed = named.length > 0 ? [] : missedTestFiles(files, cwd);
  if (missed.length > 0) {
    throw new Error("jskit test: given no files, node --test runs only the files its default pattern matches " +
      `(${DEFAULT_FILES}), so these test files would never run:\n- ${missed.join("\n- ")}\n` +
      "Rename each to end in .test.js (a database test: <name>.integration.test.js), or name the files to run.");
  }
  const { alone, network, problems } = readMarkedFiles(files, cwd);
  if (problems.length > 0) throw new Error(`jskit test:\n- ${problems.join("\n- ")}`);
  const parallel = ["--test", `--test-concurrency=${concurrency}`];
  if (alone.length < 1 && network.length < 1) {
    // Given no files, node --test is given this run's, since its own default takes the helpers this one leaves out.
    const runs = named.length > 0 ? [[...parallel, ...args]] : files.length > 0 ? [[...parallel, ...args, ...files]] : [];
    return { concurrency, files: files.length, paths: files, alone, network, runs, guarded: runs.map(() => true) };
  }

  const options = args.filter((argument) => !(matched.get(argument)?.length > 0));
  const marked = new Set([...alone, ...network].map((entry) => entry.file));
  const others = files.filter((file) => !marked.has(file));
  const shardNetwork = markedShard(network.map((entry) => entry.file), options);
  const shardAlone = markedShard(alone.map((entry) => entry.file), options);
  const runs = [
    ...(others.length > 0 ? [{ run: [...parallel, ...options, ...others], guarded: true }] : []),
    ...(shardNetwork.length > 0 ? [{ run: [...parallel, ...markedRunOptions(options, "network"), ...shardNetwork], guarded: false }] : []),
    ...(shardAlone.length > 0
      ? [{ run: ["--test", "--test-concurrency=1", ...markedRunOptions(options, "alone"), ...shardAlone], guarded: true }]
      : [])
  ];
  return {
    concurrency,
    // The most files running at once: the guarded ones, then the network ones, each run in parallel.
    files: Math.max(others.length, network.length),
    paths: files,
    alone,
    network,
    runs: runs.map(({ run }) => run),
    guarded: runs.map(({ guarded }) => guarded)
  };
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

/** The files a run of `args` would take, and their count, without running them or preparing a database. */
function listTestFiles(args) {
  const { paths } = planTestRuns(args.filter((argument) => argument !== LIST_OPTION && argument !== DATABASES_OPTION));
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
    throw new Error(`jskit test: ${process.cwd()} holds no test files, so this run would test nothing. Given no files, ` +
      `jskit test runs the files node --test's default pattern matches (${DEFAULT_FILES}). ` +
      "Add the tests, or name the files to run.");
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
  const timesDirectory = mkdtempSync(path.join(os.tmpdir(), "jskit-test-times-"));
  const stops = writeFileStops({ cwd: process.cwd(), files: plan.paths, directory: timesDirectory });
  const collected = plan.runs.map((_run, index) => path.join(timesDirectory, `run-${index}.json`));
  const started = performance.now();
  let exitCode = 0;
  let interrupted = false;
  try {
    for (const [index, run] of plan.runs.entries()) {
      const env = {
        NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || path.resolve(COMPILE_CACHE),
        [STOPS_VARIABLE]: stops,
        ...databases?.env,
        // Its test files, and what they start, reach only this machine and the test database; network files, anywhere.
        ...(plan.guarded[index]
          ? networkGuardEnvironment(process.env, "jskit test")
          : { NODE_OPTIONS: withoutNetworkGuard(process.env.NODE_OPTIONS) })
      };
      const { code, signal } = await runNode([...preload, ...withTimeReporter(run, collected[index])], env);
      if (exitCode === 0) exitCode = code;
      // An interrupted run ends the whole command.
      interrupted = Boolean(signal);
      if (interrupted) break;
    }
    const times = interrupted
      ? null
      : reportTestTimes({ cwd: process.cwd(), collected, directory: timesDirectory, wallMs: performance.now() - started,
        filtered: nodeArgs.some((argument) => TEST_FILTER.test(argument)) });
    if (times) process.stderr.write(times.report);
    if ((times?.overruns.length > 0 || times?.empty.length > 0) && exitCode === 0) exitCode = 1;
    if (shortfall && !interrupted) {
      process.stderr.write(`jskit test: ${shortfall}\njskit test: the run fails: its test databases cost it concurrency.\n`);
      if (exitCode === 0) exitCode = 1;
    }
  } finally {
    // However the run ended, its settings go; its test databases stay for the next run, which restores them. A restore
    // of the run's own that failed fails it.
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

// The longest recorded time first, a file with none (Infinity) before them all; equal times keep their order.
const longestFirst = (first, second) => (first.ms === second.ms ? 0 : first.ms < second.ms ? 1 : -1);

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
    const alone = new Map(plan.alone.map(({ file, reason }) => [file, reason]));
    const network = new Map(plan.network.map(({ file, reason }) => [file, reason]));
    const recorded = readRecordedTimes(group.cwd);
    return plan.paths.map((file) => ({ group, file, alone: alone.get(file), network: network.get(file), ms: recorded[file] ?? Infinity }));
  }).sort(longestFirst);
}

/**
 * Records each group's file times where `jskit test` in its directory reads them, and checks them all as one run: each
 * file against its own group's bound, the whole pool against the bound of this process's directory; a file stopped
 * past its linger bound, and one that declares no tests, are named by their group and path, as `jskit test` names them.
 */
function reportPoolTimes(groups, wallMs) {
  const files = {};
  const fileBounds = {};
  const tests = [];
  const stopped = [];
  const lingered = [];
  const exited = [];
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
    tests.push(...times.tests.map(named));
    stopped.push(...times.stopped.map(named));
    lingered.push(...times.lingered.map(named));
    exited.push(...times.exited.map(named));
    empty.push(...times.empty.map(name));
  }
  if (Object.keys(files).length === 0 && stopped.length === 0 && lingered.length === 0) return null;
  return checkTestTimes({ bounds: { ...readTestTimeBounds(process.cwd()), files: fileBounds }, files, tests, wallMs, stopped,
    lingered, exited, empty });
}

/** All a stream's chunks as one string. */
async function textOf(stream) {
  let text = "";
  for await (const chunk of stream) text += chunk;
  return text;
}

// node:test's run() gives each file's process its own environment (`env`) from Node 24.14.
const POOL_NODE = Object.freeze({ major: 24, minor: 14 });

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
 * `# <group>: <file>`. Then the files that failed, and one time report over every file, each group recording its own
 * files' times. Resolves to the exit code: 1 when a file failed, was stopped or went past a bound.
 * @param {Array<{ name?: string, cwd: string, args?: string[], env?: Record<string, string> }>} groups `name`: by
 *   default, the directory relative to this process's
 */
async function runTestPool(groups) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < POOL_NODE.major || (major === POOL_NODE.major && minor < POOL_NODE.minor)) {
    throw new Error(`runTestPool needs Node ${POOL_NODE.major}.${POOL_NODE.minor} or later, where node:test's run() gives ` +
      `each file its own environment; this is Node ${process.versions.node}.`);
  }
  const { run: runTestFiles } = await import("node:test");
  const { spec } = await import("node:test/reporters");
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
  const timesDirectory = mkdtempSync(path.join(os.tmpdir(), "jskit-test-times-"));
  const runs = new Map(named.map((group, index) => {
    const directory = path.join(timesDirectory, String(index));
    mkdirSync(directory);
    const stops = writeFileStops({ cwd: group.cwd, files: files.filter((entry) => entry.group === group).map(({ file }) => file), directory });
    return [group, { group, directory, stops, collected: [] }];
  }));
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
      execArgv: ["--import", FILE_STOP],
      signal: abort.signal
    }));
    const collected = path.join(run.directory, `run-${run.collected.length}.json`);
    run.collected.push(collected);
    writeFileSync(collected, await textOf(testTimesOf(Readable.from(events), group.cwd)));
    process.stdout.write(`\n# ${pooledName(entry)}\n${await textOf(Readable.from(events).compose(spec()))}`);
    // The run's own summary, as node --test sets its exit code from it: no failed or cancelled test, no other error.
    const summary = events.find((event) => event.type === "test:summary" && !event.data.file)?.data;
    if (!summary || summary.success === false || summary.counts.failed > 0 || summary.counts.cancelled > 0) failed.push(entry);
  }

  // A file whose run could not start or report fails with what went wrong, and the pool goes on with the others.
  function runFileOrFail(entry) {
    return runFile(entry).catch((error) => {
      process.stdout.write(`\n# ${pooledName(entry)}\n${error?.stack ?? error}\n`);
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
    if (failed.length > 0) {
      process.stderr.write(`jskit test: ${failed.length} of ${files.length} test file(s) failed:\n` +
        `${failed.map((entry) => `  ${pooledName(entry)}`).sort().join("\n")}\n`);
      exitCode = 1;
    }
    // An interrupted pool ends with the signal's code, and records no times: its files did not all run.
    if (interruption) return 128 + (os.constants.signals[interruption] ?? 0);
    const times = reportPoolTimes([...runs.values()], performance.now() - started);
    if (times) process.stderr.write(times.report);
    if (times?.overruns.length > 0 || times?.empty.length > 0) exitCode = 1;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    rmSync(timesDirectory, { recursive: true, force: true });
  }
  return exitCode;
}

export { defaultTestFiles, findTestFiles, missedTestFiles, planTestPool, planTestRuns, runTestPool, runTests, withTimeReporter };
