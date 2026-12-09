import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { toPosixPath } from "../files.mjs";
import { EXIT_TOOK_PREFIX, EXITED_PREFIX, GRACE_MIN_MS, GRACE_MS, LINGERED_PREFIX, STOPPED_PREFIX, describeHold } from "./file-stop.mjs";

// How long `jskit test` took, file by file. The node --test reporter below runs beside a run's own reporters and writes
// the run's file and top-level test durations to the file `jskit test` names. After its last run, `jskit test` lists the
// ten slowest files and tests, records each file's time in node_modules/.cache/jskit-test/file-times.json, and fails
// when a file or the whole command went past a coarse bound that only a clearly broken suite reaches: a file waiting
// out its timeouts, a suite that would run for hours. An application whose measured suite needs more writes its own
// bounds in test-time-bounds.json, `{ "runMs": ..., "fileMs": ..., "lingerMs": ..., "graceMs": ..., "files": { "<path>":
// ... } }`, with the measurement. A file that has not finished by a generous multiple of its time is stopped while it
// runs (file-stop.mjs), so one file that never ends fails by name instead of holding up the whole run until a runner's
// own ceiling ends it; so is a file still running `lingerMs` after its last test and after hooks, or whose after hooks
// still run `lingerMs` after its last test, naming what keeps it running, and a file still busy then that ends by itself
// before its stop gets a turn fails the run too. So does a file the run took as a test file that declares no tests, a
// helper or fixture outside the folders `jskit test` sets apart. A file whose process never yields to take its own stop
// is stopped from outside it `graceMs` (a second) later, said to be busy, not yielding to its event loop, and so is one
// still exiting `lingerMs` after it began to, whose exit then has a line of its own; that works on Linux, and on macOS
// by ps, not yet verified on a Mac. The report also says the longest any file's exit took.
const SHOWN = 10;
// Stops a file at twice its bound (at least two seconds, well past any file's start-up), or at ten times its recorded
// time (at least two minutes, more than a cold compile cache or a loaded machine needs), whichever comes first. A file
// with its own bound in test-time-bounds.json is stopped at twice that bound.
const STOP_BOUND_TIMES = 2;
const STOP_BOUND_MIN_MS = 2000;
const STOP_RECORDED_TIMES = 10;
const STOP_RECORDED_MIN_MS = 2 * 60_000;
const BOUNDS_FILE = "test-time-bounds.json";
// The linger bound: a file's process ends within moments of its last test and its after hooks, so one still running
// LINGER_MS later has something open that its tests left running, or is still working. Measured on the office test
// host (27 Nov 2026, every JSKIT workspace's suite, 1221 files three at a time, load 4-12): the longest any suite's
// file lived after its last test was 2.0 s (oidc-issuer-core's backchannel.test.js, whose test leaves a 2 s race timer
// running), then 1.0 s (realtime's providerRuntime.test.js, a 1 s one), 0.2 s in six suites and 0.1 s or less in the
// other 42.
const LINGER_MS = 10_000;
// What a file past the linger bound is told to do: close what its tests left open, finish the work it still does, or
// end what its after hooks wait on.
const CLOSE_WHAT_IS_OPEN = "Close what its tests leave open (an interval, a server, a socket, a child process) in the test or an after hook.";
const FINISH_THE_WORK = "Find the work it still does after its last test and after hooks (work a test or an after hook started " +
  "without waiting for it) and finish it within them.";
const END_THE_WAIT = "Find what its after hooks wait on that never ends (a server's open connections, a child process, a promise " +
  "nothing settles) and end it.";
// What a file stopped from outside, never yielding, is told to do: end the work that holds its event loop, in a test or
// in an after hook.
const BLOCKING = "(a synchronous loop, a microtask loop, a blocking call such as execSync or spawnSync)";
const END_THE_BUSY_TEST = `Find what keeps its process busy without yielding ${BLOCKING}, which no timeout can interrupt, and make it end or yield.`;
const END_THE_BLOCKING_HOOK = `Find the work its after hooks do without yielding ${BLOCKING} and make it end, or run it asynchronously and await it.`;
const END_THE_BLOCKING_EXIT = "Find what its process.on(\"exit\") listeners do that never ends (a blocking call such as execFileSync or " +
  "spawnSync) and end it, or do that work in an after hook.";
const DEFAULT_BOUNDS = Object.freeze({
  runMs: 45 * 60_000, fileMs: 10 * 60_000, lingerMs: LINGER_MS, graceMs: GRACE_MS, files: Object.freeze({})
});
const FILE_TIMES = path.join("node_modules", ".cache", "jskit-test", "file-times.json");

