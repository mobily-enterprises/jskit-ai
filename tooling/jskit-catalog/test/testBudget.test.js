import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseArgs, usage } from "../scripts/jskit.mjs";
import { discoverProjectManifests } from "../scripts/project-manifests.mjs";
import * as testBudget from "../scripts/testing/budget.mjs";
import { testConcurrency } from "../scripts/testing/budget.mjs";
import { browserTestWorkers } from "../scripts/browser-tests.mjs";
import { planTestRuns, runnerInvocation, withTimeReporter } from "../scripts/testing/command.mjs";
import { checkTestTimes, FILE_TIMES, fileStop, writeFileStops } from "../scripts/testing/time-report.mjs";
import { processOf } from "../scripts/testing/file-stop.mjs";
import { checkTestRuns, formatTestRunsReport } from "../scripts/testing/runs.mjs";
import { useTestAppEnvironment } from "../scripts/testing/environment.mjs";
import { testEnvironment } from "./support/environment.js";

const execFileAsync = promisify(execFile);

// Whether a process has ended. One that ended but that no parent has reaped yet (a zombie, as where the container's
// first process never reaps its orphans) still answers kill(pid, 0); the runner's own reading of it (processOf(), from
// /proc or ps) says it has ended.
function processEnded(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") return true;
    throw error;
  }
  return processOf(pid).state === "gone";
}
const CLI_PATH = fileURLToPath(new URL("../scripts/jskit.mjs", import.meta.url));
const ALONE_LINE = "// jskit-test: alone - it rewrites the shared fixture directory";

async function withProject(files, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-test-budget-"));
  try {
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function findings(root) {
  const result = await checkTestRuns({ projectRoot: root, manifests: await discoverProjectManifests(root) });
  return result.findings.map(({ file, line, rule }) => `${file}:${line} ${rule}`);
}

test("the test budget is V64_TEST_CONCURRENCY when it is a positive whole number, otherwise half the machine", () => {
  assert.equal(testConcurrency({ env: { V64_TEST_CONCURRENCY: "6" }, parallelism: 2 }), 6);
  assert.equal(testConcurrency({ env: { V64_TEST_CONCURRENCY: " 3 " }, parallelism: 2 }), 3);
  for (const value of [undefined, "", "0", "-2", "2.5", "two", "1e2"]) {
    assert.equal(testConcurrency({ env: { V64_TEST_CONCURRENCY: value }, parallelism: 8 }), 4, `V64_TEST_CONCURRENCY=${value}`);
  }
  assert.equal(testConcurrency({ env: {}, parallelism: 7 }), 3);
  assert.equal(testConcurrency({ env: {}, parallelism: 2 }), 1);
  assert.equal(testConcurrency({ env: {}, parallelism: 1 }), 1);
  assert.ok(Number.isInteger(testConcurrency()) && testConcurrency() >= 1);
});

// A cgroup v2 hierarchy as /proc/self/cgroup and /sys/fs/cgroup show it, for availableCpus()'s readFile.
function cgroupFiles(files) {
  return (file) => {
    if (Object.hasOwn(files, file)) return files[file];
    throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
  };
}

test("without a runner's budget, the test budget is half the CPUs the process may use: a cgroup cpu.max quota caps the machine's", () => {
  const scope = "/user.slice/user-1000.slice/run-7.scope";
  const limited = cgroupFiles({
    "/proc/self/cgroup": `0::${scope}\n`,
    [`/sys/fs/cgroup${scope}/cpu.max`]: "max 100000\n",
    "/sys/fs/cgroup/user.slice/user-1000.slice/cpu.max": "300000 100000\n",
    "/sys/fs/cgroup/user.slice/cpu.max": "max 100000\n"
  });
  // A 16-thread machine whose cgroup gives the run 3 CPUs: the budget is half of 3, never half of 16.
  assert.equal(testBudget.availableCpus({ parallelism: 16, readFile: limited }), 3);
  assert.equal(testConcurrency({ env: {}, parallelism: testBudget.availableCpus({ parallelism: 16, readFile: limited }) }), 1);
  // The tightest quota on the way to the root counts; a fraction of a CPU rounds down, never below 1.
  const nested = (quotas) => cgroupFiles({
    "/proc/self/cgroup": "0::/a/b\n",
    "/sys/fs/cgroup/a/b/cpu.max": quotas[0],
    "/sys/fs/cgroup/a/cpu.max": quotas[1]
  });
  assert.equal(testBudget.availableCpus({ parallelism: 16, readFile: nested(["250000 100000", "600000 100000"]) }), 2);
  assert.equal(testBudget.availableCpus({ parallelism: 16, readFile: nested(["max 100000", "50000 100000"]) }), 1);
  // A quota above the machine's CPUs, or none at all, leaves the machine's.
  assert.equal(testBudget.availableCpus({ parallelism: 4, readFile: nested(["800000 100000", "max 100000"]) }), 4);
  // A container's own namespace shows its cgroup as the root.
  assert.equal(testBudget.availableCpus({ parallelism: 28, readFile: cgroupFiles({
    "/proc/self/cgroup": "0::/\n", "/sys/fs/cgroup/cpu.max": "1200000 100000\n"
  }) }), 12);
  // No cgroup v2 (another system, or cgroup v1 only): the machine's CPUs.
  assert.equal(testBudget.availableCpus({ parallelism: 8, readFile: cgroupFiles({}) }), 8);
  assert.equal(testBudget.availableCpus({ parallelism: 8, readFile: cgroupFiles({
    "/proc/self/cgroup": "12:cpu,cpuacct:/user.slice\n"
  }) }), 8);
  // A runner's budget still wins over the machine's.
  assert.equal(testConcurrency({ env: { V64_TEST_CONCURRENCY: "6" }, parallelism: 1 }), 6);
  const cpus = testBudget.availableCpus();
  assert.ok(Number.isInteger(cpus) && cpus >= 1 && cpus <= os.availableParallelism());
});

test("jskit test passes its arguments to node --test with the budget, and parses as its own command", async () => {
  assert.deepEqual(parseArgs(["test", "--test-reporter", "spec", "test/a.test.js"]), {
    command: "test",
    args: ["--test-reporter", "spec", "test/a.test.js"]
  });
  assert.match(usage(), /^ {2}jskit test \[node options\] \[files or globs\]$/mu);
  await withProject({ "test/a.test.js": "", "test/b.test.js": "" }, async (root) => {
    // Given no files, it names the files its own pattern takes, which node's default would widen.
    assert.deepEqual(planTestRuns([], { cwd: root, concurrency: 3 }).runs, [["--test", "--test-concurrency=3", "test/a.test.js", "test/b.test.js"]]);
    assert.deepEqual(planTestRuns(["--test-reporter", "spec", "test/a.test.js"], { cwd: root, concurrency: 2 }).runs, [
      ["--test", "--test-concurrency=2", "--test-reporter", "spec", "test/a.test.js"]
    ]);
    for (const option of ["--test-concurrency=1", "--test-concurrency"]) {
      assert.throws(() => planTestRuns([option], { cwd: root }), /takes the test concurrency from the machine's budget/u);
    }
  });
});

test("a file that states why it must run alone runs after the others, and a malformed or misplaced marker fails", async () => {
  await withProject({
    "test/a.test.js": "",
    "test/b.test.js": "",
    "test/shared.test.js": `${ALONE_LINE}\n`,
    "scripts/tool.test.mjs": `#!/usr/bin/env node\n${ALONE_LINE}\n`,
    "node_modules/x/test/ignored.test.js": `${ALONE_LINE}\n`
  }, async (root) => {
    const plan = planTestRuns(["--test-reporter=dot"], { cwd: root, concurrency: 4 });
    assert.deepEqual(plan.alone.map(({ file }) => file), ["scripts/tool.test.mjs", "test/shared.test.js"]);
    assert.equal(plan.alone[0].reason, "it rewrites the shared fixture directory");
    assert.deepEqual(plan.runs, [
      ["--test", "--test-concurrency=4", "--test-reporter=dot", "test/a.test.js", "test/b.test.js"],
      ["--test", "--test-concurrency=1", "--test-reporter=dot", "scripts/tool.test.mjs", "test/shared.test.js"]
    ]);
    assert.deepEqual(planTestRuns(["test/shared.test.js"], { cwd: root, concurrency: 4 }).runs, [
      ["--test", "--test-concurrency=1", "test/shared.test.js"]
    ]);

    // The alone run writes a reporter's file beside the parallel run's instead of over it, and each run takes only its
    // shard's files, picked by name as node --test picks a shard's files, whatever times were recorded.
    const reporters = ["--test-reporter=spec", "--test-reporter-destination=out/spec.log", "--test-reporter", "junit",
      "--test-reporter-destination", "out/junit.xml", "--test-reporter=dot", "--test-reporter-destination=stdout"];
    await mkdir(path.join(root, path.dirname(FILE_TIMES)), { recursive: true });
    await writeFile(path.join(root, FILE_TIMES), JSON.stringify({ "test/a.test.js": 10, "test/b.test.js": 9000 }));
    const sharded = (shard) => planTestRuns([...reporters, "--test-shard", shard], { cwd: root, concurrency: 4 }).runs;
    assert.deepEqual(sharded("1/2"), [
      ["--test", "--test-concurrency=4", ...reporters, "test/a.test.js"],
      ["--test", "--test-concurrency=1", "--test-reporter=spec", "--test-reporter-destination=out/spec.alone.log",
        "--test-reporter", "junit", "--test-reporter-destination", "out/junit.alone.xml", "--test-reporter=dot",
        "--test-reporter-destination=stdout", "scripts/tool.test.mjs"]
    ]);
    assert.deepEqual(sharded("2/2").map((run) => run.at(-1)), ["test/b.test.js", "test/shared.test.js"]);
    // Option values given apart (`--test-reporter junit`) name no files, so the run is still node's default files.
    assert.deepEqual(planTestRuns(["--test-reporter", "junit"], { cwd: root, concurrency: 4 }).runs[1].slice(-2),
      ["scripts/tool.test.mjs", "test/shared.test.js"]);
    assert.deepEqual(planTestRuns(["--test-shard=3/3"], { cwd: root, concurrency: 4 }).runs, []);
    for (const shard of ["0/2", "3/2", "1", "a/b"]) {
      assert.throws(() => planTestRuns([`--test-shard=${shard}`], { cwd: root }), /^Error: jskit test: --test-shard is <index>\/<total>/u);
    }
    // An option's value is never a file, even one a file matches; another option takes the next argument only when it
    // matches no file.
    assert.deepEqual(planTestRuns(["--test-reporter-destination", "test/a.test.js", "--test-reporter", "dot", "--expose-gc",
      "test/b.test.js"], { cwd: root, concurrency: 4 }).runFiles[0], ["test/b.test.js"]);
  });
  await withProject({ "test/a.test.js": "// jskit-test: alone\n", "test/b.test.js": `import "node:test";\n${ALONE_LINE}\n` }, async (root) => {
    assert.throws(() => planTestRuns([], { cwd: root }), (error) => {
      assert.match(error.message, /test\/a\.test\.js:1: write it as `\/\/ jskit-test: alone - <why/u);
      assert.match(error.message, /test\/b\.test\.js:2: a jskit-test marker belongs on the file's first line/u);
      return true;
    });
  });
});

// jskit check's fixed-wait marker excuses the wait on the line after it, wherever that is (testing/sources.mjs); jskit
// test's own markers, alone and network, are a file's first line. mobilynet's FINAL3 run (mn-final3-sr-1a2, 27 Nov 2026)
// had four files refused before they ran, each for a fixed-wait marker on a later line.
test("a file with jskit check's fixed-wait marker runs, and an alone, network or misspelt marker off its first line still fails", async () => {
  await withProject({
    "test/a.test.js": "",
    "test/latency.test.js": "import test from \"node:test\";\n" +
      "// jskit-test: fixed-wait - the latency of the mail provider this stand-in simulates\nawait sleep(200);\n",
    "test/window.test.js": "// jskit-test: fixed-wait - the window in which the list must make no second read\n" +
      // jskit-test: fixed-wait - text of a file this test has jskit test plan, never run, so never a wait it makes
      "await page.waitForTimeout(2000);\n"
  }, async (root) => {
    // No file is marked, so the one parallel run takes the default files, all three, named to node --test.
    const plan = planTestRuns([], { cwd: root, concurrency: 4 });
    assert.deepEqual(plan.alone, []);
    assert.deepEqual(plan.runs, [["--test", "--test-concurrency=4", "test/a.test.js", "test/latency.test.js", "test/window.test.js"]]);
  });
  await withProject({
    "test/a.test.js": `import "node:test";\n${ALONE_LINE}\n`,
    "test/b.test.js": "import \"node:test\";\n// jskit-test: network - it reads the provider's sandbox\n",
    "test/c.test.js": "// jskit-test: alnoe - a misspelt marker\n"
  }, async (root) => {
    assert.throws(() => planTestRuns([], { cwd: root }), (error) => {
      assert.match(error.message, /test\/a\.test\.js:2: a jskit-test marker belongs on the file's first line/u);
      assert.match(error.message, /test\/b\.test\.js:2: a jskit-test marker belongs on the file's first line/u);
      assert.match(error.message, /test\/c\.test\.js:1: write it as `\/\/ jskit-test: alone - <why/u);
      return true;
    });
  });
});

test("given no files, jskit test fails rather than leave out a tests/ file named as a test that node's default misses", async () => {
  await withProject({
    "tests/server/smoke.test.js": "",
    "tests/server/database.integration.test.js": "",
    "tests/server/support/fixtures.js": "",
    "tests/client/smoke.vitest.js": "",
    "tests/client/menu.spec.js": 'import { test } from "vitest";\n',
    "tests/e2e/home.spec.ts": 'import { test } from "./fixtures.js";\n',
    "tests/browser/workers.spec.js": "",
    "test/any.integration.js": "",
    "node_modules/x/tests/ignored.integration.js": ""
  }, async (root) => {
    assert.equal(planTestRuns([], { cwd: root, concurrency: 2 }).files, 3);
    await writeFile(path.join(root, "tests/server/database.integration.js"), "");
    await mkdir(path.join(root, "packages/main/tests"), { recursive: true });
    await writeFile(path.join(root, "packages/main/tests/routes_spec.mjs"), 'import test from "node:test";\n');
    for (const args of [[], ["--test-reporter", "dot"]]) {
      assert.throws(() => planTestRuns(args, { cwd: root, concurrency: 2 }), (error) => {
        assert.match(error.message, /^jskit test: given no files, node --test runs only the files its default pattern/u);
        assert.match(error.message, /\n- packages\/main\/tests\/routes_spec\.mjs\n- tests\/server\/database\.integration\.js\n/u);
        assert.match(error.message, /a database test: <name>\.integration\.test\.js/u);
        assert.doesNotMatch(error.message, /vitest|menu\.spec|home\.spec|workers\.spec|any\.integration|ignored/u);
        return true;
      });
    }
    // Named files are the run the script chose.
    assert.deepEqual(planTestRuns(["tests/server/*.test.js"], { cwd: root, concurrency: 2 }).paths,
      ["tests/server/database.integration.test.js", "tests/server/smoke.test.js"]);
  });
});

// Two files that each wait for the other to start pass only when they run at the same time; the file that runs alone
// checks that both have finished before it starts.
const RENDEZVOUS = (self, other) => `import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import test from "node:test";
test("${self} runs beside ${other}", async () => {
  writeFileSync("${self}.started", "");
  const deadline = Date.now() + 10_000;
  while (!existsSync("${other}.started") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(existsSync("${other}.started"), "${other} never started beside ${self}");
  writeFileSync("${self}.done", "");
});
`;
const ALONE_CHECK = `${ALONE_LINE}
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
test("runs after the parallel files", () => assert.ok(existsSync("left.done") && existsSync("right.done")));
`;

test("jskit test runs test files in parallel within V64_TEST_CONCURRENCY, then the alone files, and fails with them", async () => {
  await withProject({
    "test/left.test.js": RENDEZVOUS("left", "right"),
    "test/right.test.js": RENDEZVOUS("right", "left"),
    "test/shared.test.js": ALONE_CHECK
  }, async (root) => {
    // Without the outer runner's NODE_TEST_CONTEXT, the inner runs report on stdout instead of to this runner.
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env });
    assert.match(stderr, /^jskit test: 2 test file\(s\) at a time \(V64_TEST_CONCURRENCY\)\.$/mu);
    assert.match(stderr, /^jskit test: test\/shared\.test\.js runs alone: it rewrites the shared fixture directory$/mu);
    assert.match(stdout, /pass 2\b/u);
    assert.match(stdout, /pass 1\b/u);

    await writeFile(path.join(root, "test/failing.test.js"), "import test from \"node:test\";\ntest(\"fails\", () => { throw new Error(\"no\"); });\n");
    const failure = await execFileAsync(process.execPath, [CLI_PATH, "test", "test/failing.test.js"], { cwd: root, env })
      .then(() => null, (error) => error);
    assert.equal(failure?.code, 1);
  });
});

// A stand-in test file that takes `ms` and writes when it started and ended to runs.log.
const TAKES = (name, ms) => `import { appendFileSync } from "node:fs";
import test from "node:test";
appendFileSync("runs.log", "start ${name} " + Date.now() + "\\n");
test("${name} takes ${ms} ms", async () => {
  // jskit-test: fixed-wait - the run time this stand-in file simulates, which the scheduling test measures
  await new Promise((resolve) => setTimeout(resolve, ${ms}));
  appendFileSync("runs.log", "end ${name} " + Date.now() + "\\n");
});
`;

// Its own timeout, about twice its longest (jskit test gives a test 10 s): 6.3 s in three green Verify runs (9 Dec 2026).
test("jskit test starts the files whose last run took longest first, a file with no time before them, so its run ends near the ideal", { timeout: 15_000 }, async () => {
  // Their times in the last run; new.test.js has none yet. In name order, z.test.js would start last and run on alone.
  // The short files leave the slot they share time for the 0.4 to 0.7 s a file's process takes to end and the next to
  // start on a loaded test host (office, 30 Nov 2026).
  const recorded = { "test/a.test.js": 600, "test/b.test.js": 600, "test/c.test.js": 600, "test/z.test.js": 6000 };
  const takes = { ...recorded, "test/new.test.js": 600 };
  await withProject({
    ...Object.fromEntries(Object.entries(takes).map(([file, ms]) => [file, TAKES(path.basename(file, ".test.js"), ms)])),
    [FILE_TIMES]: recorded
  }, async (root) => {
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
    await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env, timeout: 60_000 });
    const log = (await readFile(path.join(root, "runs.log"), "utf8")).trim().split("\n").map((line) => line.split(" "));
    const times = (kind) => log.filter(([event]) => event === kind).map(([, name, at]) => ({ name, at: Number(at) }));
    const starts = times("start");
    // The two slots start the file with no time and the longest; the others follow in the slot new.test.js frees.
    assert.deepEqual(starts.slice(0, 2).map(({ name }) => name).sort(), ["new", "z"], JSON.stringify(log));
    assert.deepEqual(starts.slice(2).map(({ name }) => name), ["a", "b", "c"], JSON.stringify(log));
    // The ideal is the files' time over the two slots, and never less than the longest file: 6 s. In name order
    // z.test.js starts after the four others, two at a time, and the run takes at least 7.2 s.
    const ideal = Math.max(Object.values(takes).reduce((sum, ms) => sum + ms, 0) / 2, Math.max(...Object.values(takes)));
    const wall = Math.max(...times("end").map(({ at }) => at)) - Math.min(...starts.map(({ at }) => at));
    assert.ok(wall < ideal * 1.1, `the files ran in ${wall} ms, where the ideal is ${ideal} ms: ${JSON.stringify(log)}`);

    // The plan names them in that order, the files equal in time by name, given no files or a glob. (The run above
    // recorded its own times; the plan reads the ones before it.)
    await writeFile(path.join(root, FILE_TIMES), JSON.stringify(recorded));
    const longestFirst = ["test/new.test.js", "test/z.test.js", "test/a.test.js", "test/b.test.js", "test/c.test.js"];
    for (const args of [[], ["test/*.test.js"]]) {
      assert.deepEqual(planTestRuns(args, { cwd: root, concurrency: 2 }).runs, [["--test", "--test-concurrency=2", ...longestFirst]]);
    }
  });
});

