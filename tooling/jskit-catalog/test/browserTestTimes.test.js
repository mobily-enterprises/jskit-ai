import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import SlowestTests, { recordBrowserBounds } from "../scripts/browser-test-times.mjs";
import { browserTestConfig } from "../scripts/browser-tests.mjs";

const JSKIT = fileURLToPath(new URL("../scripts/jskit.mjs", import.meta.url));
const PLAYWRIGHT = path.dirname(createRequire(import.meta.url).resolve("@playwright/test/package.json"));
const SPEC = "tests/e2e/waits.spec.mjs";
const TEARDOWN_SPEC = "tests/e2e/teardown.spec.mjs";
const AFTER_ALL_SPEC = "tests/e2e/after-all.spec.mjs";
// Declares its one test only with SHOW_TIMEOUT set, so the other runs have none of it.
const TIMEOUT_SPEC = "tests/e2e/timeout.spec.mjs";
const MANAGED = "http://127.0.0.1:9";
// Where each run leaves its tests' times, which the next run and `jskit test-bounds record` read.
const TIMES_FILE = path.join("node_modules", ".cache", "jskit-browser-tests", "test-times.json");

// An app whose browser tests each get 0.3 s, but two with measured exceptions: "for its measured work" 5 s, which its
// 0.8 s of work keeps within, and "past its measured work" 0.4 s, which its 1.3 s goes past by more than 3 times. A
// third test takes 1 s with no exception, a fourth ends in 0.05 s before an afterEach hook of 0.8 s, and a fifth takes
// 1 s before an afterAll hook of 0.8 s; each test past its budget is past 3 times it, so it fails the run. A third entry
// names a test since renamed. A managed run (PLAYWRIGHT_BASE_URL) starts no servers, and no
// test opens a page.
const PROJECT = {
  "playwright.config.mjs": `import { browserTestConfig } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../scripts/browser-tests.mjs",
    import.meta.url))).href)};
export default browserTestConfig({ testDir: "./tests/e2e" });
`,
  [SPEC]: "import { test } from \"@playwright/test\";\n" +
    // jskit-test: fixed-wait - the work and hook times these stand-in tests simulate, which their budgets are checked against
    `const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
test.describe("waits", () => {
  test("past its budget", async () => {
    await wait(${1000});
  });
  test("for its measured work", async () => {
    await wait(${800});
  });
  test("past its measured work", async () => {
    await wait(${1300});
  });
});
`,
  [TEARDOWN_SPEC]: "import { test } from \"@playwright/test\";\n" +
    // jskit-test: fixed-wait - the work and hook times these stand-in tests simulate, which their budgets are checked against
    `const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
test.afterEach(async () => {
  await wait(${800});
});
test("ends before its slow teardown", async () => {
  await wait(${50});
});
`,
  [AFTER_ALL_SPEC]: "import { test } from \"@playwright/test\";\n" +
    // jskit-test: fixed-wait - the work and hook times these stand-in tests simulate, which their budgets are checked against
    `const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
test.afterAll(async () => {
  await wait(${800});
});
test("works before a slow afterAll", async () => {
  await wait(${1000});
});
`,
  [TIMEOUT_SPEC]: `import { test } from "@playwright/test";
if (process.env.SHOW_TIMEOUT) test("says its timeout", () => console.log(\`its timeout: \${test.info().timeout} ms\`));
`,
  "test-time-bounds.json": {
    browser: {
      testMs: 300,
      tests: {
        [SPEC]: {
          "waits › for its measured work": { ms: 5000, measuredMs: 800, reason: "a stand-in's work" },
          "waits › past its measured work": { ms: 400, measuredMs: 200, reason: "a stand-in's work, once shorter" },
          "waits › since renamed": { ms: 5000, measuredMs: 900, reason: "a stand-in's work" }
        }
      }
    }
  }
};

let root;
let first;

