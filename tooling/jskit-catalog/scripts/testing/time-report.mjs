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
// bounds in test-time-bounds.json, `{ "runMs": ..., "fileMs": ..., "lingerMs": ..., "graceMs": ..., "testMs": ...,
// "files": { "<path>": ... }, "browser": { "testMs": ..., "tests": { "<spec>": { "<title>": ... } } } }`, each a number
// of milliseconds or `{ "ms": ..., "measuredMs": ..., "reason": "..." }`: `testMs` is each node test's timeout
// (--test-timeout, unless the command passes its own), and the browser bounds hold each Playwright test when it ends
// (browser-test-times.mjs). One that a change adds or raises carries its reason (plain `jskit check`, testing/runs.mjs),
// and names a file that exists. After a run, the report warns when its files took noticeably longer than the last time
// each ran (timeGrowth). A file that has not finished by a generous multiple of its time is stopped while it runs
// (file-stop.mjs), so one file that never ends fails by name instead of holding up the whole run until a runner's
// own ceiling ends it; so is a file still running `lingerMs` after its last test and after hooks, or whose after hooks
// still run `lingerMs` after its last test, naming what keeps it running, and a file still busy then that ends by itself
// before its stop gets a turn fails the run too. So does a file the run took as a test file that declares no tests, a
// helper or fixture outside the folders `jskit test` sets apart. A file whose process never yields to take its own stop
// is stopped from outside it `graceMs` (a second) later, said to be busy, not yielding to its event loop, and so is one
// still exiting `lingerMs` after it began to, whose exit then has a line of its own; that works on Linux, and on macOS
// by ps, not yet verified on a Mac. The report also says the longest any file's exit took.
const SHOWN = 10;
// A time limit (a test's testMs, a file's bound, the run's runMs, a browser test's budget) is advisory up to
// ADVISORY_TIMES of it: a test, file or run that goes past it prints one warning line (its name, time, limit and how
// many times the limit it took) and passes; one that takes ADVISORY_TIMES its limit or more fails. A limit is measured
// on one machine and held on others, such as a test machine's 2-CPU slot running one file at a time, which take longer
// for the same work; a hang or real slowness still fails. lingerMs and graceMs time how a file's process ends, not its
// work, and hold as they are.
const ADVISORY_TIMES = 3;
// Stops a file at ADVISORY_TIMES its bound, where it fails (at least two seconds, well past any file's start-up), or at
// ten times its recorded time (at least two minutes, more than a cold compile cache or a loaded machine needs),
// whichever comes first. A file with its own bound in test-time-bounds.json is stopped at ADVISORY_TIMES that bound.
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
// What a file is told whose exit, made by its own stop, was stopped from outside: Node joins its thread pool as a
// process exits, so a call a test left running there holds the exit.
const END_THE_POOL_WORK = "It had been stopped, and its exit then waited on work still running in Node's thread pool, which Node waits " +
  "for as a process exits (a file system call that never returns, such as opening a FIFO no process opens to write), or on its " +
  "process.on(\"exit\") listeners: end that work in the test, and make those listeners end.";