// A test file that leaves a mark when it runs.
const MARKS = (name) => `import { writeFileSync } from "node:fs";
import test from "node:test";
test("${name}", () => writeFileSync("${name}.ran", ""));
`;

test("jskit test --list prints the files a run would take and their count, runs none and prepares no database", async () => {
  await withProject({
    "test/a.test.js": MARKS("a"),
    "test/b.test.js": `${ALONE_LINE}\n${MARKS("b")}`,
    "tests/server/c.integration.test.js": MARKS("c")
  }, async (root) => {
    // No database settings at all (testEnvironment passes none on): --databases with --list prepares nothing.
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
    const list = async (...args) => (await execFileAsync(process.execPath, [CLI_PATH, "test", ...args], { cwd: root, env })).stdout;
    assert.equal(await list("--list"),
      "test/a.test.js\ntest/b.test.js\ntests/server/c.integration.test.js\nTotal: 3 files\n");
    // Named files and options are the run the script chose, as a run takes them.
    assert.equal(await list("--databases", "--list", "test/a.test.js"), "test/a.test.js\nTotal: 1 file\n");
    assert.equal(await list("--list", "--test-reporter", "dot", "tests/**/*.test.js"),
      "tests/server/c.integration.test.js\nTotal: 1 file\n");
    // A name that matches no file fails the listing, as it fails a run, naming it.
    await assert.rejects(list("--list", "test/a.test.js", "test/missing.test.js"), /nothing in .* matches test\/missing\.test\.js\./u);
    for (const name of ["a", "b", "c"]) assert.equal(existsSync(path.join(root, `${name}.ran`)), false, `${name} ran`);
  });
});