/** `node <args>` in the project (or `cwd`), as a person runs it, outside this run's own test context: its exit code and output. */
async function run(args, { cwd = root, more = {} } = {}) {
  const env = { ...process.env, PLAYWRIGHT_BASE_URL: MANAGED, ...more };
  for (const name of ["NODE_TEST_CONTEXT", "JSKIT_TEST_FILE_STOPS", "PLAYWRIGHT_WORKERS", "PLAYWRIGHT_PORT", "PLAYWRIGHT_WORKER_TARGETS",
    "PLAYWRIGHT_STORAGE_STATE", "TEST_PARALLEL_INDEX"]) {
    delete env[name];
  }
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
  const timer = setTimeout(() => process.kill(-child.pid, "SIGKILL"), 60_000);
  try {
    const [code] = await once(child, "exit");
    return { code, output };
  } finally {
    clearTimeout(timer);
  }
}

const playwright = (...args) => run([path.join(PLAYWRIGHT, "cli.js"), "test", ...args]);

async function writeProject(directory, files) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await writeFile(path.join(directory, file), typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
}

// Its own timeout, about twice its longest (jskit test gives a hook 10 s): one Playwright run of five tests.
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "jskit-browser-times-"));
  await writeProject(root, PROJECT);
  await mkdir(path.join(root, "node_modules", "@playwright"), { recursive: true });
  await symlink(PLAYWRIGHT, path.join(root, "node_modules", "@playwright", "test"));
  first = await playwright();
}, { timeout: 30_000 });

