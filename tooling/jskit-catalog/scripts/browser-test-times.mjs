import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { toPosixPath } from "./files.mjs";
import { BOUNDS_FILE, readTestTimeBounds, timeGrowth } from "./testing/time-report.mjs";

// A Playwright reporter (browser-tests.mjs adds it beside "list"; `--reporter=list,${REPORTER}` keeps it on the command
// line): every run ends with its slowest tests, their times and budgets, so a test that got slow shows instead of hiding
// inside a longer run, and fails, naming each, a test that went past its budget: test-time-bounds.json's browser.testMs,
// or its own measured exception in browser.tests. The run's own timeout is the largest budget, which only stops a test
// that hangs; so a test is held to its budget here, after it ends, whatever timeout it ran under (its own
// test.setTimeout() or test.slow(), or --timeout). A test is judged by the time Playwright's test timeout covers (its
// beforeEach hooks, its test fixtures' setup and its body; not beforeAll or afterAll hooks or worker fixtures, nor its
// afterEach hooks and fixture teardown, each of which Playwright times on its own) on its last attempt: an earlier
// attempt that failed is Playwright's to report, as flaky. An interrupted or timed-out run reports and keeps its own
// exit status, and records no time.
// TIMES_FILE keeps each test's time from the latest run that ran it (a run of some tests leaves the others' times as
// they were) and which run was the last: a run warns when its tests took noticeably longer in all than the last time
// each ran (timeGrowth), and `jskit test-bounds record --browser` records from the last run the measured exceptions of
// the tests that need one, and drops, after a run of the whole suite, the entries of tests that run did not have.
const REPORTER = "@jskit-ai/jskit-catalog/browser-test-times";
const SLOWEST_REPORTED = 10;
const TIMES_FILE = path.join("node_modules", ".cache", "jskit-browser-tests", "test-times.json");
// Set on the runner process when this reporter runs, which browser-test-teardown.mjs reads.
const ACTIVE = Symbol.for("jskit.browserTestTimes");
// A measured exception is twice the slowest time measured, rounded up to the next 5 s, so the test still stops at about
// twice its normal time; a test whose measured time is more than half its budget gets one.
const MARGIN = 2;
const ROUND_MS = 5000;
// `playwright test`'s options that take a value (1.61), so the word after one is not a file filter, and those that
// select some of the tests.
const VALUE_OPTIONS = new Set(["-c", "--config", "--reporter", "-j", "--workers", "--timeout", "--retries", "--repeat-each",
  "--max-failures", "--output", "--global-timeout", "--trace", "--tsconfig", "--browser", "--update-source-method"]);
const SNAPSHOT_MODES = new Set(["all", "changed", "missing", "none"]);
const SELECTING = /^(?:-g|--grep|--grep-invert|--project|--shard|--only-changed|--last-failed|--test-list|--test-list-invert)(?:=|$)/u;

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

/** A test's title as its budget is keyed: its describe titles and its own, joined by " › ", as Playwright prints them. */
function titleOf(test) {
  const titles = [test.title];
  for (let suite = test.parent; suite && suite.type === "describe"; suite = suite.parent) {
    if (suite.title) titles.unshift(suite.title);
  }
  return titles.join(" › ");
}

/** The Playwright project a test runs in, "" when the config has none of its own. */
function projectOf(test) {
  for (let suite = test.parent; suite; suite = suite.parent) {
    if (suite.type === "project") return suite.title;
  }
  return "";
}

/**
 * Whether a run takes the whole suite: no file, line, grep, project, shard, changed-files or test-list filter on its
 * command line or in its config. A word the command line does not explain (an option this does not know with a value)
 * counts as a filter, so a run is never taken for the whole suite by mistake.
 */