test("given no files, jskit test leaves out what sits under a support/ or fixtures/ folder or src/test/ unless it is named as a test, and browser test files (Playwright specs), and fails a file it takes that declares no tests", async () => {
  const helper = (name) => `export const ${name} = 1;\n`;
  await withProject({
    "test/a.test.js": MARKS("a"),
    // Under a test/ folder and named as no test, as node's default allows: still a test file.
    "test/unit/b.js": MARKS("b"),
    // A helper directly under test/: taken, and it declares no tests.
    "test/helper.js": helper("helper"),
    // Helpers and fixtures set apart by their folder, and a test file there named as one, which still runs.
    "test/support/db.js": helper("db"),
    "test/support/check.test.js": MARKS("check"),
    // A helper under support/ named as a test is still taken by its name.
    "test/support/test-data.js": helper("data"),
    "test/fixtures/app/x.js": helper("x"),
    "test/fixtures/app/test/y.js": helper("y"),
    // A package's published test helpers, beside a test of its own named as one.
    "src/test/feature.js": helper("feature"),
    "src/test/feature.test.js": MARKS("feature"),
    "scripts/test-tool.mjs": MARKS("tool"),
    // A Playwright spec, which Playwright runs.
    "test/page.browser.test.js": MARKS("page")
  }, async (root) => {
    assert.deepEqual(planTestRuns([], { cwd: root, concurrency: 2 }).paths, ["scripts/test-tool.mjs", "src/test/feature.test.js",
      "test/a.test.js", "test/helper.js", "test/support/check.test.js", "test/support/test-data.js", "test/unit/b.js"]);
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
    const outcome = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env, timeout: 60_000 })
      .then((result) => ({ ...result, code: 0 }), (error) => error);
    const said = `stdout:\n${outcome.stdout}\nstderr:\n${outcome.stderr}`;
    assert.equal(outcome.code, 1, said);
    for (const name of ["a", "b", "check", "feature", "tool"]) assert.ok(existsSync(path.join(root, `${name}.ran`)), `${name} did not run\n${said}`);
    assert.equal(existsSync(path.join(root, "page.ran")), false, said);
    assert.match(outcome.stderr, new RegExp("^jskit test: 2 file\\(s\\) it takes as test files declare no tests: move each under a support/ or " +
      "fixtures/ folder, named as no test file is \\(test\\.js, test-\\*, \\*\\.test\\.\\*, \\*_test\\.\\*, \\*-test\\.\\*\\), or give it " +
      "its tests\\.\\n {2}test/helper\\.js\\n {2}test/support/test-data\\.js$", "mu"), said);
    // A run of only some tests says nothing of the files whose tests it left out.
    const filtered = await execFileAsync(process.execPath, [CLI_PATH, "test", "--test-name-pattern=^a$"], { cwd: root, env, timeout: 60_000 })
      .then((result) => ({ ...result, code: 0 }), (error) => error);
    assert.equal(filtered.code, 0, `stdout:\n${filtered.stdout}\nstderr:\n${filtered.stderr}`);
    assert.doesNotMatch(filtered.stderr, /declare no tests/u);
  });
});

test("jskit test leaves the browser test files a glob takes to Playwright, and refuses a run of only browser test files", async () => {
  await withProject({
    "test/a.test.js": MARKS("a"),
    "test/page.browser.test.js": MARKS("page")
  }, async (root) => {
    assert.deepEqual(planTestRuns(["test/a.test.js", "test/page.browser.test.js"], { cwd: root, concurrency: 2 }).paths, ["test/a.test.js"]);
    assert.deepEqual(planTestRuns(["test/*.test.js"], { cwd: root, concurrency: 2 }).paths, ["test/a.test.js"]);
    assert.throws(() => planTestRuns(["test/page.browser.test.js"], { cwd: root, concurrency: 2 }),
      /^Error: jskit test: test\/page\.browser\.test\.js is a browser test file, a Playwright spec .*npx playwright test test\/page\.browser\.test\.js$/u);
  });
});

test("jskit test leaves named Vitest and Playwright files to their runners, lists only its own, and refuses a run of only theirs", async () => {
  await withProject({
    "tests/server/a.test.js": MARKS("a"),
    "tests/client/b.vitest.js": 'import { test } from "vitest";\n',
    // Named as a Node test, so node's, though it drives a browser through Playwright's library.
    "tests/server/e.test.js": 'import { chromium } from "@playwright/test";\n',
    "tests/e2e/c.spec.ts": 'import { test } from "./harness";\n',
    "tests/e2e/d.test.js": MARKS("d")
  }, async (root) => {
    const named = ["tests/server/a.test.js", "tests/client/b.vitest.js", "tests/e2e/c.spec.ts", "tests/e2e/d.test.js", "tests/server/e.test.js"];
    assert.deepEqual(planTestRuns(named, { cwd: root, concurrency: 2 }).paths, ["tests/e2e/d.test.js", "tests/server/a.test.js", "tests/server/e.test.js"]);
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
    const listed = await execFileAsync(process.execPath, [CLI_PATH, "test", "--list", ...named], { cwd: root, env, timeout: 60_000 });
    assert.equal(listed.stdout, "tests/e2e/d.test.js\ntests/server/a.test.js\ntests/server/e.test.js\nTotal: 3 files\n");
    assert.throws(() => planTestRuns(["tests/client/b.vitest.js", "tests/e2e/c.spec.ts"], { cwd: root, concurrency: 2 }),
      /^Error: jskit test: tests\/client\/b\.vitest\.js, tests\/e2e\/c\.spec\.ts are another runner's test files .*run them with that runner\.$/u);
  });
});

// A Vitest file with globals imports nothing from vitest, and package.json is no test at all: a named file is jskit
// test's only when it is one of its own test files (node's default files, or one named as a test under tests/), so a
// host that asks each Stack part's --list gives a file only to the part that runs it.
test("jskit test lists a named file only when it is one of its own test files, not a Vitest file with globals or package.json", async () => {
  await withProject({
    "package.json": "{}\n",
    "tests/server/a.test.js": MARKS("a"),
    "tests/server/d.integration.js": MARKS("d"),
    "tests/client/applyNowText.vitest.js": "describe(\"apply now\", () => { it(\"reads\", () => expect(1).toBe(1)); });\n",
    "tests/client/helper.js": "export const x = 1;\n"
  }, async (root) => {
    const named = ["package.json", "tests/client/applyNowText.vitest.js", "tests/client/helper.js", "tests/server/a.test.js",
      "tests/server/d.integration.js"];
    assert.deepEqual(planTestRuns(named, { cwd: root, concurrency: 2 }).paths, ["tests/server/a.test.js", "tests/server/d.integration.js"]);
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
    const listed = await execFileAsync(process.execPath, [CLI_PATH, "test", "--list", ...named], { cwd: root, env, timeout: 60_000 });
    assert.equal(listed.stdout, "tests/server/a.test.js\ntests/server/d.integration.js\nTotal: 2 files\n");
    assert.throws(() => planTestRuns(["tests/client/applyNowText.vitest.js", "package.json"], { cwd: root, concurrency: 2 }),
      /^Error: jskit test: package\.json, tests\/client\/applyNowText\.vitest\.js are not its test files /u);
  });
});

// An app's group of Node tests that only a script of its own runs (Mercbot's toolbox files, which drive real sandboxes)
// says so on its first line: a run that names it takes it, whatever its name or folder, and the default run neither
// takes it nor reports it as missed.
test("a file marked jskit-test: by-name runs and lists only when named, never in the default run, and is never reported missed", async () => {
  const BY_NAME = "// jskit-test: by-name - drives the real sandboxes; only test:toolbox runs it\n";
  await withProject({
    "tests/server/a.test.js": MARKS("a"),
    "tests/server/toolbox/apps.toolbox.js": BY_NAME,
    "tests/server/toolbox/files.toolbox.tests.js": BY_NAME,
    "test/sandbox.test.js": BY_NAME,
    "tests/server/toolbox/unmarked.toolbox.js": "export {};\n"
  }, async (root) => {
    const named = ["tests/server/toolbox/apps.toolbox.js", "tests/server/toolbox/files.toolbox.tests.js", "test/sandbox.test.js"];
    assert.deepEqual(planTestRuns(named, { cwd: root, concurrency: 2 }).paths, [...named].sort());
    assert.deepEqual(planTestRuns(["tests/server/toolbox/*.js"], { cwd: root, concurrency: 2 }).paths,
      ["tests/server/toolbox/apps.toolbox.js", "tests/server/toolbox/files.toolbox.tests.js"], "a glob takes the marked files, not an unmarked one");
    assert.deepEqual(planTestRuns([], { cwd: root, concurrency: 2 }).paths, ["tests/server/a.test.js"],
      "the default run leaves them out, and reports none as missed");
    assert.throws(() => planTestRuns(["tests/server/toolbox/unmarked.toolbox.js"], { cwd: root, concurrency: 2 }),
      /is not one of its test files .*or mark it by-name\.$/u);
  });
});

// An app's database setup whose installed runtime records that a run prepared its test databases.
const RECORDING_DATABASES = {
  "knexfile.js": "export default {};\n",
  "node_modules/@jskit-ai/database-runtime/package.json": {
    name: "@jskit-ai/database-runtime",
    type: "module",
    exports: { "./server/testDatabases": "./server/testDatabases.js" }
  },
  "node_modules/@jskit-ai/database-runtime/server/testDatabases.js": `import { writeFileSync } from "node:fs";
import path from "node:path";
export async function testDatabaseRun({ appRoot, count }) {
  writeFileSync(path.join(appRoot, "prepared"), String(count));
  return { concurrency: count, env: {}, preload: "", summary: "1 test database", cleanup() {} };
}
`
};

test("given no files, jskit test fails a run that takes none, naming the folder, before it prepares a test database", async () => {
  const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
  const run = (root, args) => execFileAsync(process.execPath, [CLI_PATH, "test", ...args], { cwd: root, env, timeout: 60_000 })
    .then((result) => ({ ...result, code: 0 }), (error) => error);
  const helper = (name) => `export const ${name} = 1;\n`;
  const folders = {
    empty: {},
    // Helpers and fixtures set apart from the tests, beside the app's database setup.
    "helpers only": { "test/support/db.js": helper("db"), "test/fixtures/app/x.js": helper("x"), ...RECORDING_DATABASES }
  };
  const seen = [];
  const said = [];
  for (const [folder, files] of Object.entries(folders)) {
    await withProject(files, async (root) => {
      const none = `jskit test: ${await realpath(root)} holds no test files, so this run would test nothing. Given no files, ` +
        "jskit test runs the files node --test's default pattern matches (test.js, test-*.js, *.test.js, *_test.js, *-test.js, " +
        "or any file under a test/ folder; jskit test leaves out the helpers under a support/ or fixtures/ folder and src/test/). " +
        "Add the tests, or name the files to run.";
      for (const args of [[], ["--databases"]]) {
        const outcome = await run(root, args);
        said.push(`${folder}, jskit test ${args.join(" ")}: exit ${outcome.code}\n${outcome.stdout}${outcome.stderr}`);
        seen.push({ folder, args: args.join(" "), code: outcome.code, saysNone: outcome.stderr.split("\n").includes(none),
          prepared: existsSync(path.join(root, "prepared")) });
      }
      // --list still lists the run's files, none, and passes.
      const listed = await run(root, ["--databases", "--list"]);
      seen.push({ folder, args: "--databases --list", code: listed.code, stdout: listed.stdout });
    });
  }
  assert.deepEqual(seen, [
    { folder: "empty", args: "", code: 1, saysNone: true, prepared: false },
    { folder: "empty", args: "--databases", code: 1, saysNone: true, prepared: false },
    { folder: "empty", args: "--databases --list", code: 0, stdout: "Total: 0 files\n" },
    { folder: "helpers only", args: "", code: 1, saysNone: true, prepared: false },
    { folder: "helpers only", args: "--databases", code: 1, saysNone: true, prepared: false },
    { folder: "helpers only", args: "--databases --list", code: 0, stdout: "Total: 0 files\n" }
  ], said.join("\n"));
});

test("jskit-catalog's own jskit test run takes only files that declare tests, so no module of its runs as a test file", async () => {
  const catalog = fileURLToPath(new URL("..", import.meta.url));
  const { paths } = planTestRuns([], { cwd: catalog });
  const declaringNone = [];
  for (const file of paths) {
    if (!(await readFile(path.join(catalog, file), "utf8")).includes("node:test")) declaringNone.push(file);
  }
  assert.deepEqual(declaringNone, [], "node's test pattern matches these modules: name them out of it");
});

test("every run reports its times beside its own reporters, which node pairs with their destinations by position", () => {
  const reporter = new URL("../scripts/testing/time-report.mjs", import.meta.url).href;
  const run = (...options) => withTimeReporter(["--test", "--test-concurrency=2", ...options, "test/a.test.js"], "times.json");
  const added = [`--test-reporter=${reporter}`, "--test-reporter-destination=times.json"];
  // No reporter: node's own spec on stdout stays.
  assert.deepEqual(run(), ["--test", "--test-concurrency=2", "--test-reporter=spec", "--test-reporter-destination=stdout",
    ...added, "test/a.test.js"]);
  // A lone reporter without a destination keeps stdout.
  assert.deepEqual(run("--test-reporter", "dot"), ["--test", "--test-concurrency=2", ...added,
    "--test-reporter-destination=stdout", "--test-reporter", "dot", "test/a.test.js"]);
  assert.deepEqual(run("--test-reporter=junit", "--test-reporter-destination=out/junit.xml"), ["--test", "--test-concurrency=2",
    ...added, "--test-reporter=junit", "--test-reporter-destination=out/junit.xml", "test/a.test.js"]);
});

test("each run's runner takes node --test's options as node:test's run() does and keeps the others as its own node options", () => {
  const { nodeOptions, settings } = runnerInvocation(["--test", "--test-concurrency=4", "--test-reporter=spec",
    "--test-reporter-destination=stdout", "--test-reporter", "junit", "--test-reporter-destination", "out/junit.xml",
    "--test-name-pattern", "^a", "--test-name-pattern=b$", "--test-only", "--test-timeout=5000",
    "--test-global-setup=tests/helpers/globalSetup.js", "--import", "./setup.mjs", "--experimental-test-coverage",
    "--test-coverage-lines=80", "--test-update-snapshots", "--watch"]);
  assert.deepEqual(settings, {
    concurrency: 4,
    testNamePatterns: ["^a", "b$"],
    only: true,
    timeout: 5000,
    globalSetupPath: "tests/helpers/globalSetup.js",
    coverage: true,
    lineCoverage: 80,
    watch: true,
    reporters: [{ name: "spec", destination: "stdout" }, { name: "junit", destination: "out/junit.xml" }]
  });
  // The runner's own node options hold none of node --test's: run() gives each file's process those it needs, and in the
  // runner itself node:test would apply a name pattern or `only` to the files.
  assert.deepEqual(nodeOptions, ["--import", "./setup.mjs", "--test-update-snapshots"]);
  // Reporters pair with destinations as node pairs them: spec on stdout when none is given, stdout for a lone one.
  assert.deepEqual(runnerInvocation([]).settings.reporters, [{ name: "spec", destination: "stdout" }]);
  assert.deepEqual(runnerInvocation(["--test-reporter=dot"]).settings.reporters, [{ name: "dot", destination: "stdout" }]);
  assert.throws(() => runnerInvocation(["--test-reporter=dot", "--test-reporter=tap"]),
    /^Error: jskit test: 2 --test-reporter and 0 --test-reporter-destination: node pairs them by position/u);
  // A test option it does not take is refused, never dropped.
  assert.throws(() => runnerInvocation(["--watch-path=src"]), /^Error: jskit test does not take node's --watch-path; run node --test for it\.$/u);
  assert.throws(() => runnerInvocation(["--test-timeout"]), /^Error: jskit test: --test-timeout takes a value\.$/u);
});

test("jskit test runs its files with node --test's options: one global setup, node's own options in each file, a reporter's file, name and skip patterns", async () => {
  const SEES = (name) => `import assert from "node:assert/strict";
import test from "node:test";
test("${name} sees the global setup and the node options", () => {
  assert.equal(process.env.FROM_GLOBAL_SETUP, "set once");
  assert.equal(typeof globalThis.gc, "function");
});
`;
  await withProject({
    "test/a.test.js": SEES("a"),
    "test/b.test.js": SEES("b"),
    "tests/helpers/globalSetup.mjs": "import { appendFileSync } from \"node:fs\";\nexport async function globalSetup() {\n" +
      "  appendFileSync(\"setup.log\", \"setup\\n\");\n  process.env.FROM_GLOBAL_SETUP = \"set once\";\n}\n"
  }, async (root) => {
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
    const run = async (...args) => {
      await writeFile(path.join(root, "setup.log"), "");
      const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, "test", "--test-global-setup=tests/helpers/globalSetup.mjs",
        "--expose-gc", "--test-reporter=junit", "--test-reporter-destination=junit.xml", ...args], { cwd: root, env, timeout: 60_000 });
      assert.doesNotMatch(stdout, /sees the global setup/u);
      assert.equal(await readFile(path.join(root, "setup.log"), "utf8"), "setup\n");
      const junit = await readFile(path.join(root, "junit.xml"), "utf8");
      assert.doesNotMatch(junit, /<failure/u);
      return ["a", "b"].filter((name) => junit.includes(`<testcase name="${name} sees the global setup and the node options"`));
    };
    assert.deepEqual(await run(), ["a", "b"]);
    // A name pattern picks tests in every file, as node --test's does, and never the files themselves.
    assert.deepEqual(await run("--test-name-pattern=^b sees"), ["b"]);
    assert.deepEqual(await run("--test-skip-pattern", "^b sees"), ["a"]);
  });
});