// Every test's own bound, node:test's --test-timeout, which `jskit test` passes unless its command passes one. It is low:
// a test that needs more sets its own `{ timeout }`, about twice its longest measured time, with the measurement
// beside it (node:test lets nothing outside a test file give one test a timeout). It bounds a file's top-level `before`
// hooks and a test's subtests with it too (Node 26.5: both fail at it). Measured (CI, 9 Dec 2026): of JSKIT's own
// tests, fourteen took more than 5 s, the slowest 12.6 s.
const TEST_MS = 10_000;
// Every browser test's own bound, Playwright's timeout: Playwright's default. Measured (CI, 9 Dec 2026): of public
// Vibe64's 751 browser tests in six green runs, 723 took under 10 s and 749 under 20 s, the slowest 22.8 s; of JSKIT's
// own 359, 350 took under 10 s, then two at 19.0 and 22.7 s and two at 78 s; a stale locator waits out the 15 s action
// timeout. A test that needs more has its measured exception in `browser.tests`.
const BROWSER_TEST_MS = 30_000;
const DEFAULT_BROWSER = Object.freeze({ testMs: BROWSER_TEST_MS, tests: Object.freeze({}) });
const DEFAULT_BOUNDS = Object.freeze({
  runMs: 45 * 60_000,
  fileMs: 10 * 60_000,
  lingerMs: LINGER_MS,
  graceMs: GRACE_MS,
  testMs: TEST_MS,
  files: Object.freeze({}),
  browser: DEFAULT_BROWSER
});
// The bounds a bounds file sets for the whole suite, beside its entries for files and browser tests.
const SUITE_BOUNDS = Object.freeze(["runMs", "fileMs", "lingerMs", "graceMs", "testMs"]);
// A whole run warns when its files or tests took more than this share and this time more than they did when last
// recorded. Measured (CI, 9 Dec 2026): the summed test time of six green runs of public Vibe64's browser suite varied
// by 9.8% (2170 to 2382 s), of three of JSKIT's own by 19.2% (607 to 723 s); 30 s keeps a small suite's noise quiet.
const GROWTH_SHARE = 0.2;
const GROWTH_MIN_MS = 30_000;
const GROWTH_SHOWN = 5;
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

/**
 * A bound as the file gives it, a number of milliseconds or `{ ms, measuredMs?, reason? }`: its milliseconds. A tool that
 * reads test-time-bounds.json itself takes each bound through this (`@jskit-ai/jskit-catalog/test-time-bounds`), or
 * reads the whole file resolved with readTestTimeBounds().
 */
const boundOf = (entry) => (entry !== null && typeof entry === "object" ? entry.ms : entry);

/**
 * Every bound a bounds file's JSON sets, by name: the suite's (`fileMs`, `browser.testMs`, ...), each file's
 * (`files › <path>`) and each browser test's (`browser › <spec> › <title>`), with its milliseconds, the file it bounds,
 * if any, and its reason. Each may be a number of milliseconds or `{ ms, measuredMs?, reason? }`.
 * @param {object} own
 * @returns {Array<{ name: string, kind: "suite" | "files" | "browser", ms: unknown, file?: string, title?: string,
 *   reason?: string, defaultMs?: number }>} `defaultMs`: JSKIT's default for a suite bound
 */
function boundEntries(own) {
  const browser = own?.browser ?? {};
  const reasonOf = (entry) => (entry !== null && typeof entry === "object" ? entry.reason : undefined);
  const suite = (name, entry, defaultMs) => (entry === undefined ? [] : [{ name, kind: "suite", ms: boundOf(entry), reason: reasonOf(entry), defaultMs }]);
  return [
    ...SUITE_BOUNDS.flatMap((name) => suite(name, own?.[name], DEFAULT_BOUNDS[name])),
    ...suite("browser.testMs", browser.testMs, BROWSER_TEST_MS),
    ...Object.entries(own?.files ?? {}).map(([file, entry]) => ({ name: `files › ${file}`, kind: "files", file, ms: boundOf(entry),
      reason: reasonOf(entry) })),
    ...Object.entries(browser.tests ?? {}).flatMap(([file, tests]) => Object.entries(tests ?? {})
      .map(([title, entry]) => ({ name: `browser › ${file} › ${title}`, kind: "browser", file, title, ms: boundOf(entry),
        reason: reasonOf(entry) })))
  ];
}

/**
 * How a time counts against its limit: null within it (`ms` above `limit` is past it, or at it too with `atLimit`);
 * "warning" past it by less than ADVISORY_TIMES; "failure" at ADVISORY_TIMES or more.
 * @param {number} ms
 * @param {number} limit
 * @param {{ atLimit?: boolean }} [options]
 * @returns {"warning" | "failure" | null}
 */
