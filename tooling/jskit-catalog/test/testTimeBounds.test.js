import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { checkTestRuns, formatTestRunsReport } from "../scripts/testing/runs.mjs";
import { checkTestTimes, readTestTimeBounds, resolveTestTimeBounds } from "../scripts/testing/time-report.mjs";
import { testEnvironment } from "./support/environment.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL("../scripts/jskit.mjs", import.meta.url));

async function withProject(files, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-time-bounds-"));
  try {
    await writeProject(root, files);
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeProject(root, files) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
}

/** `jskit test` in `root`, outside this run's own node --test context: its exit code and output. */
async function jskitTest(root, args = []) {
  const env = testEnvironment({ V64_TEST_CONCURRENCY: "1" });
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, "test", ...args], { cwd: root, env, timeout: 60_000 });
    return { code: 0, output: stdout + stderr };
  } catch (error) {
    return { code: error.code, output: String(error.stdout) + String(error.stderr) };
  }
}

const git = (root, ...args) => execFileAsync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root });

async function testRunsFindings(root) {
  const result = await checkTestRuns({ projectRoot: root, manifests: [] });
  return { result, report: formatTestRunsReport(result) };
}

// A test that sleeps `ms`, as a stand-in for one whose work takes that long.
const SLEEPS = (ms) => `import test from "node:test";
test("takes ${ms} ms", async () => {
  // jskit-test: fixed-wait - the run time this stand-in test simulates against its 500 ms testMs, within --test-timeout=5000
  await new Promise((resolve) => setTimeout(resolve, ${ms}));
});
`;

test("jskit test gives each test 3 times test-time-bounds.json's testMs, warning of one past testMs, unless the command passes --test-timeout", async () => {
  await withProject({ "test-time-bounds.json": { testMs: 500 }, "test/slow.test.js": SLEEPS(750) }, async (root) => {
    assert.equal(readTestTimeBounds(path.join(root, "test")).testMs, 10_000, "JSKIT's default: low");
    assert.equal(readTestTimeBounds(root).testMs, 500);
    // 1.5 times testMs: a warning line, and the run passes.
    const warned = await jskitTest(root);
    assert.equal(warned.code, 0, warned.output);
    assert.match(warned.output, /^jskit test: warning: test\/slow\.test\.js: takes 750 ms took 0\.[78] s, past its 0\.5 s limit \(×1\.[5-9]\)$/mu);
    // 3.1 times testMs: its timeout, 3 times testMs, fails it.
    await writeFile(path.join(root, "test/slow.test.js"), SLEEPS(1550));
    const failed = await jskitTest(root);
    assert.equal(failed.code, 1, failed.output);
    assert.match(failed.output, /test timed out after 1500ms/u);
    const own = await jskitTest(root, ["--test-timeout=5000"]);
    assert.equal(own.code, 0, own.output);
    assert.doesNotMatch(own.output, /warning: test\/slow/u);
  });
});

test("a file or the run past its bound warns below 3 times it and passes, and fails at 3 times it", () => {
  const bounds = { runMs: 10_000, fileMs: 60_000, files: { "test/a.test.js": 1000 } };
  const warned = checkTestTimes({ bounds, files: { "test/a.test.js": 1500 }, tests: [], wallMs: 15_000 });
  assert.deepEqual(warned.overruns, []);
  assert.match(warned.report, /^jskit test: warning: test\/a\.test\.js took 1\.5 s, past its 1\.0 s limit \(×1\.5\)$/mu);
  assert.match(warned.report, /^jskit test: warning: the run took 15\.0 s, past its 10\.0 s limit \(×1\.5\)$/mu);
  const failed = checkTestTimes({ bounds, files: { "test/a.test.js": 3100 }, tests: [], wallMs: 31_000 });
  assert.deepEqual(failed.overruns, [
    "test/a.test.js took 3.1 s, past 3 times its 1.0 s bound.",
    "The run took 31.0 s, past 3 times its 10.0 s bound."
  ]);
  assert.doesNotMatch(failed.report, /warning:/u);
});