function wholeSuite(config, suite) {
  const everything = (grep) => [grep].flat().every((pattern) => pattern.source === ".*");
  const start = config.argv.indexOf("test");
  if (start < 0) return false;
  const words = config.argv.slice(start + 1);
  for (let index = 0; index < words.length && words[index] !== "--"; index += 1) {
    const word = words[index];
    if (SELECTING.test(word)) return false;
    if (VALUE_OPTIONS.has(word)) index += 1;
    else if (word === "-u" || word === "--update-snapshots") index += SNAPSHOT_MODES.has(words[index + 1]) ? 1 : 0;
    else if (!word.startsWith("-")) return false;
  }
  return config.shard === null && everything(config.grep) && config.grepInvert === null &&
    config.projects.every((project) => everything(project.grep) && project.grepInvert === null) &&
    suite.suites.length === config.projects.length;
}

/** Whether a step is an afterAll hook: its default title, or a titled one whose source line calls afterAll. */
function afterAllHook(step, sources) {
  if (step.category !== "hook") return false;
  if (step.title === "afterAll hook") return true;
  const file = step.location?.file;
  if (!file) return false;
  if (!sources.has(file)) sources.set(file, existsSync(file) ? readFileSync(file, "utf8").split("\n") : []);
  return /\bafterAll\s*\(/u.test(sources.get(file)[step.location.line - 1] ?? "");
}

/**
 * The time a test's timeout covers: its result's duration less the after-hook work it includes, its "After Hooks" step
 * but the afterAll hooks run there, which the duration leaves out.
 */
function coveredMs(result, sources) {
  const afterHooks = (result.steps ?? []).find((step) => step.category === "hook" && step.title === "After Hooks");
  if (!afterHooks) return result.duration;
  const afterAll = (afterHooks.steps ?? []).filter((step) => afterAllHook(step, sources))
    .reduce((total, step) => total + step.duration, 0);
  return Math.max(0, result.duration - Math.max(0, afterHooks.duration - afterAll));
}

/** A test's key in the times file: its project, spec path and title. */
const keyOf = ({ project, file, title }) => `${project ? `[${project}] ` : ""}${file} › ${title}`;

/** A times file: each test's latest `{ project, file, title, ms, status, run }`, and the last run's `{ id, whole }`. */
function readBrowserTestTimes(file) {
  const times = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  return { tests: times.tests ?? [], lastRun: times.lastRun ?? null };
}

/** Each passed test's time by its key, the longest of its entries (a test repeated with --repeat-each). */
function passedTimes(tests) {
  const times = {};
  for (const entry of tests.filter(({ status }) => status === "passed")) times[keyOf(entry)] = Math.max(times[keyOf(entry)] ?? 0, entry.ms);
  return times;
}

/** What a test past its budget is told: its time, its budget, and the fix or how to record a measured exception. */
function overrunMessage({ file, line, title, ms, budget, own }) {
  return `${file}:${line} › ${title} took ${seconds(ms)}, past its ${seconds(budget)} budget ` +
    `(${own ? "its own entry in" : "browser.testMs, else JSKIT's 30 s, in"} ${BOUNDS_FILE}). Find what makes it slow and fix it ` +
    "(a wait for something that never comes, setup it repeats). Only when its work truly needs longer, record its " +
    "measured time: run it with --timeout=0, then npx jskit test-bounds record --browser --reason \"<why its work needs it>\".";
}

class SlowestTests {
  /** @param {{ cwd?: string, output?: { write: (text: string) => unknown } }} [options] the app's directory, and where it prints */
  constructor({ cwd = process.cwd(), output = process.stdout } = {}) {
    this.cwd = cwd;
    this.output = output;
    this.bounds = readTestTimeBounds(this.cwd).browser;
    // Each test's last attempt, by its id (each repeat of a test has its own).
    this.results = new Map();
    this.sources = new Map();
    this.run = { id: `${Date.now()}-${process.pid}`, whole: false };
    this.overruns = 0;
    globalThis[ACTIVE] = true;
  }

  onBegin(config, suite) {
    this.run.whole = wholeSuite(config, suite);
  }

  onTestEnd(test, result) {
    const file = toPosixPath(path.relative(this.cwd, test.location.file));
    const title = titleOf(test);
    const own = this.bounds.tests[file]?.[title];
    this.results.set(test.id, { project: projectOf(test), file, line: test.location.line, title, ms: coveredMs(result, this.sources),
      status: result.status, budget: own ?? this.bounds.testMs, own: own !== undefined });
  }

  onEnd(result = {}) {
    const times = [...this.results.values()];
    if (times.length < 1) return undefined;
    const slowest = [...times].sort((left, right) => right.ms - left.ms).slice(0, SLOWEST_REPORTED);
    const lines = [`[test-time] Slowest ${slowest.length} of ${times.length} tests, time / budget:`];
    for (const { file, line, title, ms, budget, status } of slowest) {
      lines.push(`[test-time]   ${seconds(ms)} / ${seconds(budget)}  ${file}:${line} ${title}${status === "passed" ? "" : ` (${status})`}`);
    }
    const overruns = times.filter((entry) => entry.status !== "skipped" && entry.status !== "interrupted" && entry.ms >= entry.budget);
    const timesFile = path.join(this.cwd, TIMES_FILE);
    const previous = readBrowserTestTimes(timesFile);
    lines.push(...timeGrowth({ previous: passedTimes(previous.tests), current: passedTimes(times), what: "tests", prefix: "[test-time] ",
      indent: "[test-time]   " }));
    if (overruns.length > 0) {
      lines.push(`[test-time] ${overruns.length} test(s) went past their time budget:`, ...overruns.map((entry) => `[test-time]   ${overrunMessage(entry)}`));
    }
    // A run stopped before its end (Ctrl-C, the global timeout) keeps its own exit status and the times already kept.
    const stopped = result.status === "interrupted" || result.status === "timedout";
    if (stopped) lines.push(`[test-time] The run was ${result.status === "timedout" ? "stopped at its global timeout" : "interrupted"}, so it recorded no time.`);
    this.output.write(`${lines.join("\n")}\n`);
    if (stopped) return undefined;
    // This run's tests replace their own earlier times; the others' stay.
    const ran = new Set(times.map(keyOf));
    const tests = [...previous.tests.filter((entry) => !ran.has(keyOf(entry))),
      ...times.map(({ project, file, title, ms, status }) => ({ project, file, title, ms, status, run: this.run.id }))];
    mkdirSync(path.dirname(timesFile), { recursive: true });
    // Written whole, then renamed, so a run beside this one never reads half a file.
    writeFileSync(`${timesFile}.${process.pid}`, `${JSON.stringify({ lastRun: this.run, tests }, null, 2)}\n`);
    renameSync(`${timesFile}.${process.pid}`, timesFile);
    this.overruns = overruns.length;
    return overruns.length > 0 ? { status: "failed" } : undefined;
  }

  // Said again as the run ends, after the list reporter's count of passed tests, so a run failed for its tests' times
  // never ends on a line that reads as passed.
  async onExit() {
    if (this.overruns > 0) {
      this.output.write(`[test-time] ${this.overruns} test(s) went past their time budget (above), so this run failed.\n`);
    }
  }

  printsToStdio() {
    return true;
  }
}

/**
 * Records in `cwd`'s test-time-bounds.json the measured exception of each test of the last run (the one `timesFile`
 * says was last; by default this app's) that passed in more than half its budget: twice its time, the longest of its
 * entries (its projects and repeats), rounded up to the next 5 s, with that time and `reason`. An entry that already
 * allows twice its time is kept; a spec file that no longer exists is left out. After a run of the whole suite, it also
 * drops each browser.tests entry whose test that run did not have (renamed or removed). Returns what it wrote and dropped.
 * @param {{ cwd?: string, reason?: string, timesFile?: string }} options
 * @returns {{ written: Array<{ file: string, title: string, ms: number, measuredMs: number }>,
 *   dropped: Array<{ file: string, title: string }> }}
 */
function recordBrowserBounds({ cwd = process.cwd(), reason = "", timesFile = path.join(cwd, TIMES_FILE) }) {
  if (!existsSync(timesFile)) throw new Error(`jskit test-bounds record: ${timesFile} is not there: run the browser tests first.`);
  const boundsFile = path.join(cwd, BOUNDS_FILE);
  const own = existsSync(boundsFile) ? JSON.parse(readFileSync(boundsFile, "utf8")) : {};
  const { browser } = readTestTimeBounds(cwd);
  const { tests, lastRun } = readBrowserTestTimes(timesFile);
  // A times file an older JSKIT wrote names no last run: all of it is taken, and it is never a whole suite's.
  const latest = lastRun ? tests.filter((entry) => entry.run === lastRun.id) : tests;
  const measured = new Map();
  for (const { file, title, ms, status } of latest) {
    if (status !== "passed" || !existsSync(path.join(cwd, file))) continue;
    const key = JSON.stringify([file, title]);
    measured.set(key, { file, title, ms: Math.max(measured.get(key)?.ms ?? 0, ms) });
  }
  const written = [];
  for (const { file, title, ms } of measured.values()) {
    if (MARGIN * ms <= (browser.tests[file]?.[title] ?? browser.testMs)) continue;
    written.push({ file, title, ms: Math.ceil((MARGIN * ms) / ROUND_MS) * ROUND_MS, measuredMs: ms });
  }
  if (written.length > 0 && !String(reason).trim()) {
    throw new Error("jskit test-bounds record needs --reason \"<why these tests' work needs longer>\": each measured exception says why.");
  }
  for (const { file, title, ms, measuredMs } of written) {
    own.browser ??= {};
    own.browser.tests ??= {};
    own.browser.tests[file] ??= {};
    own.browser.tests[file][title] = { ms, measuredMs, reason: String(reason).trim() };
  }
  const dropped = [];
  if (lastRun?.whole && own.browser?.tests) {
    const ran = new Set(latest.map(({ file, title }) => JSON.stringify([file, title])));
    for (const [file, entries] of Object.entries(own.browser.tests)) {
      for (const title of Object.keys(entries ?? {})) {
        if (ran.has(JSON.stringify([file, title]))) continue;
        delete entries[title];
        dropped.push({ file, title });
      }
      if (Object.keys(entries ?? {}).length < 1) delete own.browser.tests[file];
    }
    if (Object.keys(own.browser.tests).length < 1) delete own.browser.tests;
    if (Object.keys(own.browser).length < 1) delete own.browser;
  }
  if (written.length > 0 || dropped.length > 0) writeFileSync(boundsFile, `${JSON.stringify(own, null, 2)}\n`);
  return { written, dropped };
}

/** `jskit test-bounds record --browser --reason <text> [times file]`: recordBrowserBounds(), saying what it did. */
function runTestBounds(args) {
  const [subcommand, ...rest] = args;
  let browser = false;
  let reason = "";
  let timesFile;
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (argument === "--browser") browser = true;
    else if (argument === "--reason") reason = rest[++index] ?? "";
    else if (argument.startsWith("--reason=")) reason = argument.slice("--reason=".length);
    else if (!argument.startsWith("-") && timesFile === undefined) timesFile = path.resolve(argument);
    else throw new Error(`jskit test-bounds record: unknown argument ${argument}.`);
  }
  if (subcommand !== "record" || !browser) {
    throw new Error("Usage: jskit test-bounds record --browser --reason \"<why>\" [times file]. A node test that needs " +
      "longer than testMs sets its own { timeout }, with its measurement beside it.");
  }
  const { written, dropped } = recordBrowserBounds({ reason, ...(timesFile ? { timesFile } : {}) });
  const lines = [];
  if (written.length > 0) {
    lines.push(`jskit test-bounds: ${written.length} measured exception(s) in ${BOUNDS_FILE}, twice each measured time:`,
      ...written.map((entry) => `  ${seconds(entry.ms)} (measured ${seconds(entry.measuredMs)})  ${entry.file} › ${entry.title}`));
  }
  if (dropped.length > 0) {
    lines.push(`jskit test-bounds: ${dropped.length} entr${dropped.length === 1 ? "y" : "ies"} dropped from ${BOUNDS_FILE}, for ` +
      "tests the last run, of the whole suite, did not have:", ...dropped.map((entry) => `  ${entry.file} › ${entry.title}`));
  }
  if (lines.length < 1) lines.push(`jskit test-bounds: no test of the last run took more than half its budget; ${BOUNDS_FILE} is unchanged.`);
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

export default SlowestTests;
export { ACTIVE, REPORTER, TIMES_FILE, recordBrowserBounds, runTestBounds };