function overLimit(ms, limit, { atLimit = false } = {}) {
  if (!(atLimit ? ms >= limit : ms > limit)) return null;
  return ms < ADVISORY_TIMES * limit ? "warning" : "failure";
}

/** The one line a time past its limit, short of failing, prints: "warning: <name> took 0.8 s, past its 0.5 s limit (×1.5)". */
function warningLine({ name, ms, limit }) {
  return `warning: ${name} took ${seconds(ms)}, past its ${seconds(limit)} limit (×${(ms / limit).toFixed(1)})`;
}

/**
 * The application's bounds over JSKIT's defaults, each a positive number of milliseconds: `files` by path, and
 * `browser.tests` by spec path and test title (its describe titles and its own, joined by " › ").
 * @param {object} own the bounds file's JSON
 */
function resolveTestTimeBounds(own) {
  for (const entry of boundEntries(own)) {
    if (!(Number.isFinite(entry.ms) && entry.ms > 0)) {
      throw new Error(`${BOUNDS_FILE}: ${entry.name} must be a positive number of milliseconds.`);
    }
  }
  // Its own stop always gets one of the watch's looks before the stop from outside.
  if (own.graceMs !== undefined && boundOf(own.graceMs) < GRACE_MIN_MS) {
    throw new Error(`${BOUNDS_FILE}: graceMs must be at least ${GRACE_MIN_MS} ms, two of the outside stop's looks.`);
  }
  const browser = own.browser ?? {};
  const resolved = (entries) => Object.fromEntries(Object.entries(entries ?? {}).map(([name, entry]) => [name, boundOf(entry)]));
  // Frozen through, as JSKIT's defaults are, whichever a caller gets.
  return Object.freeze({
    ...DEFAULT_BOUNDS,
    ...Object.fromEntries(SUITE_BOUNDS.filter((name) => own[name] !== undefined).map((name) => [name, boundOf(own[name])])),
    files: Object.freeze(resolved(own.files)),
    browser: Object.freeze({
      testMs: browser.testMs === undefined ? BROWSER_TEST_MS : boundOf(browser.testMs),
      tests: Object.freeze(Object.fromEntries(Object.entries(browser.tests ?? {}).map(([file, tests]) => [file, Object.freeze(resolved(tests))])))
    })
  });
}

/** The application's bounds in `cwd` over JSKIT's defaults (resolveTestTimeBounds). */
function readTestTimeBounds(cwd) {
  const file = path.join(cwd, BOUNDS_FILE);
  if (!existsSync(file)) return DEFAULT_BOUNDS;
  return resolveTestTimeBounds(JSON.parse(readFileSync(file, "utf8")));
}

/**
 * The bounds `current` adds, or raises above what `previous` set, without a reason of their own: the measured
 * exceptions only shrink without one. A raise needs a reason other than the one the bound had; a suite bound
 * `previous` leaves unset is compared with JSKIT's default. Lowering or removing a bound needs none, nor does a new entry
 * that only tightens the default it had at the base (a file's at or below fileMs, a browser test's at or below
 * browser.testMs, as `previous` set them), nor one moved unchanged to a renamed file's path (an entry `previous` had
 * that `current` lacks, of the same kind, title, bound and reason, for a file that no longer exists).
 * @param {object} previous the bounds file's JSON at the base it is compared with ({} when it had none)
 * @param {object} current the bounds file's JSON now
 * @param {{ exists?: (file: string) => boolean }} [options] whether a file an entry names exists now
 * @returns {Array<{ name: string, ms: unknown, raised: boolean, keptReason: boolean }>} `raised`: above what it was;
 *   `keptReason`: raised with the reason it had
 */