after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("a browser test at 3 times its budget or more fails the run by name, saying its time, its budget and how to fix it or record a measured exception", () => {
  assert.equal(first.code, 1, first.output);
  assert.match(first.output, /\[test-time\] 3 test\(s\) went past their time budget:/u);
  assert.match(first.output, /\[test-time\] {3}tests\/e2e\/waits\.spec\.mjs:4 › waits › past its budget took 1\.\d s, past 3 times its 0\.3 s budget \(browser\.testMs, else JSKIT's 30 s, in test-time-bounds\.json\)\. Find what makes it slow and fix it .*Only when its work truly needs longer, record its measured time: run it with --timeout=0, then npx jskit test-bounds record --browser --reason "<why its work needs it>"\./u);
  assert.match(first.output, /\[test-time\] {3}tests\/e2e\/waits\.spec\.mjs:10 › waits › past its measured work took 1\.\d s, past 3 times its 0\.4 s budget \(its own entry in test-time-bounds\.json\)\./u);
  // Said again as the run ends, after the list reporter's count.
  assert.match(first.output.trim().split("\n").at(-1), /^\[test-time\] 3 test\(s\) went past their time budget \(above\), so this run failed\.$/u);
});

test("a browser test with its own measured exception is held to it, and passes where the same work without one fails; the run's timeout, 3 times the largest budget, only stops a test that hangs", () => {
  assert.match(first.output, /✓ +\d+ tests\/e2e\/waits\.spec\.mjs:7:\d+ › waits › for its measured work/u);
  assert.doesNotMatch(first.output, /for its measured work took/u);
  assert.match(first.output, /past its budget took/u);
  // 3 times the largest budget, 5 s: a test past its budget by less than 3 times it runs to its end, and passes.
  assert.equal(browserTestConfig({ cwd: root, environment: { PLAYWRIGHT_BASE_URL: MANAGED } }).timeout, 15_000);
});

test("a browser test is held to the time its timeout covers: not its afterEach hooks, and its body even when an afterAll hook follows", () => {
  assert.match(first.output, /\[test-time\] {3}0\.\d s \/ 0\.3 s {2}tests\/e2e\/teardown\.spec\.mjs:6 ends before its slow teardown\n/u);
  assert.doesNotMatch(first.output, /ends before its slow teardown took/u);
  assert.match(first.output, /\[test-time\] {3}tests\/e2e\/after-all\.spec\.mjs:6 › works before a slow afterAll took 1\.\d s, past 3 times its 0\.3 s budget/u);
});

test("every browser run ends with its slowest tests, each time against its budget", () => {
  assert.match(first.output, /\[test-time\] Slowest 5 of 5 tests, time \/ budget:\n\[test-time\] {3}1\.\d s \/ 0\.4 s {2}tests\/e2e\/waits\.spec\.mjs:10 waits › past its measured work\n/u);
  assert.match(first.output, /\[test-time\] {3}0\.\d s \/ 5\.0 s {2}tests\/e2e\/waits\.spec\.mjs:7 waits › for its measured work\n/u);
  assert.match(first.output, /\[test-time\] {3}1\.\d s \/ 0\.3 s {2}tests\/e2e\/waits\.spec\.mjs:4 waits › past its budget\n/u);
});

test("a run whose command line replaced JSKIT's reporter says so, loudly, naming how to keep it", async () => {
  const listed = await playwright("--reporter=list", TEARDOWN_SPEC);
  assert.match(listed.output, /\[test-time\] WARNING: JSKIT's browser test time reporter did not run .*so no test was held to its time budget and no time was recorded\. Keep it: --reporter=list,@jskit-ai\/jskit-catalog\/browser-test-times,/u);
  assert.doesNotMatch(first.output, /WARNING/u);
  // That run recorded no time, so record will not take the run before it for it.
  const stale = await run([JSKIT, "test-bounds", "record", "--browser", "--reason", "measured"]);
  assert.notEqual(stale.code, 0);
  assert.match(stale.output, /the last browser run \(Playwright's .*\.last-run\.json, .*\) recorded no times: JSKIT's time reporter did not run in it .*--reporter=list,@jskit-ai\/jskit-catalog\/browser-test-times, then record\./u);
});

// Its own timeout, about twice its longest (jskit test gives a test 10 s): three Playwright runs and three of jskit.
test("jskit test-bounds record --browser, after a --timeout=0 run, writes the measured exception of each test of that run past half its budget, raising one it had, and names, never removing, the entries that run did not see", { timeout: 45_000 }, async () => {
  // A run of some tests: only they are recorded (not the afterAll spec's test, which the first run measured).
  const some = await playwright("--timeout=0", SPEC, "-g", "past its");
  assert.equal(some.code, 1, some.output);
  const refused = await run([JSKIT, "test-bounds", "record", "--browser"]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.output, /needs --reason/u);
  const recorded = await run([JSKIT, "test-bounds", "record", "--browser", "--reason", "it waits for a stand-in's work"]);
  assert.equal(recorded.code, 0, recorded.output);
  assert.match(recorded.output, /^jskit test-bounds: 2 measured exception\(s\) in test-time-bounds\.json, twice each measured time:\n/u);
  assert.doesNotMatch(recorded.output, /after-all/u);
  let { browser } = JSON.parse(await readFile(path.join(root, "test-time-bounds.json"), "utf8"));
  assert.ok(browser.tests[SPEC]["waits › since renamed"], "kept after a run of some tests");
  // Each measured time is the work's own, which --timeout=0 let run to its end (a timer may wake a millisecond early).
  const entry = (title, work) => {
    const { ms, measuredMs, reason } = browser.tests[SPEC][title];
    return { ms, measured: measuredMs >= work - 50 ? true : measuredMs, reason };
  };
  assert.deepEqual(entry("waits › past its budget", 1000), { ms: 5000, measured: true, reason: "it waits for a stand-in's work" });
  // The test whose 0.4 s exception its work outgrew gets twice its time now, with the new reason.
  assert.deepEqual(entry("waits › past its measured work", 1300), { ms: 5000, measured: true, reason: "it waits for a stand-in's work" });
  // The entry already there allows twice its time, so it stays as it was.
  assert.deepEqual(browser.tests[SPEC]["waits › for its measured work"], { ms: 5000, measuredMs: 800, reason: "a stand-in's work" });
  // A run of every spec: its afterAll spec's test gets its exception, and the renamed test's entry is named, and kept.
  const every = await playwright("--timeout=0");
  assert.equal(every.code, 1, every.output);
  const named = await run([JSKIT, "test-bounds", "record", "--browser", "--reason", "it waits for a stand-in's work"]);
  assert.equal(named.code, 0, named.output);
  assert.match(named.output, /1 measured exception\(s\) .*\n.* {2}tests\/e2e\/after-all\.spec\.mjs › works before a slow afterAll\n/u);
  assert.match(named.output, /1 entry of test-time-bounds\.json not seen in the last run: remove it by hand if the test was renamed or deleted .*:\n {2}tests\/e2e\/waits\.spec\.mjs › waits › since renamed\n/u);
  ({ browser } = JSON.parse(await readFile(path.join(root, "test-time-bounds.json"), "utf8")));
  assert.deepEqual(Object.keys(browser.tests[SPEC]).sort(),
    ["waits › for its measured work", "waits › past its budget", "waits › past its measured work", "waits › since renamed"]);
  const passing = await playwright();
  assert.equal(passing.code, 0, passing.output);
});

test("a run stopped at its global timeout records nothing, and record says that, not that a reporter was left out", async () => {
  const stopped = await playwright("--global-timeout=1500", SPEC);
  assert.notEqual(stopped.code, 0, stopped.output);
  assert.match(stopped.output, /\[test-time\] The run was stopped at its global timeout, so it recorded no time\./u);
  const refused = await run([JSKIT, "test-bounds", "record", "--browser", "--reason", "measured"]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.output, /the last browser run recorded nothing \(it was stopped at its global timeout\): run the tests to measure again, then record\./u);
  assert.doesNotMatch(refused.output, /--reporter/u);
});

test("a run stopped at its global timeout before any test ended (its workers still starting) says so too, and records nothing", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "jskit-browser-stopped-"));
  try {
    await writeProject(cwd, { [TIMES_FILE]: { tests: [] } });
    let printed = "";
    const reporter = new SlowestTests({ cwd, output: { write: (text) => { printed += text; } } });
    assert.equal(reporter.onEnd({ status: "timedout" }), undefined);
    await reporter.onExit();
    assert.equal(printed, "[test-time] The run was stopped at its global timeout, so it recorded no time.\n");
    const { lastRun } = JSON.parse(await readFile(path.join(cwd, TIMES_FILE), "utf8"));
    assert.equal(lastRun.recordedNothing, "it was stopped at its global timeout");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a run from another working folder takes the config folder's budgets, its timeout too", async () => {
  const elsewhere = await run([path.join(PLAYWRIGHT, "cli.js"), "test", "-c", path.join(root, "playwright.config.mjs"), "timeout\\.spec"],
    { cwd: path.join(root, "tests"), more: { SHOW_TIMEOUT: "1" } });
  assert.equal(elsewhere.code, 0, elsewhere.output);
  // 3 times the largest budget in the config folder's test-time-bounds.json, 5 s: from the tests folder there is none,
  // so it would be 3 times 30 s.
  assert.match(elsewhere.output, /its timeout: 15000 ms/u);
  assert.match(elsewhere.output, /\[test-time\] {3}0\.\d s \/ 0\.3 s {2}tests\/e2e\/timeout\.spec\.mjs:2 says its timeout/u);
});

test("jskit test-bounds record --browser takes the longest of a test's times in the last run (its projects and repeats), never an earlier run's", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "jskit-browser-record-"));
  try {
    const tests = [[4000, "2"], [1500, "2"], [9000, "1"]]
      .map(([ms, run], index) => ({ project: "", file: SPEC, title: index < 2 ? "waits › past its budget" : "waits › once slow", ms, status: "passed", run }));
    await writeProject(cwd, { [SPEC]: "", [TIMES_FILE]: { lastRun: { id: "2" }, tests }, "test-time-bounds.json": { browser: { testMs: 1000 } } });
    assert.deepEqual(recordBrowserBounds({ cwd, reason: "measured" }),
      { written: [{ file: SPEC, title: "waits › past its budget", ms: 10_000, measuredMs: 4000 }], unseen: [] });
    const { browser } = JSON.parse(await readFile(path.join(cwd, "test-time-bounds.json"), "utf8"));
    assert.deepEqual(browser.tests[SPEC]["waits › past its budget"], { ms: 10_000, measuredMs: 4000, reason: "measured" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a browser run warns when its tests took noticeably longer than the last time each ran, naming those that grew most, and keeps the others' times", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "jskit-browser-growth-"));
  try {
    const last = [["opens", 40_000], ["signs in", 30_000], ["saves", 20_000], ["another run's", 5000]]
      .map(([title, ms]) => ({ project: "", file: SPEC, title, ms, status: "passed" }));
    await writeProject(cwd, { [TIMES_FILE]: { tests: last } });
    let printed = "";
    const reporter = new SlowestTests({ cwd, output: { write: (text) => { printed += text; } } });
    const now = { opens: 41_000, "signs in": 62_000, saves: 21_000 };
    for (const [title, ms] of Object.entries(now)) {
      reporter.onTestEnd({ id: title, title, parent: { type: "file", title: SPEC }, location: { file: path.join(cwd, SPEC), line: 3 } },
        { duration: ms, status: "passed", steps: [] });
    }
    reporter.onEnd();
    await reporter.onExit();
    // 124 s against 90 s: 38% and 34 s more.
    assert.match(printed, /\[test-time\] warning: these 3 tests took 2\.1 min in all, 38% more than the 1\.5 min they took the last time each ran; grew most:\n\[test-time\] {3}\+32\.0 s {2}tests\/e2e\/waits\.spec\.mjs › signs in\n/u);
    const { tests } = JSON.parse(await readFile(path.join(cwd, TIMES_FILE), "utf8"));
    assert.deepEqual(tests.map(({ title, ms }) => [title, ms]), [["another run's", 5000], ["opens", 41_000], ["signs in", 62_000], ["saves", 21_000]]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

/** A reporter given one test of `ms` against a 1 s budget: what onEnd returned and what it printed. */
async function reportOne(ms) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "jskit-browser-limits-"));
  try {
    await writeProject(cwd, { "test-time-bounds.json": { browser: { testMs: 1000 } } });
    let printed = "";
    const reporter = new SlowestTests({ cwd, output: { write: (text) => { printed += text; } } });
    reporter.onTestEnd({ id: "opens", title: "opens", parent: { type: "describe", title: "waits", parent: { type: "file", title: SPEC } },
      location: { file: path.join(cwd, SPEC), line: 3 } }, { duration: ms, status: "passed", steps: [] });
    const ended = reporter.onEnd({ status: "passed" });
    await reporter.onExit();
    return { ended, printed };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test("a browser test past its budget by less than 3 times it passes, with one warning line naming it, its time, its budget and how many times it", async () => {
  const { ended, printed } = await reportOne(1500);
  assert.equal(ended, undefined, printed);
  assert.match(printed, /^\[test-time\] warning: tests\/e2e\/waits\.spec\.mjs:3 › waits › opens took 1\.5 s, past its 1\.0 s limit \(×1\.5\)$/mu);
  assert.doesNotMatch(printed, /went past their time budget/u);
});

test("a browser test at 3 times its budget or more fails the run by name, saying it went past 3 times its budget", async () => {
  const { ended, printed } = await reportOne(3100);
  assert.deepEqual(ended, { status: "failed" });
  assert.match(printed, /\[test-time\] 1 test\(s\) went past their time budget:\n\[test-time\] {3}tests\/e2e\/waits\.spec\.mjs:3 › waits › opens took 3\.1 s, past 3 times its 1\.0 s budget \(browser\.testMs/u);
  assert.doesNotMatch(printed, /warning: /u);
});