const seconds = (ms) => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${(ms / 1000).toFixed(1)} s`);

/** @param {AsyncIterable<{ type: string, data: any }>} source node --test's events */
export default async function* collectTestTimes(source) {
  yield* testTimesOf(source, process.cwd());
}

/**
 * What collectTestTimes writes, for events of files whose paths are relative to `cwd`: the run's directory, which is
 * not this process's in jskit test's pool.
 * @param {AsyncIterable<{ type: string, data: any }>} source
 * @param {string} cwd
 */
async function* testTimesOf(source, cwd) {
  const relative = (file) => toPosixPath(path.relative(cwd, file));
  const files = {};
  const tests = [];
  // Files that skipped a test: their time says little about how long they take when every test runs.
  const skipped = new Set();
  // Files that passed declaring neither a test nor a suite.
  const empty = new Set();
  for await (const event of source) {
    if (event.type === "test:summary" && event.data.file) {
      files[relative(event.data.file)] = event.data.duration_ms;
      const { counts } = event.data;
      if (event.data.success && counts?.tests === 0 && counts.suites === 0) empty.add(relative(event.data.file));
    } else if ((event.type === "test:pass" || event.type === "test:fail") && event.data.file) {
      if (event.data.skip != null && event.data.skip !== false) skipped.add(relative(event.data.file));
      if (event.data.nesting === 0) {
        tests.push({ file: relative(event.data.file), name: event.data.name, ms: event.data.details?.duration_ms ?? 0 });
      }
    }
  }
  yield `${JSON.stringify({ files, tests, skipped: [...skipped], empty: [...empty] })}\n`;
}

/** Each file's last recorded time in `cwd`, in milliseconds by its path relative to `cwd`; none before a first run. */
function readRecordedTimes(cwd) {
  const record = path.join(cwd, FILE_TIMES);
  return existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : {};
}

/** The application's bounds over JSKIT's defaults; each must be a positive number of milliseconds. */
function readTestTimeBounds(cwd) {
  const file = path.join(cwd, BOUNDS_FILE);
  if (!existsSync(file)) return DEFAULT_BOUNDS;
  const own = JSON.parse(readFileSync(file, "utf8"));
  const bounds = { ...DEFAULT_BOUNDS, ...own, files: { ...own.files } };
  for (const [name, ms] of [["runMs", bounds.runMs], ["fileMs", bounds.fileMs], ["lingerMs", bounds.lingerMs], ["graceMs", bounds.graceMs],
    ...Object.entries(bounds.files)]) {
    if (!(Number.isFinite(ms) && ms > 0)) throw new Error(`${BOUNDS_FILE}: ${name} must be a positive number of milliseconds.`);
  }
  // Its own stop always gets one of the watch's looks before the stop from outside.
  if (bounds.graceMs < GRACE_MIN_MS) throw new Error(`${BOUNDS_FILE}: graceMs must be at least ${GRACE_MIN_MS} ms, two of the outside stop's looks.`);
  return bounds;
}

/**
 * When a file still running is stopped, and why: twice its bound, or ten times its recorded time when that comes first.
 * @param {{ bound: number, recorded?: number }} times milliseconds; `recorded` is the file's last time, if any
 * @returns {{ ms: number, reason: string }}
 */
function fileStop({ bound, recorded }) {
  const byBound = Math.max(STOP_BOUND_MIN_MS, STOP_BOUND_TIMES * bound);
  const byRecorded = recorded > 0 ? Math.max(STOP_RECORDED_MIN_MS, STOP_RECORDED_TIMES * recorded) : Infinity;
  return byRecorded < byBound
    ? { ms: byRecorded, reason: `past ten times its last time of ${seconds(recorded)}` }
    : { ms: byBound, reason: `past twice its ${seconds(bound)} bound` };
}

/**
 * Writes when each of the run's files is stopped, keyed by its absolute path, for file-stop.mjs, how long after its
 * last test and after hooks, and its after hooks after its last test (`lingerMs`, the same for every file), and how long
 * past those times `jskit test` stops it from outside when it has not stopped itself (`graceMs`); returns the file.
 * @param {{ cwd: string, files: string[], directory: string }} options `files`: the run's test files, relative to cwd
 */
function writeFileStops({ cwd, files, directory }) {
  const bounds = readTestTimeBounds(cwd);
  const recorded = readRecordedTimes(cwd);
  const stops = Object.fromEntries(files.map((file) => [
    path.resolve(cwd, file),
    // A file's own bound is the application's measured statement of its time, so it alone sets the stop.
    {
      file,
      ...fileStop(file in bounds.files ? { bound: bounds.files[file] } : { bound: bounds.fileMs, recorded: recorded[file] }),
      lingerMs: bounds.lingerMs,
      graceMs: bounds.graceMs
    }
  ]));
  const stopsFile = path.join(directory, "file-stops.json");
  writeFileSync(stopsFile, JSON.stringify(stops));
  return stopsFile;
}