test("the time report lists the slowest files and tests and names each coarse bound a file or the run went past", () => {
  const bounds = { runMs: 45 * 60_000, fileMs: 10 * 60_000, files: { "test/import.test.js": 20 * 60_000 } };
  const files = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`test/f${index}.test.js`, (index + 1) * 1000]));
  const tests = [{ file: "test/f0.test.js", name: "quick", ms: 5 }, { file: "test/f11.test.js", name: "slow", ms: 11_000 }];
  const quiet = checkTestTimes({ bounds, files, tests, wallMs: 30_000 });
  assert.deepEqual(quiet.overruns, []);
  const lines = quiet.report.trimEnd().split("\n");
  assert.equal(lines[0], "jskit test: 12 test file(s) in 30.0 s (bound 45.0 min); the slowest, time / bound:");
  assert.equal(lines[1], "  12.0 s / 10.0 min  test/f11.test.js");
  assert.equal(lines[10], "  3.0 s / 10.0 min  test/f2.test.js");
  assert.deepEqual(lines.slice(11), ["jskit test: the slowest tests:", "  11.0 s  test/f11.test.js: slow", "  0.0 s  test/f0.test.js: quick"]);

  const broken = checkTestTimes({
    bounds,
    files: { "test/hang.test.js": 31 * 60_000, "test/import.test.js": 19 * 60_000 },
    tests: [],
    wallMs: 140 * 60_000
  });
  // A time limit fails at 3 times it; below, it warns (testTimeBounds.test.js).
  assert.deepEqual(broken.overruns, [
    "test/hang.test.js took 31.0 min, past 3 times its 10.0 min bound.",
    "The run took 140.0 min, past 3 times its 45.0 min bound."
  ]);
  assert.match(broken.report, /past a time bound, so something is clearly broken/u);
});

test("jskit test records each file's time and fails a run whose file went past the app's own bound", async () => {
  await withProject({
    "test/one.test.js": "import test from \"node:test\";\ntest(\"one\", () => {});\n",
    "test/two.test.js": "import test from \"node:test\";\ntest(\"two\", () => {});\n"
  }, async (root) => {
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, "test", "--test-reporter", "dot"], { cwd: root, env });
    assert.doesNotMatch(stdout, /jskit test:/u);
    assert.match(stderr, /^jskit test: 2 test file\(s\) in [\d.]+ s \(bound 45\.0 min\); the slowest, time \/ bound:$/mu);
    assert.match(stderr, /^ {2}[\d.]+ s {2}test\/one\.test\.js: one$/mu);
    const recorded = JSON.parse(await readFile(path.join(root, FILE_TIMES), "utf8"));
    assert.deepEqual(Object.keys(recorded).sort(), ["test/one.test.js", "test/two.test.js"]);

    // A run of only the tests a name picks says nothing about how long a whole file takes, so every file keeps the
    // time its last whole run took: otherwise the next whole run is stopped at ten times a single test's time.
    const whole = { ...recorded, "test/one.test.js": 123_456 };
    await writeFile(path.join(root, FILE_TIMES), JSON.stringify(whole));
    for (const filter of [["--test-name-pattern", "one"], ["--test-skip-pattern=two"]]) {
      await execFileAsync(process.execPath, [CLI_PATH, "test", ...filter], { cwd: root, env });
      assert.deepEqual(JSON.parse(await readFile(path.join(root, FILE_TIMES), "utf8")), whole, filter.join(" "));
    }

    // A bound of 1 ms: no file runs that fast, so the run fails though every test passed.
    await writeFile(path.join(root, "test-time-bounds.json"), JSON.stringify({ files: { "test/two.test.js": 1 } }));
    const failure = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env }).then(() => null, (error) => error);
    assert.equal(failure?.code, 1);
    assert.match(failure.stdout, /pass 2\b/u);
    assert.match(failure.stderr, /^ {2}test\/two\.test\.js took [\d.]+ s, past 3 times its 0\.0 s bound\.$/mu);
    assert.doesNotMatch(failure.stderr, /test\/one\.test\.js took/u);
  });
});

test("a file still running is stopped at 3 times its bound, where it fails, or sooner at ten times its recorded time, never too soon", () => {
  assert.deepEqual(fileStop({ bound: 10 * 60_000 }), { ms: 30 * 60_000, reason: "past 3 times its 10.0 min bound" });
  assert.deepEqual(fileStop({ bound: 10 * 60_000, recorded: 30_000 }), { ms: 5 * 60_000, reason: "past ten times its last time of 30.0 s" });
  // A quick file on a loaded machine or with a cold compile cache gets two minutes, and an absurd bound two seconds.
  assert.deepEqual(fileStop({ bound: 10 * 60_000, recorded: 50 }), { ms: 2 * 60_000, reason: "past ten times its last time of 0.1 s" });
  assert.deepEqual(fileStop({ bound: 60_000, recorded: 50_000 }), { ms: 3 * 60_000, reason: "past 3 times its 1.0 min bound" });
  assert.deepEqual(fileStop({ bound: 1, recorded: 50 }), { ms: 2000, reason: "past 3 times its 0.0 s bound" });
});