test("jskit check refuses a time bound added or raised since the checkout's base without a reason of its own, and keeps lowering, tightening and moving free", async () => {
  await withProject({
    "test/a.test.js": "",
    "test/b.test.js": "",
    "tests/e2e/c.spec.mjs": "test.describe(\"opens\", () => {\n  test(\"signs in\", async () => {});\n});\n",
    "test-time-bounds.json": { fileMs: 15000, files: { "test/a.test.js": 40000, "test/b.test.js": 60000 } }
  }, async (root) => {
    await git(root, "init", "-q", "-b", "main");
    await git(root, "add", "-A");
    await git(root, "commit", "-q", "-m", "base");
    await git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    // Raised a, lowered b, added a browser test's budget and raised the browser default, none with a reason.
    await writeProject(root, {
      "test-time-bounds.json": {
        fileMs: 15000,
        files: { "test/a.test.js": 50000, "test/b.test.js": 30000 },
        browser: { testMs: 60000, tests: { "tests/e2e/c.spec.mjs": { "opens › signs in": { ms: 45000, measuredMs: 20000 } } } }
      }
    });
    const unexplained = await testRunsFindings(root);
    assert.equal(unexplained.result.ok, false, unexplained.report);
    const reasons = unexplained.result.findings.filter((finding) => finding.rule === "test/time-bound-reason");
    assert.deepEqual(reasons.map((finding) => finding.message.split(/ is (?:added|raised)/u)[0]).sort(),
      ["browser › tests/e2e/c.spec.mjs › opens › signs in", "browser.testMs", "files › test/a.test.js"]);
    assert.match(reasons[0].message, /without a reason: .*"reason": "<why the work needs it, with the measurement>"/u);
    // The same bounds, each added or raised one with its reason, pass; after a commit on the default branch, its parent
    // is the base.
    await writeProject(root, {
      "test-time-bounds.json": {
        fileMs: 15000,
        files: { "test/a.test.js": { ms: 50000, reason: "measured 24.1 s on CI" }, "test/b.test.js": 30000 },
        browser: {
          testMs: { ms: 60000, reason: "every test drives two browsers" },
          tests: { "tests/e2e/c.spec.mjs": { "opens › signs in": { ms: 45000, measuredMs: 20000, reason: "a real sign-in" } } }
        }
      }
    });
    const explained = await testRunsFindings(root);
    assert.equal(explained.result.ok, true, explained.report);
    await git(root, "commit", "-q", "-am", "bounds");
    await git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    assert.equal((await testRunsFindings(root)).result.ok, true);
    // On a branch of its own, the bounds are compared with that commit. A raise needs a reason of its own there: the
    // one the bound already had does not cover it.
    await git(root, "checkout", "-q", "-b", "work");
    await writeProject(root, { "test/e.test.js": "" });
    await git(root, "add", "-A");
    await git(root, "commit", "-q", "-m", "work");
    const raised = (reason) => ({
      fileMs: 15000,
      files: { "test/a.test.js": { ms: 70000, reason }, "test/b.test.js": 30000 },
      browser: {
        testMs: { ms: 60000, reason: "every test drives two browsers" },
        tests: { "tests/e2e/c.spec.mjs": { "opens › signs in": { ms: 45000, measuredMs: 20000, reason: "a real sign-in" } } }
      }
    });
    await writeProject(root, { "test-time-bounds.json": raised("measured 24.1 s on CI") });
    const kept = await testRunsFindings(root);
    assert.deepEqual(kept.result.findings.map((finding) => finding.message.split(",")[0]),
      ["files › test/a.test.js is raised since its merge base with origin/main"], kept.report);
    assert.match(kept.result.findings[0].message, /keeping the reason it had: find what got slow/u);
    await writeProject(root, { "test-time-bounds.json": raised("measured 33.9 s on CI once its import grew") });
    assert.equal((await testRunsFindings(root)).result.ok, true);
    // An entry moved unchanged to its renamed file, and new ones that only tighten the defaults, need none; while the
    // old file is still there, the entry is a new one.
    await writeProject(root, {
      "test/b2.test.js": "",
      "test/d.test.js": "",
      "test-time-bounds.json": {
        fileMs: 15000,
        files: { "test/a.test.js": { ms: 50000, reason: "measured 24.1 s on CI" }, "test/b2.test.js": 30000, "test/d.test.js": 5000 },
        browser: {
          testMs: { ms: 60000, reason: "every test drives two browsers" },
          tests: { "tests/e2e/c.spec.mjs": { "opens › signs in": { ms: 45000, measuredMs: 20000, reason: "a real sign-in" }, "opens": 20000 } }
        }
      }
    });
    const copied = await testRunsFindings(root);
    assert.deepEqual(copied.result.findings.map((finding) => finding.message.split(",")[0]),
      ["files › test/b2.test.js is added since its merge base with origin/main"], copied.report);
    await rm(path.join(root, "test/b.test.js"));
    const moved = await testRunsFindings(root);
    assert.equal(moved.result.ok, true, moved.report);
  });
});