/**
 * The slowest files and tests of a `jskit test` command against its bounds, the bounds it went past, and the files it
 * took that declare no tests.
 * @param {{ bounds: { runMs: number, fileMs: number, lingerMs?: number, files: Record<string, number> },
 *   files: Record<string, number>, tests: Array<{ file: string, name: string, ms: number }>, wallMs: number,
 *   stopped?: Array<{ file: string, ms: number, reason: string, outside?: boolean }>,
 *   lingered?: Array<{ file: string, ms: number, resources: string[] | null, afterHooks?: boolean, exiting?: boolean }>,
 *   exited?: Array<{ file: string, ms: number }>, exitTook?: Array<{ file: string, ms: number }>, empty?: string[] }} times
 *   `stopped`: the files stopped while running
 *   (`outside`: from outside their process, which never yielded); `lingered`: those stopped after their last test and
 *   after hooks, or while their after hooks still ran (`afterHooks`), or while their process exited (`exiting`), with
 *   what was still open (null: stopped from outside, never yielding; `atLeast`: an exit whose start was not recorded);
 *   `exited`: how long after its last test and after hooks each other file's process ended, failing one past
 *   `lingerMs`, which was still busy then with nothing holding it open; `exitTook`: how long each file's exit took, from
 *   its exit listeners to its end, as the stop from outside saw it; `empty`: the files that passed declaring no tests,
 *   which fail too
 */
function checkTestTimes({ bounds, files, tests, wallMs, stopped = [], lingered = [], exited = [], exitTook = [], empty = [] }) {
  const rows = Object.entries(files).map(([name, ms]) => ({ name, ms, bound: bounds.files[name] ?? bounds.fileMs }));
  const ended = new Set([...stopped, ...lingered].map((stop) => stop.file));
  const lingerMs = bounds.lingerMs ?? LINGER_MS;
  const overruns = [
    ...stopped.map((stop) => `${stop.file} was stopped after ${seconds(stop.ms)}, ${stop.reason}: it did not finish.` +
      `${stop.outside ? ` ${END_THE_BUSY_TEST}` : ""}`),
    // Held open, its after hooks wait on something; with nothing open, or never yielding, they are busy.
    ...lingered.map((stop) => (stop.exiting
      ? `${stop.file} was still exiting ${stop.atLeast ? "at least " : ""}${seconds(stop.ms)} after its process began to exit, and it was stopped, ` +
        `${describeHold(stop.resources)}. ${END_THE_BLOCKING_EXIT}`
      : stop.afterHooks
      ? `${stop.file}'s after hooks still ran ${seconds(stop.ms)} after its last test, and it was stopped, ` +
        `${describeHold(stop.resources)}. ${stop.resources?.length > 0 ? END_THE_WAIT : END_THE_BLOCKING_HOOK}`
      : `${stop.file} outlived its last test and after hooks by ${seconds(stop.ms)} and was stopped, ` +
        `${describeHold(stop.resources)}. ${stop.resources?.length > 0 ? CLOSE_WHAT_IS_OPEN : FINISH_THE_WORK}`)),
    // Its stop never got a turn: the process was still working when the bound passed, then ended with nothing open.
    ...exited.filter((exit) => exit.ms > lingerMs).map((exit) => `${exit.file} ended ${seconds(exit.ms)} after its last ` +
      `test and after hooks, past its ${seconds(lingerMs)} linger bound: busy, not held open. ${FINISH_THE_WORK}`),
    ...rows.filter((row) => row.ms > row.bound && !ended.has(row.name))
      .map((row) => `${row.name} took ${seconds(row.ms)}, past its ${seconds(row.bound)} bound.`)
  ];
  if (wallMs > bounds.runMs) overruns.push(`The run took ${seconds(wallMs)}, past its ${seconds(bounds.runMs)} bound.`);
  const lines = [
    `jskit test: ${rows.length} test file(s) in ${seconds(wallMs)} (bound ${seconds(bounds.runMs)}); the slowest, time / bound:`,
    ...rows.sort((a, b) => b.ms - a.ms).slice(0, SHOWN).map((row) => `  ${seconds(row.ms)} / ${seconds(row.bound)}  ${row.name}`),
    "jskit test: the slowest tests:",
    ...[...tests].sort((a, b) => b.ms - a.ms).slice(0, SHOWN)
      .map((entry) => `  ${seconds(entry.ms)}  ${entry.file}: ${entry.name.slice(0, 120)}`)
  ];
  const longest = [...exited].sort((a, b) => b.ms - a.ms)[0];
  if (longest) {
    lines.push(`jskit test: the longest a file's process lived after its last test and after hooks, time / bound: ` +
      `${seconds(longest.ms)} / ${seconds(lingerMs)}  ${longest.file}`);
  }
  const slowestExit = [...exitTook].sort((a, b) => b.ms - a.ms)[0];
  if (slowestExit) {
    lines.push(`jskit test: the longest a file's process took to exit (its exit listeners and Node's own exit work, to a ` +
      `quarter second), time / bound: ${seconds(slowestExit.ms)} / ${seconds(lingerMs)}  ${slowestExit.file}`);
  }
  if (empty.length > 0) {
    lines.push(
      `jskit test: ${empty.length} file(s) it takes as test files declare no tests: move each under a support/ or ` +
        "fixtures/ folder, named as no test file is (test.js, test-*, *.test.*, *_test.*, *-test.*), or give it its tests.",
      ...empty.map((file) => `  ${file}`)
    );
  }
  if (overruns.length > 0) {
    lines.push(
      "jskit test: past a time bound, so something is clearly broken:",
      ...overruns.map((overrun) => `  ${overrun}`),
      `Find what got slow and fix it; raise a bound in ${BOUNDS_FILE} only when the work itself grew, with the measurement.`
    );
  }
  return { overruns, empty, report: `${lines.join("\n")}\n` };
}