test("every file gets the linger bound, 10 s unless test-time-bounds.json sets lingerMs, a positive number like the others", async () => {
  await withProject({}, async (root) => {
    const files = ["test/a.test.js", "test/b.test.js"];
    const lingerBounds = async () => Object.values(JSON.parse(await readFile(writeFileStops({ cwd: root, files, directory: root }), "utf8")))
      .map(({ file, lingerMs }) => [file, lingerMs]);
    assert.deepEqual(await lingerBounds(), [["test/a.test.js", 10_000], ["test/b.test.js", 10_000]]);
    // A file with its own bound keeps the run's linger bound.
    await writeFile(path.join(root, "test-time-bounds.json"), JSON.stringify({ lingerMs: 30_000, files: { "test/b.test.js": 60_000 } }));
    assert.deepEqual(await lingerBounds(), [["test/a.test.js", 30_000], ["test/b.test.js", 30_000]]);
    await writeFile(path.join(root, "test-time-bounds.json"), JSON.stringify({ lingerMs: 0 }));
    assert.throws(() => writeFileStops({ cwd: root, files, directory: root }),
      /^Error: test-time-bounds\.json: lingerMs must be a positive number of milliseconds\.$/u);
  });
});

test("the time report fails a file that outlived its last test, naming what held it open, and says how long files lived on", () => {
  const bounds = { runMs: 45 * 60_000, fileMs: 10 * 60_000, lingerMs: 10_000, files: { "test/linger.test.js": 5000 } };
  const { overruns, report } = checkTestTimes({
    bounds,
    // The lingering file's time is past its own bound only because it lingered: it is named once, for lingering.
    files: { "test/a.test.js": 1200, "test/linger.test.js": 11_500 },
    tests: [],
    wallMs: 12_000,
    lingered: [{ file: "test/linger.test.js", ms: 10_003, resources: ["Timeout", "TCPServerWrap"] }],
    exited: [{ file: "test/a.test.js", ms: 40 }, { file: "test/b.test.js", ms: 310 }]
  });
  assert.deepEqual(overruns, ["test/linger.test.js outlived its last test and after hooks by 10.0 s and was stopped, held open by: Timeout, " +
    "TCPServerWrap. Close what its tests leave open (an interval, a server, a socket, a child process) in the test or an after hook."]);
  assert.match(report, /^jskit test: the longest a file's process lived after its last test and after hooks, time \/ bound: 0\.3 s \/ 10\.0 s {2}test\/b\.test\.js$/mu);
  const unnamed = checkTestTimes({ bounds, files: {}, tests: [], wallMs: 1, lingered: [{ file: "test/x.test.js", ms: 10_000, resources: [] }] });
  assert.match(unnamed.overruns[0], /was stopped, busy, not held open: process\.getActiveResourcesInfo\(\) lists nothing\. Find the work it still does after its last test/u);
  assert.doesNotMatch(unnamed.report, /lived after its last test/u);
  // One stopped while its after hooks still ran is told to end what they wait on.
  const inHooks = checkTestTimes({ bounds, files: {}, tests: [], wallMs: 1,
    lingered: [{ file: "test/x.test.js", ms: 10_000, resources: ["PipeWrap"], afterHooks: true }] });
  assert.deepEqual(inHooks.overruns, ["test/x.test.js's after hooks still ran 10.0 s after its last test, and it was stopped, held " +
    "open by: PipeWrap. Find what its after hooks wait on that never ends (a server's open connections, a child process, a " +
    "promise nothing settles) and end it."]);
});

test("jskit test stops a file that never finishes, fails it by name and still runs and reports the other files", async () => {
  await withProject({
    // Its test never ends, and the interval it starts keeps its process running for ever.
    "test/hang.test.js": "import test from \"node:test\";\ntest(\"never ends\", () => new Promise(() => { setInterval(() => {}, 60_000); }));\n",
    "test/quick.test.js": "import test from \"node:test\";\ntest(\"quick\", () => {});\n",
    "test/skips.test.js": "import test from \"node:test\";\ntest(\"needs a database\", { skip: \"no database\" }, () => {});\n",
    "test-time-bounds.json": { files: { "test/hang.test.js": 500 } }
  }, async (root) => {
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "3" });
    // Without the stop, the hanging file would hold the command until this timeout killed it.
    const failure = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env, timeout: 60_000 })
      .then(() => null, (error) => error);
    assert.equal(failure?.signal, null);
    assert.equal(failure?.code, 1);
    assert.match(failure.stdout, /pass 1\b/u);
    assert.match(failure.stdout, /fail 1\b/u);
    assert.match(failure.stdout, /^✖ test\/hang\.test\.js \(/mu);
    // The stopped file never reported its own time: the report counts the two that finished.
    assert.match(failure.stderr, /^jskit test: 2 test file\(s\) in [\d.]+ s/mu);
    assert.match(failure.stderr, /^ {2}test\/hang\.test\.js was stopped after 2\.\d s, past 3 times its 0\.5 s bound: it did not finish\.$/mu);
    // Only a file that finished without skipping a test has its time recorded: the next stop is reckoned from it.
    const recorded = JSON.parse(await readFile(path.join(root, FILE_TIMES), "utf8"));
    assert.deepEqual(Object.keys(recorded), ["test/quick.test.js"]);
  });
});

// A test file whose one test passes but leaves an interval running, so its process never ends by itself.
const LINGERING = "import test from \"node:test\";\ntest(\"passes, leaving an interval\", () => { setInterval(() => {}, 60_000); });\n";

// Its own timeout, about twice its longest (jskit test gives a test 10 s): 6.0 s in three green Verify runs (9 Dec 2026).
test("jskit test stops a file still running past the linger bound after its last test, naming it and what holds it open", { timeout: 15_000 }, async () => {
  const lingering = ["test/linger.test.js", "test/linger-alone.test.js", "test/linger-network.test.js"];
  await withProject({
    "test/linger.test.js": LINGERING,
    // A file marked to run alone or to reach the network gets the same bound in its own run.
    "test/linger-alone.test.js": `${ALONE_LINE}\n${LINGERING}`,
    "test/linger-network.test.js": `// jskit-test: network - it lingers in the network run\n${LINGERING}`,
    "test/quick.test.js": "import test from \"node:test\";\ntest(\"quick\", () => {});\n",
    // Its second test is declared after a top-level wait longer than the linger bound, so it is not stopped between.
    "test/declared-late.test.js": "import test from \"node:test\";\ntest(\"first\", () => {});\n" +
      // jskit-test: fixed-wait - a window past the 1.5 s linger bound in which jskit test must not stop the file between its tests
      "await new Promise((resolve) => setTimeout(resolve, 2500));\ntest(\"declared late\", () => {});\n",
    "test/common.test.cjs": "const test = require(\"node:test\");\ntest(\"in a CommonJS file\", () => {});\n",
    // 1.5 s after its last test; each lingering file's own bound would stop it as a hang only at 10 s.
    "test-time-bounds.json": { lingerMs: 1500, files: Object.fromEntries(lingering.map((file) => [file, 5000])) }
  }, async (root) => {
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "3" });
    const failure = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env, timeout: 60_000 })
      .then(() => null, (error) => error);
    assert.equal(failure?.signal, null);
    assert.equal(failure?.code, 1);
    const said = `stdout:\n${failure.stdout}\nstderr:\n${failure.stderr}`;
    for (const file of lingering) {
      const name = file.replaceAll(".", "\\.");
      // Said in the file's own process when it is stopped, then in the run's report, which fails the run by name.
      assert.match(failure.stdout, new RegExp(`^jskit test: stopped ${name} [\\d.]+ s after its last test and after hooks, held open by: Timeout\\.$`, "mu"), said);
      assert.match(failure.stderr, new RegExp(`^ {2}${name} outlived its last test and after hooks by [\\d.]+ s and was stopped, held open by: Timeout\\. ` +
        "Close what its tests leave open \\(an interval, a server, a socket, a child process\\) in the test or an after hook\\.$", "mu"), said);
      assert.match(failure.stdout, new RegExp(`^✖ ${name} \\(`, "mu"), said);
    }
    assert.doesNotMatch(failure.stderr, /did not finish/u, said);
    // Every test passed, and the files that did not linger still finished and were reported.
    assert.doesNotMatch(failure.stdout, /^✖ (?!test\/linger|failing tests:)/mu, said);
    assert.match(failure.stdout, /^✔ declared late \(/mu, said);
    assert.equal(failure.stdout.match(/^✔ in a CommonJS file \(/gmu)?.length, 1, said);
    assert.match(failure.stderr, /^ {2}[\d.]+ s \/ 10\.0 min {2}test\/quick\.test\.js$/mu, said);
    // How long the other files' processes lived after their last test, against the bound.
    assert.match(failure.stderr, /^jskit test: the longest a file's process lived after its last test and after hooks, time \/ bound: [\d.]+ s \/ 1\.5 s {2}test\/(?:quick\.test\.js|declared-late\.test\.js|common\.test\.cjs)$/mu, said);
    const recorded = JSON.parse(await readFile(path.join(root, FILE_TIMES), "utf8"));
    assert.deepEqual(Object.keys(recorded).sort(), ["test/common.test.cjs", "test/declared-late.test.js", "test/quick.test.js"]);
  });
});

// 1.5 s of work without a break, which no timer can interrupt: past a 1 s linger bound, and well within the 10 s past it
// (graceMs) that the tests below leave a file's own stop before `jskit test` stops the file from outside.
const BUSY = "const busy = () => { const until = Date.now() + 1500; while (Date.now() < until); };\n";

test("jskit test fails a file still busy past the linger bound after its last test with nothing holding it open, busy, not held open", async () => {
  await withProject({
    // Busy as its process ends, with nothing open: it ends by itself, before its linger stop gets a turn.
    "test/busy-ends.test.js": `import { test } from "node:test";\n${BUSY}test("passes, then its process ends busy", () => {});\n` +
      "process.once(\"beforeExit\", busy);\n",
    // Busy in work its after hook starts: its process takes another turn after it, and the stop, late, finds nothing open.
    "test/busy-stopped.test.js": `import { after, test } from "node:test";\n${BUSY}test("passes, then its after hook starts work", () => {});\n` +
      "after(() => setImmediate(busy));\n",
    "test-time-bounds.json": { lingerMs: 1000, graceMs: 10_000 }
  }, async (root) => {
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
    const outcome = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env, timeout: 60_000 })
      .then((result) => ({ ...result, code: 0 }), (error) => error);
    const said = `stdout:\n${outcome.stdout}\nstderr:\n${outcome.stderr}`;
    assert.equal(outcome.code, 1, said);
    assert.match(outcome.stdout, /^✔ passes, then its process ends busy \(/mu, said);
    assert.match(outcome.stdout, /^✔ passes, then its after hook starts work \(/mu, said);
    // The run's report fails the file that ended by itself, by how long its process lived on.
    assert.doesNotMatch(outcome.stdout, /jskit test: stopped test\/busy-ends/u, said);
    assert.match(outcome.stderr, new RegExp("^ {2}test/busy-ends\\.test\\.js ended [\\d.]+ s after its last test and after hooks, past its 1\\.0 s linger " +
      "bound: busy, not held open\\. Find the work it still does after its last test and after hooks \\(work a test or an after hook " +
      "started without waiting for it\\) and finish it within them\\.$", "mu"), said);
    // The stopped one is said to be busy, where nothing held it open.
    assert.match(outcome.stdout, /^jskit test: stopped test\/busy-stopped\.test\.js [\d.]+ s after its last test and after hooks, busy, not held open: process\.getActiveResourcesInfo\(\) lists nothing\.$/mu, said);
    assert.match(outcome.stderr, new RegExp("^ {2}test/busy-stopped\\.test\\.js outlived its last test and after hooks by [\\d.]+ s and was stopped, busy, " +
      "not held open: process\\.getActiveResourcesInfo\\(\\) lists nothing\\. Find the work it still does after its last test", "mu"), said);
  });
});