function unexplainedBounds(previous, current, { exists = () => false } = {}) {
  const reasonOf = (entry) => String(entry?.reason ?? "").trim();
  const before = new Map(boundEntries(previous).map((entry) => [entry.name, entry]));
  const now = boundEntries(current);
  const names = new Set(now.map((entry) => entry.name));
  const removed = [...before.values()].filter((entry) => !names.has(entry.name) && entry.file && !exists(entry.file));
  const defaults = {
    files: boundOf(previous?.fileMs) ?? DEFAULT_BOUNDS.fileMs,
    browser: boundOf(previous?.browser?.testMs) ?? BROWSER_TEST_MS
  };
  const unexplained = [];
  for (const entry of now) {
    const was = before.get(entry.name);
    const reason = reasonOf(entry);
    if (was) {
      if (!(entry.ms <= was.ms) && (!reason || reason === reasonOf(was))) {
        unexplained.push({ ...entry, raised: true, keptReason: Boolean(reason) });
      }
    } else if (entry.kind === "suite") {
      if (!(entry.ms <= entry.defaultMs) && !reason) unexplained.push({ ...entry, raised: true, keptReason: false });
    } else {
      const moved = removed.findIndex((old) => old.kind === entry.kind && old.title === entry.title && old.ms === entry.ms &&
        reasonOf(old) === reason);
      if (moved >= 0) removed.splice(moved, 1);
      else if (!(entry.ms <= defaults[entry.kind]) && !reason) unexplained.push({ ...entry, raised: false, keptReason: false });
    }
  }
  return unexplained;
}

/**
 * Warning lines when a run's files or tests took noticeably longer in all than the last time each ran
 * (GROWTH_SHARE and GROWTH_MIN_MS more), naming those that grew most; none otherwise. Only those with a recorded time
 * count.
 * @param {{ previous: Record<string, number>, current: Record<string, number>, what: string, prefix: string,
 *   indent?: string }} times `what`: the plural they are named by ("test files", "tests"); `prefix`: the first line's
 *   start; `indent`: each other line's
 */
function timeGrowth({ previous, current, what, prefix, indent = "  " }) {
  const common = Object.keys(current).filter((name) => previous[name] > 0);
  const sum = (times) => common.reduce((total, name) => total + times[name], 0);
  const before = sum(previous);
  const after = sum(current);
  if (!(after - before > GROWTH_MIN_MS && after > before * (1 + GROWTH_SHARE))) return [];
  const grew = common.map((name) => ({ name, ms: current[name] - previous[name] })).filter((row) => row.ms > 0)
    .sort((a, b) => b.ms - a.ms).slice(0, GROWTH_SHOWN);
  return [
    `${prefix}warning: these ${common.length} ${what} took ${seconds(after)} in all, ${Math.round((after / before - 1) * 100)}% ` +
      `more than the ${seconds(before)} they took the last time each ran; grew most:`,
    ...grew.map((row) => `${indent}+${seconds(row.ms)}  ${row.name}`)
  ];
}

/**
 * When a file still running is stopped, and why: ADVISORY_TIMES its bound, or ten times its recorded time when that
 * comes first.
 * @param {{ bound: number, recorded?: number }} times milliseconds; `recorded` is the file's last time, if any
 * @returns {{ ms: number, reason: string }}
 */