/**
 * Reads what the runs' reporters wrote, which files file-stop.mjs stopped and how long after its last test and after
 * hooks each other file's process ended, and records each finished file's time for the next command (a stopped file, one that
 * skipped a test, and every file of a run filtered to some of its tests keep the time they last finished all their
 * tests in, since the next stop is reckoned from it). A run whose reporters were replaced (inside another node --test
 * run) wrote nothing, and has no times unless a file was stopped.
 * @param {{ cwd: string, collected: string[], directory: string, filtered?: boolean }} options
 *   `collected`: the reporters' destination files; `directory`: where the stopped files are written; `filtered`: the run
 *   ran only the tests a name pattern or `only` picked, so a file whose tests it left out declares none it ran
 * @returns {{ files: Record<string, number>, tests: Array<{ file: string, name: string, ms: number }>,
 *   stopped: Array<{ file: string, ms: number, reason: string, outside?: boolean }>,
 *   lingered: Array<{ file: string, ms: number, resources: string[] | null, afterHooks?: boolean, exiting?: boolean,
 *     atLeast?: boolean }>,
 *   exited: Array<{ file: string, ms: number }>, exitTook: Array<{ file: string, ms: number }>,
 *   empty: string[] } | null} `empty`: the files that passed declaring no test
 */
function recordTestTimes({ cwd, collected, directory, filtered = false }) {
  const runs = collected.filter((file) => existsSync(file) && readFileSync(file, "utf8").trim())
    .map((file) => JSON.parse(readFileSync(file, "utf8")));
  const written = readdirSync(directory).sort();
  const read = (prefix) => written.filter((name) => name.startsWith(prefix))
    .map((name) => JSON.parse(readFileSync(path.join(directory, name), "utf8")));
  const stopped = read(STOPPED_PREFIX);
  const lingered = read(LINGERED_PREFIX);
  const files = Object.assign({}, ...runs.map((run) => run.files));
  if (Object.keys(files).length === 0 && stopped.length === 0 && lingered.length === 0) return null;
  const unrepresentative = new Set([...stopped, ...lingered].map((stop) => stop.file)
    .concat(runs.flatMap((run) => run.skipped ?? [])));
  const finished = filtered ? {} : Object.fromEntries(Object.entries(files).filter(([name]) => !unrepresentative.has(name)));
  const record = path.join(cwd, FILE_TIMES);
  const recorded = readRecordedTimes(cwd);
  mkdirSync(path.dirname(record), { recursive: true });
  // Written whole, then renamed, so a command beside this one never reads half a file.
  writeFileSync(`${record}.${process.pid}`, `${JSON.stringify({ ...recorded, ...finished }, null, 2)}\n`);
  renameSync(`${record}.${process.pid}`, record);
  const empty = filtered ? [] : [...new Set(runs.flatMap((run) => run.empty ?? []))].sort();
  return { files, tests: runs.flatMap((run) => run.tests), stopped, lingered, exited: read(EXITED_PREFIX), exitTook: read(EXIT_TOOK_PREFIX), empty };
}

/**
 * Records the run's times (recordTestTimes) and checks them against the bounds in `cwd`.
 * @param {{ cwd: string, collected: string[], directory: string, wallMs: number, filtered?: boolean }} options
 * @returns {{ overruns: string[], empty: string[], report: string } | null}
 */
function reportTestTimes({ cwd, collected, directory, wallMs, filtered = false }) {
  const times = recordTestTimes({ cwd, collected, directory, filtered });
  return times && checkTestTimes({ bounds: readTestTimeBounds(cwd), ...times, wallMs });
}

export {
  BOUNDS_FILE,
  FILE_TIMES,
  checkTestTimes,
  fileStop,
  readRecordedTimes,
  readTestTimeBounds,
  recordTestTimes,
  reportTestTimes,
  testTimesOf,
  writeFileStops
};