// How long the work lasts that a file leaves running and the run must not wait for (SPIN, and each `sleep 30`): a run
// that ends sooner was not held by it, at any load. A tighter bound on the run's wall-clock time would also count its
// start-up, which grows with the machine's load.
const HELD_MS = 30_000;
// 30 s of work without a turn of the process's event loop, so no timer in it runs: bounded, so that a process left
// running ends by itself.
const SPIN = `const until = Date.now() + ${HELD_MS};\n`;

test("jskit test stops from outside a file whose process never yields past its stop time, names it, and leaves the other files alone", async () => {
  await withProject({
    // Each test keeps its process busy past the file's stop at 3 times its 2 s bound: a synchronous loop, a microtask loop.
    "test/spins.test.js": `import test from "node:test";\ntest("spins", () => {\n  ${SPIN}  while (Date.now() < until);\n});\n`,
    "test/microtasks.test.js": `import test from "node:test";\ntest("loops in microtasks", async () => {\n  ${SPIN}  while (Date.now() < until) await null;\n});\n`,
    // Its test passes, then work its after hook starts keeps its process busy past the 1 s linger bound.
    "test/busy-after.test.js": `import { after, test } from "node:test";\ntest("passes, then its after hook starts work", () => {});\n` +
      `after(() => setImmediate(() => {\n  ${SPIN}  while (Date.now() < until);\n}));\n`,
    "test/quick.test.js": "import test from \"node:test\";\ntest(\"quick\", () => {});\n",
    "test-time-bounds.json": { lingerMs: 1000, files: { "test/spins.test.js": 2000, "test/microtasks.test.js": 2000 } }
  }, async (root) => {
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "4" });
    const started = performance.now();
    const outcome = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env, timeout: 60_000 })
      .then((result) => ({ ...result, code: 0 }), (error) => error);
    const elapsed = performance.now() - started;
    const said = `after ${Math.round(elapsed)} ms\nstdout:\n${outcome.stdout}\nstderr:\n${outcome.stderr}`;
    assert.equal(outcome.signal ?? null, null, said);
    assert.equal(outcome.code, 1, said);
    // Stopped before their work would have ended (their stop times are checked below, from the report).
    assert.ok(elapsed < HELD_MS, said);
    for (const file of ["test/spins.test.js", "test/microtasks.test.js"]) {
      const name = file.replaceAll(".", "\\.");
      const stopped = new RegExp(`^ {2}${name} was stopped after ([\\d.]+) s, past 3 times its 2\\.0 s bound, not yielding to its event ` +
        "loop: it did not finish\\. Find what keeps its process busy without yielding \\(a synchronous loop, a microtask loop, a blocking " +
        "call such as execSync or spawnSync\\), which no timeout can interrupt, and make it end or yield\\.$", "mu").exec(outcome.stderr);
      assert.ok(stopped && Number(stopped[1]) >= 6 && Number(stopped[1]) < 10, said);
      assert.match(outcome.stderr, new RegExp(`^jskit test: stopped ${name} after [\\d.]+ s, past 3 times its 2\\.0 s bound, not yielding to ` +
        "its event loop\\.$", "mu"), said);
      assert.match(outcome.stdout, new RegExp(`^✖ ${name} \\(`, "mu"), said);
    }
    const lingered = new RegExp("^ {2}test/busy-after\\.test\\.js outlived its last test and after hooks by ([\\d.]+) s and was stopped, busy, " +
      "not yielding to its event loop\\. Find the work it still does after its last test and after hooks", "mu").exec(outcome.stderr);
    assert.ok(lingered && Number(lingered[1]) >= 1 && Number(lingered[1]) < 5, said);
    assert.match(outcome.stderr, /^jskit test: stopped test\/busy-after\.test\.js [\d.]+ s after its last test and after hooks, busy, not yielding to its event loop\.$/mu, said);
    // The other file passed, is named nowhere as stopped, and its time is the only one recorded.
    assert.match(outcome.stdout, /^✔ quick \(/mu, said);
    assert.doesNotMatch(`${outcome.stdout}${outcome.stderr}`, /quick\.test\.js (?:was stopped|outlived|ended)|stopped test\/quick/u, said);
    const recorded = JSON.parse(await readFile(path.join(root, FILE_TIMES), "utf8"));
    assert.deepEqual(Object.keys(recorded), ["test/quick.test.js"], said);
  });
});

test("jskit test stops from outside the processes a stopped file started, so a command it waits on ends and a pipe they share does not hold the run", async () => {
  await withProject({
    // Its test waits on a command that outlives its stop at 3 times its 1 s bound and shares its stdout.
    "test/blocked.test.js": "import { spawnSync } from \"node:child_process\";\nimport test from \"node:test\";\n" +
      "test(\"waits on a command\", () => {\n  spawnSync(\"sh\", [\"-c\", \"echo $$ > blocked.pid; exec sleep 30\"], { stdio: [\"ignore\", \"inherit\", \"inherit\"] });\n});\n",
    "test-time-bounds.json": { files: { "test/blocked.test.js": 1000 } }
  }, async (root) => {
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
    const started = performance.now();
    const outcome = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env, timeout: 60_000 })
      .then((result) => ({ ...result, code: 0 }), (error) => error);
    const elapsed = performance.now() - started;
    const said = `after ${Math.round(elapsed)} ms\nstdout:\n${outcome.stdout}\nstderr:\n${outcome.stderr}`;
    assert.equal(outcome.code, 1, said);
    // The run ends after the file's stop, before the command would have ended.
    assert.ok(elapsed < HELD_MS, said);
    const command = Number(await readFile(path.join(root, "blocked.pid"), "utf8"));
    assert.match(outcome.stderr, /^ {2}test\/blocked\.test\.js was stopped after [\d.]+ s, past 3 times its 1\.0 s bound, not yielding to its event loop: it did not finish\./mu, said);
    assert.match(outcome.stderr, new RegExp(`^jskit test: also stopped the process test/blocked\\.test\\.js started \\(${command}\\)\\.$`, "mu"), said);
    assert.ok(processEnded(command), said);
  });
});

test("a file's own stop ends the processes it started too, so one that shares its stdout does not hold the run", async () => {
  await withProject({
    // Its test leaves running a process that shares its stdout, which holds it open past the 1 s linger bound.
    "test/serves.test.js": "import { spawn } from \"node:child_process\";\nimport test from \"node:test\";\n" +
      "test(\"starts a server\", () => {\n  spawn(\"sh\", [\"-c\", \"echo $$ > server.pid; exec sleep 30\"], { stdio: [\"ignore\", \"inherit\", \"inherit\"] });\n});\n",
    // Its own stop comes first: the stop from outside would come only 10 s past the bound.
    "test-time-bounds.json": { lingerMs: 1000, graceMs: 10_000 }
  }, async (root) => {
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
    const started = performance.now();
    const outcome = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env, timeout: 60_000 })
      .then((result) => ({ ...result, code: 0 }), (error) => error);
    const elapsed = performance.now() - started;
    const said = `after ${Math.round(elapsed)} ms\nstdout:\n${outcome.stdout}\nstderr:\n${outcome.stderr}`;
    assert.equal(outcome.code, 1, said);
    // The run did not wait for the process the file started.
    assert.ok(elapsed < HELD_MS, said);
    const server = Number(await readFile(path.join(root, "server.pid"), "utf8"));
    // Its own stop, which names what held it open, stopped it, and the stop from outside, which says so on the run's
    // stderr, never did.
    assert.match(outcome.stdout, /^jskit test: stopped test\/serves\.test\.js [\d.]+ s after its last test and after hooks, held open by: .*ProcessWrap/mu, said);
    assert.doesNotMatch(outcome.stderr, /^jskit test: stopped test\/serves\.test\.js /mu, said);
    assert.match(outcome.stdout, new RegExp(`^jskit test: also stopped the process test/serves\\.test\\.js started \\(${server}\\)\\.$`, "mu"), said);
    assert.ok(processEnded(server), said);
  });
});

test("jskit test stops from outside a file whose exit listener never ends, its linger bound after it began to exit", async () => {
  await withProject({
    // Its test passes; then, as it exits, its own exit listener blocks.
    "test/exit-blocks.test.js": `import test from "node:test";\ntest("passes", () => {});\n` +
      `process.on("exit", () => {\n  ${SPIN}  while (Date.now() < until);\n});\n`,
    "test-time-bounds.json": { lingerMs: 1000 }
  }, async (root) => {
    // No coverage an outer run asks for (testEnvironment passes no NODE_V8_COVERAGE on), which would leave its exit to
    // finish.
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
    const started = performance.now();
    const outcome = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env, timeout: 60_000 })
      .then((result) => ({ ...result, code: 0 }), (error) => error);
    const elapsed = performance.now() - started;
    const said = `after ${Math.round(elapsed)} ms\nstdout:\n${outcome.stdout}\nstderr:\n${outcome.stderr}`;
    assert.equal(outcome.code, 1, said);
    // The run did not wait for its exit listener to end.
    assert.ok(elapsed < HELD_MS, said);
    const stopped = new RegExp("^ {2}test/exit-blocks\\.test\\.js was still exiting ([\\d.]+) s after its process began to exit, and it was " +
      "stopped, busy, not yielding to its event loop\\. Find what its process\\.on\\(\"exit\"\\) listeners do that never ends \\(a blocking call " +
      "such as execFileSync or spawnSync\\) and end it, or do that work in an after hook\\.$", "mu").exec(outcome.stderr);
    assert.ok(stopped && Number(stopped[1]) >= 1 && Number(stopped[1]) < 5, said);
    assert.match(outcome.stderr, /^jskit test: stopped test\/exit-blocks\.test\.js [\d.]+ s after its process began to exit, busy, not yielding to its event loop\.$/mu, said);
  });
});

test("jskit test leaves a file writing coverage to finish its exit past the linger bound, says so, and reports how long its exit took", async () => {
  await withProject({
    // Its exit listener takes 4 s, past the 1 s linger bound, as a large coverage write might.
    "test/exit-covered.test.js": `import test from "node:test";\ntest("passes", () => {});\n` +
      "process.on(\"exit\", () => {\n  const until = Date.now() + 4000;\n  while (Date.now() < until);\n});\n",
    "test-time-bounds.json": { lingerMs: 1000 }
  }, async (root) => {
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2", NODE_V8_COVERAGE: path.join(root, "coverage") });
    const outcome = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env, timeout: 60_000 })
      .then((result) => ({ ...result, code: 0 }), (error) => error);
    const said = `stdout:\n${outcome.stdout}\nstderr:\n${outcome.stderr}`;
    assert.equal(outcome.code, 0, said);
    assert.match(outcome.stderr, /^jskit test: test\/exit-covered\.test\.js has been exiting [\d.]+ s, past its 1\.0 s linger bound, and is not stopped from outside: Node writes its coverage \(NODE_V8_COVERAGE\) as it exits\.$/mu, said);
    const took = /^jskit test: the longest a file's process took to exit \(its exit listeners and Node's own exit work, to a quarter second\), time \/ bound: ([\d.]+) s \/ 1\.0 s {2}test\/exit-covered\.test\.js$/mu.exec(outcome.stderr);
    assert.ok(took && Number(took[1]) >= 3.9, said);
  });
});