function fileStop({ bound, recorded }) {
  const byBound = Math.max(STOP_BOUND_MIN_MS, ADVISORY_TIMES * bound);
  const byRecorded = recorded > 0 ? Math.max(STOP_RECORDED_MIN_MS, STOP_RECORDED_TIMES * recorded) : Infinity;
  return byRecorded < byBound
    ? { ms: byRecorded, reason: `past ten times its last time of ${seconds(recorded)}` }
    : { ms: byBound, reason: `past ${ADVISORY_TIMES} times its ${seconds(bound)} bound` };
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
 * The slowest files and tests of a `jskit test` command against its bounds, the bounds it went ADVISORY_TIMES past, and
 * the files it took that declare no tests; a file, the run, or a test (against its own `limit`, else `testMs`, the
 * timeout node gave it being ADVISORY_TIMES that) past its limit by less prints its warning line.
 * @param {{ bounds: { runMs: number, fileMs: number, lingerMs?: number, files: Record<string, number> },
 *   files: Record<string, number>, tests: Array<{ file: string, name: string, ms: number }>, wallMs: number,
 *   stopped?: Array<{ file: string, ms: number, reason: string, outside?: boolean }>,
 *   lingered?: Array<{ file: string, ms: number, resources: string[] | null, afterHooks?: boolean, exiting?: boolean,
 *     atLeast?: boolean, stopped?: boolean }>,
 *   exited?: Array<{ file: string, ms: number }>, exitTook?: Array<{ file: string, ms: number }>, empty?: string[],
 *   previous?: Record<string, number>, finished?: Record<string, number> }} times
 *   `stopped`: the files stopped while running
 *   (`outside`: from outside their process, which never yielded); `lingered`: those stopped after their last test and
 *   after hooks, or while their after hooks still ran (`afterHooks`), or while their process exited (`exiting`), with
 *   what was still open (null: stopped from outside, never yielding; `atLeast`: an exit whose start was not recorded;
 *   `stopped`: an exit the file's own stop made);
 *   `exited`: how long after its last test and after hooks each other file's process ended, failing one past
 *   `lingerMs`, which was still busy then with nothing holding it open; `exitTook`: how long each file's exit took, from
 *   its exit listeners to its end, as the stop from outside saw it; `empty`: the files that passed declaring no tests,
 *   which fail too; `previous`: each file's time when last recorded, before this run, and `finished`: the times of this
 *   run's files that finished all their tests, which the report warns about when they grew noticeably (timeGrowth)
 */
function checkTestTimes({ bounds, files, tests, wallMs, stopped = [], lingered = [], exited = [], exitTook = [], empty = [],
  previous = {}, finished = {}, testMs }) {
  const rows = Object.entries(files).map(([name, ms]) => ({ name, ms, bound: bounds.files[name] ?? bounds.fileMs }));
  const ended = new Set([...stopped, ...lingered].map((stop) => stop.file));
  const lingerMs = bounds.lingerMs ?? LINGER_MS;
  const overruns = [
    ...stopped.map((stop) => `${stop.file} was stopped after ${seconds(stop.ms)}, ${stop.reason}: it did not finish.` +
      `${stop.outside ? ` ${END_THE_BUSY_TEST}` : ""}`),
    // Held open, its after hooks wait on something; with nothing open, or never yielding, they are busy.
    ...lingered.map((stop) => (stop.exiting
      ? `${stop.file} was still exiting ${stop.atLeast ? "at least " : ""}${seconds(stop.ms)} after its process began to exit, and it was stopped, ` +
        `${describeHold(stop.resources)}. ${stop.stopped ? END_THE_POOL_WORK : END_THE_BLOCKING_EXIT}`
      : stop.afterHooks
      ? `${stop.file}'s after hooks still ran ${seconds(stop.ms)} after its last test, and it was stopped, ` +
        `${describeHold(stop.resources)}. ${stop.resources?.length > 0 ? END_THE_WAIT : END_THE_BLOCKING_HOOK}`
      : `${stop.file} outlived its last test and after hooks by ${seconds(stop.ms)} and was stopped, ` +
        `${describeHold(stop.resources)}. ${stop.resources?.length > 0 ? CLOSE_WHAT_IS_OPEN : FINISH_THE_WORK}`)),
    // Its stop never got a turn: the process was still working when the bound passed, then ended with nothing open.
    ...exited.filter((exit) => exit.ms > lingerMs).map((exit) => `${exit.file} ended ${seconds(exit.ms)} after its last ` +
      `test and after hooks, past its ${seconds(lingerMs)} linger bound: busy, not held open. ${FINISH_THE_WORK}`),
    ...rows.filter((row) => overLimit(row.ms, row.bound) === "failure" && !ended.has(row.name))
      .map((row) => `${row.name} took ${seconds(row.ms)}, past ${ADVISORY_TIMES} times its ${seconds(row.bound)} bound.`)
  ];
  if (overLimit(wallMs, bounds.runMs) === "failure") {
    overruns.push(`The run took ${seconds(wallMs)}, past ${ADVISORY_TIMES} times its ${seconds(bounds.runMs)} bound.`);
  }
  const warnings = [
    ...tests.map((entry) => ({ entry, limit: entry.limit ?? testMs })).filter(({ entry, limit }) => overLimit(entry.ms, limit) === "warning")
      .map(({ entry, limit }) => ({ name: `${entry.file}: ${entry.name.slice(0, 120)}`, ms: entry.ms, limit })),
    ...rows.filter((row) => overLimit(row.ms, row.bound) === "warning" && !ended.has(row.name))
      .map((row) => ({ name: row.name, ms: row.ms, limit: row.bound })),
    ...(overLimit(wallMs, bounds.runMs) === "warning" ? [{ name: "the run", ms: wallMs, limit: bounds.runMs }] : [])
  ];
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
  lines.push(...timeGrowth({ previous, current: finished, what: "test files", prefix: "jskit test: " }));
  if (empty.length > 0) {
    lines.push(
      `jskit test: ${empty.length} file(s) it takes as test files declare no tests: move each under a support/ or ` +
        "fixtures/ folder, named as no test file is (test.js, test-*, *.test.*, *_test.*, *-test.*), or give it its tests.",
      ...empty.map((file) => `  ${file}`)
    );
  }
  lines.push(...warnings.map((warning) => `jskit test: ${warningLine(warning)}`));
  if (overruns.length > 0) {
    lines.push(
      "jskit test: past a time bound, so something is clearly broken:",
      ...overruns.map((overrun) => `  ${overrun}`),
      `Find what got slow and fix it; raise a bound in ${BOUNDS_FILE} only when the work itself grew, with the measurement.`
    );
  }
  return { overruns, empty, warnings, report: `${lines.join("\n")}\n` };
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
 *     atLeast?: boolean, stopped?: boolean }>,
 *   exited: Array<{ file: string, ms: number }>, exitTook: Array<{ file: string, ms: number }>,
 *   empty: string[], finished: Record<string, number>, previous: Record<string, number> } | null} `empty`: the files that
 *   passed declaring no test; `finished`: the times it recorded; `previous`: the record before it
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
  return { files, finished, previous: recorded, tests: runs.flatMap((run) => run.tests), stopped, lingered,
    exited: read(EXITED_PREFIX), exitTook: read(EXIT_TOOK_PREFIX), empty };
}

/**
 * Records the run's times (recordTestTimes) and checks them against the bounds in `cwd`, each test against `testMs`
 * (none when the command gave its own --test-timeout).
 * @param {{ cwd: string, collected: string[], directory: string, wallMs: number, filtered?: boolean, testMs?: number }} options
 * @returns {{ overruns: string[], empty: string[], warnings: Array<{ name: string, ms: number, limit: number }>,
 *   report: string } | null}
 */
function reportTestTimes({ cwd, collected, directory, wallMs, filtered = false, testMs }) {
  const times = recordTestTimes({ cwd, collected, directory, filtered });
  return times && checkTestTimes({ bounds: readTestTimeBounds(cwd), ...times, wallMs, testMs });
}

export {
  ADVISORY_TIMES,
  BOUNDS_FILE,
  BROWSER_TEST_MS,
  FILE_TIMES,
  boundEntries,
  boundOf,
  checkTestTimes,
  fileStop,
  overLimit,
  readRecordedTimes,
  readTestTimeBounds,
  resolveTestTimeBounds,
  timeGrowth,
  unexplainedBounds,
  recordTestTimes,
  reportTestTimes,
  testTimesOf,
  warningLine,
  writeFileStops
};