test("jskit check refuses a time bound for a file that does not exist, naming it and the fix", async () => {
  await withProject({
    "test/a.test.js": "",
    // A title only a run knows: built by concatenation, from an import, or with an escaped quote.
    "tests/e2e/kept.spec.mjs": "import { roles } from \"./roles.mjs\";\nfor (const role of roles) test(\"signs in as \" + role, async () => {});\ntest('an owner\\'s page', async () => {});\n",
    "test-time-bounds.json": {
      files: { "test/a.test.js": 40000, "test/gone.test.js": 40000 },
      browser: {
        tests: {
          "tests/e2e/moved.spec.mjs": { "opens": { ms: 45000, measuredMs: 20000, reason: "measured" } },
          "tests/e2e/kept.spec.mjs": {
            "signs in as admin": { ms: 45000, measuredMs: 20000, reason: "measured" },
            "an owner's page": { ms: 45000, measuredMs: 20000, reason: "measured" }
          }
        }
      }
    }
  }, async (root) => {
    const { result, report } = await testRunsFindings(root);
    const stale = result.findings.filter((finding) => finding.rule === "test/time-bound-stale");
    // A browser test's entry is checked here only for its spec; `jskit test-bounds record` drops one whose test a run
    // of the whole suite did not have.
    assert.deepEqual(stale.map((finding) => finding.message.split(" bounds ")[0]),
      ["files › test/gone.test.js", "browser › tests/e2e/moved.spec.mjs › opens"], report);
    assert.match(stale[0].message, /which does not exist, so it bounds nothing: move the entry to the file's new path, or remove it\./u);
    assert.deepEqual(stale.map((finding) => finding.line), [4, 9]);
    // Not a Git checkout: the reason rule says it compared nothing.
    assert.match(report, /test-time-bounds\.json was not compared with an earlier version, as it is not a Git checkout/u);
  });
});

test("a run's report warns when its files took noticeably longer than the last time each ran, naming those that grew most", () => {
  const bounds = readTestTimeBounds(os.tmpdir());
  const previous = { "test/a.test.js": 60_000, "test/b.test.js": 50_000, "test/c.test.js": 40_000 };
  const grown = { "test/a.test.js": 61_000, "test/b.test.js": 95_000, "test/c.test.js": 42_000, "test/new.test.js": 9000 };
  const report = (finished) => checkTestTimes({ bounds, files: finished, tests: [], wallMs: 1000, previous, finished }).report;
  // 198 s against 150 s: 32% and 48 s more.
  assert.match(report(grown), /jskit test: warning: these 3 test files took 3\.3 min in all, 32% more than the 2\.5 min they took the last time each ran; grew most:\n {2}\+45\.0 s {2}test\/b\.test\.js\n {2}\+2\.0 s {2}test\/c\.test\.js\n {2}\+1\.0 s {2}test\/a\.test\.js\n/u);
  // 10% more, or more than 20% of a small suite but under 30 s: no warning.
  assert.doesNotMatch(report({ "test/a.test.js": 66_000, "test/b.test.js": 55_000, "test/c.test.js": 44_000 }), /warning/u);
  assert.doesNotMatch(checkTestTimes({ bounds, files: {}, tests: [], wallMs: 1000, previous: { "test/a.test.js": 1000 },
    finished: { "test/a.test.js": 20_000 } }).report, /warning/u);
});

test("test-time-bounds.json's graceMs is at least two of the outside stop's looks", () => {
  const refusal = { message: "test-time-bounds.json: graceMs must be at least 500 ms, two of the outside stop's looks." };
  assert.throws(() => resolveTestTimeBounds({ graceMs: 499 }), refusal);
  assert.throws(() => resolveTestTimeBounds({ graceMs: { ms: 100, reason: "a fast machine" } }), refusal);
  assert.equal(resolveTestTimeBounds({ graceMs: 500 }).graceMs, 500);
  assert.equal(resolveTestTimeBounds({ graceMs: { ms: 2000, reason: "a loaded machine" } }).graceMs, 2000);
});