test("a file's own hang stop ends the processes it started too, so one that shares its stdout does not hold the run", async () => {
  await withProject({
    // Its test starts a process sharing its stdout, then never ends, past its stop at 3 times its 1 s bound.
    "test/hangs-serving.test.js": "import { spawn } from \"node:child_process\";\nimport test from \"node:test\";\n" +
      "test(\"starts a server, then waits for ever\", () => {\n" +
      "  spawn(\"sh\", [\"-c\", \"echo $$ > server.pid; exec sleep 30\"], { stdio: [\"ignore\", \"inherit\", \"inherit\"] });\n" +
      "  return new Promise(() => setInterval(() => {}, 60_000));\n});\n",
    // Its own stop comes first: the stop from outside would come only 10 s past it.
    "test-time-bounds.json": { graceMs: 10_000, files: { "test/hangs-serving.test.js": 1000 } }
  }, async (root) => {
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
    const started = performance.now();
    const outcome = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env, timeout: 60_000 })
      .then((result) => ({ ...result, code: 0 }), (error) => error);
    const elapsed = performance.now() - started;
    const said = `after ${Math.round(elapsed)} ms\nstdout:\n${outcome.stdout}\nstderr:\n${outcome.stderr}`;
    assert.equal(outcome.code, 1, said);
    // The run did not wait for the process the file started.
    assert.ok(elapsed < HELD_MS, said);
    const server = Number(await readFile(path.join(root, "server.pid"), "utf8"));
    // Its own stop stopped it, and the stop from outside, which says so on the run's stderr, never did.
    assert.match(outcome.stdout, /^jskit test: stopped test\/hangs-serving\.test\.js after [\d.]+ s, past 3 times its 1\.0 s bound\.$/mu, said);
    assert.doesNotMatch(outcome.stderr, /^jskit test: stopped test\/hangs-serving\.test\.js /mu, said);
    assert.match(outcome.stdout, new RegExp(`^jskit test: also stopped the process test/hangs-serving\\.test\\.js started \\(${server}\\)\\.$`, "mu"), said);
    assert.ok(processEnded(server), said);
  });
});

test("jskit test stops from outside a file whose after hook blocks past its linger bound, and says to end the blocking work, not a wait", async () => {
  await withProject({
    // Its after hook blocks at once, or after a turn of its own: either way past the 1 s linger bound.
    "test/hook-blocks.test.js": `import { after, test } from "node:test";\ntest("passes", () => {});\n` +
      `after(() => {\n  ${SPIN}  while (Date.now() < until);\n});\n`,
    "test/hook-blocks-later.test.js": `import { after, test } from "node:test";\ntest("passes", () => {});\n` +
      `after(async () => {\n  await null;\n  ${SPIN}  while (Date.now() < until);\n});\n`,
    // Their own bounds would stop them as hangs only at 10 s.
    "test-time-bounds.json": { lingerMs: 1000, files: { "test/hook-blocks.test.js": 5000, "test/hook-blocks-later.test.js": 5000 } }
  }, async (root) => {
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
    const started = performance.now();
    const outcome = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env, timeout: 60_000 })
      .then((result) => ({ ...result, code: 0 }), (error) => error);
    const elapsed = performance.now() - started;
    const said = `after ${Math.round(elapsed)} ms\nstdout:\n${outcome.stdout}\nstderr:\n${outcome.stderr}`;
    assert.equal(outcome.code, 1, said);
    // The run did not wait for their after hooks to end.
    assert.ok(elapsed < HELD_MS, said);
    for (const file of ["test/hook-blocks.test.js", "test/hook-blocks-later.test.js"]) {
      const name = file.replaceAll(".", "\\.");
      const stopped = new RegExp(`^ {2}${name}'s after hooks still ran ([\\d.]+) s after its last test, and it was stopped, busy, not yielding ` +
        "to its event loop\\. Find the work its after hooks do without yielding \\(a synchronous loop, a microtask loop, a blocking call " +
        "such as execSync or spawnSync\\) and make it end, or run it asynchronously and await it\\.$", "mu").exec(outcome.stderr);
      assert.ok(stopped && Number(stopped[1]) >= 1 && Number(stopped[1]) < 5, said);
      assert.match(outcome.stderr, new RegExp(`^jskit test: stopped ${name} [\\d.]+ s after its last test, its after hooks still running, busy, ` +
        "not yielding to its event loop\\.$", "mu"), said);
    }
  });
});

test("jskit test runs a file whose stop record it cannot write with its own stop only, saying so, and never fails its hooks", { skip: process.getuid?.() === 0 && "root writes into a read-only directory" }, async () => {
  await withProject({
    // Its first test makes the run's stop records unwritable; its second, declared once the root's after() hooks have
    // begun (its tests so far having ended), so that its start writes its record in a node:test hook, gives them back.
    "test/unwritable.test.js": "import { chmodSync, readdirSync } from \"node:fs\";\nimport path from \"node:path\";\n" +
      "import { after, test } from \"node:test\";\n" +
      "const records = path.join(process.env.TMPDIR, readdirSync(process.env.TMPDIR).find((name) => name.startsWith(\"jskit-test-times-\")));\n" +
      "test(\"makes its stop records unwritable\", () => chmodSync(records, 0o555));\n" +
      "await new Promise((resolve) => after(() => resolve()));\n" +
      "test(\"gives them back\", () => chmodSync(records, 0o755));\n",
    "tmp/.keep": ""
  }, async (root) => {
    const tmp = path.join(root, "tmp");
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2", TMPDIR: tmp });
    const outcome = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env, timeout: 60_000 })
      .then((result) => ({ ...result, code: 0 }), (error) => error);
    // A run whose file never gave the records back leaves them for this test to remove.
    for (const name of await readdir(tmp)) await chmod(path.join(tmp, name), 0o755);
    const said = `stdout:\n${outcome.stdout}\nstderr:\n${outcome.stderr}`;
    assert.equal(outcome.code, 0, said);
    assert.match(outcome.stdout, /^✔ makes its stop records unwritable \(/mu, said);
    assert.match(outcome.stdout, /^✔ gives them back \(/mu, said);
    assert.match(`${outcome.stdout}\n${outcome.stderr}`, /jskit test: could not write test\/unwritable\.test\.js's record for its stop from outside \(EACCES\); only its own stop can stop it\./u, said);
  });
});

test("jskit test starts the linger bound once a file's after hooks end, and stops a file whose after hooks still run at the bound", async () => {
  await withProject({
    // Its after hook takes 1.2 s, then its process lives 1.2 s more: each within the 2 s bound, together past it.
    "test/teardown.test.js": "import { after, test } from \"node:test\";\ntest(\"passes, then tears down\", () => {});\n" +
      // jskit-test: fixed-wait - the 1.2 s an after hook takes, the time the linger bound must start after
      "after(async () => {\n  await new Promise((resolve) => setTimeout(resolve, 1200));\n  setTimeout(() => {}, 1200);\n});\n",
    // Its after hook never ends, waiting while its interval holds the process open.
    "test/hung-teardown.test.js": "import { after, test } from \"node:test\";\ntest(\"passes, then its after hook hangs\", () => {});\n" +
      "after(() => new Promise(() => setInterval(() => {}, 60_000)));\n",
    // The hung file's own bound would stop it as a hang only at a minute.
    "test-time-bounds.json": { lingerMs: 2000, files: { "test/hung-teardown.test.js": 30_000 } }
  }, async (root) => {
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
    const outcome = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env, timeout: 60_000 })
      .then((result) => ({ ...result, code: 0 }), (error) => error);
    const said = `stdout:\n${outcome.stdout}\nstderr:\n${outcome.stderr}`;
    assert.equal(outcome.code, 1, said);
    // The file whose after hook took most of the bound is not stopped, and its process lived on from that hook's end.
    assert.match(outcome.stdout, /^✔ passes, then tears down \(/mu, said);
    assert.doesNotMatch(outcome.stdout, /^✖ test\/teardown\.test\.js/mu, said);
    assert.doesNotMatch(`${outcome.stdout}${outcome.stderr}`, /test\/teardown\.test\.js (?:[\d.]+ s after|outlived|ended)/u, said);
    assert.match(outcome.stderr, /^jskit test: the longest a file's process lived after its last test and after hooks, time \/ bound: 1\.\d s \/ 2\.0 s {2}test\/teardown\.test\.js$/mu, said);
    // The file whose after hook never ends is stopped at the bound, saying so and what holds it open.
    const stopped = /^jskit test: stopped test\/hung-teardown\.test\.js ([\d.]+) s after its last test, its after hooks still running, held open by: Timeout\.$/mu
      .exec(outcome.stdout);
    assert.ok(stopped && Number(stopped[1]) >= 2 && Number(stopped[1]) < 10, said);
    assert.match(outcome.stderr, new RegExp("^ {2}test/hung-teardown\\.test\\.js's after hooks still ran [\\d.]+ s after its last test, " +
      "and it was stopped, held open by: Timeout\\. Find what its after hooks wait on that never ends \\(a server's open " +
      "connections, a child process, a promise nothing settles\\) and end it\\.$", "mu"), said);
  });
});

test("jskit test --databases takes the application's knexfile.js and its installed database runtime", async () => {
  await withProject({ "test/a.test.js": "" }, async (root) => {
    const env = testEnvironment();
    const missingKnexfile = await execFileAsync(process.execPath, [CLI_PATH, "test", "--databases"], { cwd: root, env })
      .then(() => null, (error) => error);
    assert.equal(missingKnexfile?.code, 1);
    assert.match(missingKnexfile.stderr, /^jskit test --databases reads the application's knexfile\.js, and .+ has none\.$/mu);

    await writeFile(path.join(root, "knexfile.js"), "export default {};\n");
    const missingRuntime = await execFileAsync(process.execPath, [CLI_PATH, "test", "--databases"], { cwd: root, env })
      .then(() => null, (error) => error);
    assert.equal(missingRuntime?.code, 1);
    assert.match(missingRuntime.stderr, /needs @jskit-ai\/database-runtime\/server\/testDatabases; install the application's JSKIT database driver\./u);
  });
});

const BUDGET_IMPORT = "import { testConcurrency } from \"@jskit-ai/jskit-catalog/test-budget\";\n";

test("jskit check fails test runs outside the budget: node --test, fixed counts and configs that ignore the budget", async () => {
  await withProject({
    "package.json": {
      name: "drifting",
      workspaces: ["packages/*"],
      scripts: {
        lint: "eslint .",
        test: "node --test --test-concurrency=1",
        "test:one": "node --env-file=.env --test tests/server/one.test.js",
        "test:client": "vitest run tests/client --maxWorkers=1",
        "test:e2e": "PLAYWRIGHT_PORT=4183 npx playwright test tests/e2e --workers=1",
        "test:custom": "jskit test --test-concurrency=2",
        tool: "node ./scripts/tool.js --test",
        setup: "npx playwright install chromium"
      }
    },
    "playwright.config.mjs": "export default { workers: 1 };\n",
    "vite.config.mjs": `${BUDGET_IMPORT}export default { test: { maxWorkers: testConcurrency(), fileParallelism: false } };\n`,
    "packages/main/package.json": { name: "@local/main", scripts: { test: "vitest run" } },
    "packages/main/vite.config.mjs": "export default {};\n"
  }, async (root) => {
    assert.deepEqual(await findings(root), [
      "package.json:8 test/node-test",
      "package.json:8 test/fixed-concurrency",
      "package.json:9 test/node-test",
      "package.json:10 test/vitest-workers",
      "package.json:11 test/playwright-workers",
      "package.json:12 test/fixed-concurrency",
      "packages/main/vite.config.mjs:1 test/vitest-workers",
      "playwright.config.mjs:1 test/playwright-workers",
      "playwright.config.mjs:1 test/playwright-global-timeout",
      "vite.config.mjs:2 test/vitest-workers"
    ]);
    const result = await checkTestRuns({ projectRoot: root, manifests: await discoverProjectManifests(root) });
    const report = formatTestRunsReport(result);
    assert.match(report, /^package\.json:8 {2}test\/node-test {2}scripts\.test runs node --test directly; use `jskit test`/mu);
    assert.match(report, /guide\/framework\/typed-features#test-files-run-in-parallel/u);
    assert.match(report, /JSKIT test runs: 10 error\(s\)\./u);
  });
  await withProject({
    "package.json": { name: "no-config", scripts: { "test:e2e": "playwright test", "test:unit": "vitest run -c config/unit.mjs" } }
  }, async (root) => {
    assert.deepEqual(await findings(root), ["config/unit.mjs:1 test/vitest-workers", "playwright.config.*:1 test/playwright-workers"]);
  });
});

const BROWSER_WORKERS_IMPORT = "import { browserTestWorkers } from \"@jskit-ai/jskit-catalog/browser-tests\";\n";

// An application's own Playwright config (not browserTestConfig()) that starts its own server per worker in a
// globalSetup, as one did, with its workers from the whole test budget, as this check required: on a test host whose
// runner gave the run 3 slots (V64_TEST_CONCURRENCY 6, two threads a slot), it started 6 workers, and 8 once the runner
// lent it idle slots, each a browser and an app server: about two threads each, so twice what the runner gave.
const WHOLE_BUDGET_CONFIG = `import { defineConfig } from "@playwright/test";
${BUDGET_IMPORT}
const managedBaseUrl = String(process.env.PLAYWRIGHT_BASE_URL || "").trim();

export default defineConfig({
  testDir: "./tests/e2e",
  ...(managedBaseUrl ? { workers: 1 } : { workers: testConcurrency() }),
  globalTimeout: 600_000,
  ...(managedBaseUrl ? {} : { globalSetup: "./tests/e2e/globalSetup.mjs" })
});
`;

test("jskit check refuses a Playwright config whose workers are the whole test budget, twice the browsers the runner gives", async () => {
  // The runner's 3 slots: the config started one worker per budget thread, where a worker drives a browser and a server.
  const runner = { V64_TEST_CONCURRENCY: "6" };
  assert.equal(testConcurrency({ env: runner }), 6);
  assert.equal(browserTestWorkers({ env: runner, argv: [] }), 3);
  const app = (config) => ({
    "package.json": { name: "own-browser-setup", scripts: { "test:e2e": "playwright test tests/e2e" } },
    "playwright.config.mjs": config
  });
  await withProject(app(WHOLE_BUDGET_CONFIG), async (root) => {
    assert.deepEqual(await findings(root), ["playwright.config.mjs:8 test/playwright-workers"]);
    const report = formatTestRunsReport(await checkTestRuns({ projectRoot: root, manifests: await discoverProjectManifests(root) }));
    assert.match(report, /^playwright\.config\.mjs:8 {2}test\/playwright-workers {2}playwright's workers are not browserTestWorkers\(\): each worker drives a browser, and its own app server where it starts one, about two threads, so it takes half the test budget \(1 on a managed target\); set `workers: browserTestWorkers\(\)` from @jskit-ai\/jskit-catalog\/browser-tests\.$/mu);
  });
  const fixed = WHOLE_BUDGET_CONFIG.replace(BUDGET_IMPORT, BROWSER_WORKERS_IMPORT)
    .replace("...(managedBaseUrl ? { workers: 1 } : { workers: testConcurrency() }),", "workers: browserTestWorkers(),");
  assert.notEqual(fixed, WHOLE_BUDGET_CONFIG);
  await withProject(app(fixed), async (root) => assert.deepEqual(await findings(root), []));
});

test("jskit check passes an app whose runs use jskit test and whose configs read the budget", async () => {
  const app = {
    "package.json": {
      name: "budgeted",
      scripts: { test: "jskit test", "test:client": "vitest run tests/client", "test:e2e": "playwright test tests/e2e" }
    },
    "package-lock.json": { name: "budgeted", lockfileVersion: 3, packages: { "": { name: "budgeted" } } },
    "playwright.config.mjs": `${BROWSER_WORKERS_IMPORT}export default { workers: browserTestWorkers(), globalTimeout: 20 * 60_000 };\n`,
    "vite.config.mjs": `${BUDGET_IMPORT}export default { test: { maxWorkers: testConcurrency() } };\n`
  };
  await withProject(app, async (root) => {
    assert.deepEqual(await findings(root), []);
    const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, "check", "--root", root]);
    assert.match(stdout, /^JSKIT test runs use the machine's test budget in 1 manifest\(s\)\.$/mu);
  });
  await withProject({ ...app, "playwright.config.mjs": "export default {};\n" }, async (root) => {
    const failure = await execFileAsync(process.execPath, [CLI_PATH, "check", "--root", root]).then(() => null, (error) => error);
    assert.equal(failure?.code, 1);
    assert.match(failure.stderr, /^playwright\.config\.mjs:1 {2}test\/playwright-workers {2}playwright's workers are not browserTestWorkers\(\): each worker drives a browser, and its own app server where it starts one, about two threads, so it takes half the test budget \(1 on a managed target\); set `workers: browserTestWorkers\(\)` from @jskit-ai\/jskit-catalog\/browser-tests\.$/mu);
  });
});

test("tests run as APP_ENV=test and log at warn unless LOG_LEVEL asks for more, so a failure stays readable", () => {
  const quiet = {};
  useTestAppEnvironment(quiet, "jskit test");
  assert.deepEqual(quiet, { APP_ENV: "test", LOG_LEVEL: "warn" });
  const asked = { APP_ENV: "development", LOG_LEVEL: "debug" };
  useTestAppEnvironment(asked, "jskit browser tests");
  assert.deepEqual(asked, { APP_ENV: "test", LOG_LEVEL: "debug" });
});

test("jskit test gives every test file LOG_LEVEL=warn unless the shell names a level", async () => {
  await withProject({
    "package.json": { name: "log-level-fixture", private: true, type: "module" },
    "test/level.test.js": "import assert from \"node:assert/strict\";\nimport test from \"node:test\";\n" +
      "test(\"logs at the level asked\", () => assert.equal(process.env.LOG_LEVEL, process.env.EXPECTED_LOG_LEVEL));\n"
  }, async (root) => {
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "1" });
    for (const [LOG_LEVEL, EXPECTED_LOG_LEVEL] of [[undefined, "warn"], ["debug", "debug"]]) {
      const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env: { ...env, LOG_LEVEL, EXPECTED_LOG_LEVEL } });
      assert.match(stdout, /pass 1\b/u, String(LOG_LEVEL));
    }
  });
});

test("jskit check names an app whose logger options take no level from LOG_LEVEL, so its test servers log every request", async () => {
  const app = {
    "package.json": { name: "logged", scripts: { test: "jskit test" } },
    "package-lock.json": { name: "logged", lockfileVersion: 3, packages: { "": { name: "logged" } } },
    "server/lib/loggerOptions.js": "import pino from \"pino\";\n\nfunction buildLoggerOptions() {\n  return { serializers: { error: pino.stdSerializers.err } };\n}\n\n" +
      "export { buildLoggerOptions };\n"
  };
  await withProject(app, async (root) => {
    assert.deepEqual(await findings(root), ["server/lib/loggerOptions.js:3 test/log-level"]);
    const failure = await execFileAsync(process.execPath, [CLI_PATH, "check", "--root", root]).then(() => null, (error) => error);
    assert.equal(failure?.code, 1);
    assert.match(failure.stderr, /^server\/lib\/loggerOptions\.js:3 {2}test\/log-level {2}buildLoggerOptions\(\) takes no level from LOG_LEVEL, so a test server logs every request at info: give its options `level: String\(runtimeEnv\.LOG_LEVEL \|\| ""\)\.trim\(\) \|\| "info"`/mu);
  });
  const levelled = "function buildLoggerOptions(runtimeEnv) {\n  return { level: String(runtimeEnv.LOG_LEVEL || \"\").trim() || \"info\" };\n}\n";
  await withProject({ ...app, "server/lib/loggerOptions.js": levelled }, async (root) => {
    assert.deepEqual(await findings(root), []);
  });
});

test("jskit test runs every test file with APP_ENV=test, and refuses where APP_ENV is staging or production", async () => {
  await withProject({
    "package.json": { name: "app-env-fixture", private: true, type: "module" },
    "test/environment.test.js": "import assert from \"node:assert/strict\";\nimport test from \"node:test\";\n" +
      "test(\"runs as APP_ENV=test\", () => assert.equal(process.env.APP_ENV, \"test\"));\n"
  }, async (root) => {
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "1" });
    for (const APP_ENV of [undefined, "development", "test"]) {
      const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env: { ...env, APP_ENV } });
      assert.match(stdout, /pass 1\b/u, String(APP_ENV));
    }
    for (const APP_ENV of ["staging", "production"]) {
      const failure = await execFileAsync(process.execPath, [CLI_PATH, "test"], { cwd: root, env: { ...env, APP_ENV } })
        .then(() => null, (error) => error);
      assert.equal(failure?.code, 1, APP_ENV);
      assert.equal(failure.stderr, `jskit test runs tests with APP_ENV=test, and APP_ENV is ${APP_ENV} here: tests never run ` +
        "on a staging or production server. Run them where APP_ENV is unset, development or test.\n");
    }
  });
});

// 0.8 s on a 2-CPU test machine (26 Dec 2026), within jskit test's 10 s test timeout.
test("jskit test ends at a SIGTERM: no later run starts, it exits 143 and records no file times", async () => {
  await withProject({
    "test/slow.test.js": "import { writeFileSync } from \"node:fs\";\nimport test from \"node:test\";\n" +
      "test(\"waits to be stopped\", async () => {\n  writeFileSync(\"slow.started\", \"\");\n" +
      "  await new Promise(() => setInterval(() => {}, 60_000));\n});\n",
    "test/shared.test.js": `${ALONE_LINE}\nimport { writeFileSync } from "node:fs";\nimport test from "node:test";\n` +
      "test(\"runs after the others\", () => writeFileSync(\"alone.ran\", \"\"));\n"
  }, async (root) => {
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2" });
    const child = spawn(process.execPath, [CLI_PATH, "test"], { cwd: root, env, stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    const deadline = Date.now() + 30_000;
    while (!existsSync(path.join(root, "slow.started")) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(existsSync(path.join(root, "slow.started")), "the slow file never started");
    child.kill("SIGTERM");
    assert.deepEqual(await exited, { code: 143, signal: null });
    assert.equal(existsSync(path.join(root, "alone.ran")), false, "the alone run started after the signal");
    assert.equal(existsSync(path.join(root, FILE_TIMES)), false, "the interrupted run recorded its file times");
  });
});
