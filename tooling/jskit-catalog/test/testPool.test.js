import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { runTestPool } from "../scripts/testing/command.mjs";
import { FILE_TIMES } from "../scripts/testing/time-report.mjs";
import { testEnvironment } from "./support/environment.js";

const execFileAsync = promisify(execFile);
const TEST_COMMAND = new URL("../scripts/testing/command.mjs", import.meta.url).href;

async function withProject(files, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-test-pool-"));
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

/**
 * Runs runTestPool(groups) in a process of its own, as a script does, and resolves to its exit code and output; `prelude`,
 * code the script runs before the pool.
 */
async function runPool(root, groups, budget, options = {}, prelude = "") {
  await writeFile(path.join(root, "pool.mjs"), `import { runTestPool } from ${JSON.stringify(TEST_COMMAND)};
${prelude}
process.exitCode = await runTestPool(${JSON.stringify(groups)}, ${JSON.stringify(options)});
`);
  // Without the outer runner's NODE_TEST_CONTEXT, the pool's runs report on stdout instead of to this runner.
  const env = testEnvironment({ V64_TEST_CONCURRENCY: String(budget) });
  return execFileAsync(process.execPath, ["pool.mjs"], { cwd: root, env, timeout: 60_000 })
    .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), (error) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));
}

// A pooled file: it runs in its group's directory with its group's environment, marks itself running while it runs
// beside `other` (which it waits for, so both pass only when they run at the same time), and is guarded unless it is
// the network file.
const BESIDE = (self, other, { network = false } = {}) => `${network ? "// jskit-test: network - it checks the pool runs it unguarded\n" : ""}import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
const marks = process.env.POOL_MARKS;
test("${self} runs beside ${other}, in its group's directory and environment", async () => {
  assert.equal(process.cwd(), path.dirname(path.dirname(fileURLToPath(import.meta.url))));
  assert.equal(path.basename(process.cwd()), process.env.POOL_GROUP);
  assert.equal(/network-guard-preload/u.test(process.env.NODE_OPTIONS ?? ""), ${!network});
  writeFileSync(path.join(marks, "${self}.running"), "");
  const deadline = Date.now() + 10_000;
  while (!existsSync(path.join(marks, "${other}.running")) && !existsSync(path.join(marks, "${other}.done")) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(existsSync(path.join(marks, "${other}.running")) || existsSync(path.join(marks, "${other}.done")), "${other} never ran beside ${self}");
  writeFileSync(path.join(marks, "${self}.done"), "");
  rmSync(path.join(marks, "${self}.running"));
});
`;
// The alone file: every other file has finished, and none is running.
const ALONE = `// jskit-test: alone - it checks that it runs on its own
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
const marks = process.env.POOL_MARKS;
test("runs after every other file of every group, on its own", () => {
  for (const name of ["left", "right", "network"]) assert.ok(existsSync(path.join(marks, \`\${name}.done\`)), name);
  assert.deepEqual(readdirSync(marks).filter((name) => name.endsWith(".running")), []);
});
`;

test("runTestPool runs every group's files at once within the budget, each in its group's directory and environment, then the alone files", async () => {
  await withProject({
    "a/test/left.test.js": BESIDE("left", "right"),
    "b/test/right.test.js": BESIDE("right", "left"),
    "b/test/network.test.js": BESIDE("network", "left", { network: true }),
    "b/test/shared.test.js": ALONE,
    "marks/.keep": ""
  }, async (root) => {
    const marks = path.join(root, "marks");
    const groups = ["a", "b"].map((name) => ({ name, cwd: path.join(root, name), args: [], env: { POOL_GROUP: name, POOL_MARKS: marks } }));
    const { code, stdout, stderr } = await runPool(root, groups, 3);
    assert.equal(code, 0, `${stdout}\n${stderr}`);
    assert.match(stderr, /^jskit test: 4 test file\(s\) of 2 group\(s\), 3 at a time \(V64_TEST_CONCURRENCY\), the longest first\.$/mu);
    assert.match(stderr, /^jskit test: b: test\/shared\.test\.js runs alone: it checks that it runs on its own$/mu);
    assert.match(stderr, /^jskit test: b: test\/network\.test\.js reaches the network: it checks the pool runs it unguarded$/mu);
    // Each file's report is printed whole, under its group and file.
    for (const [group, file] of [["a", "left"], ["b", "right"], ["b", "network"], ["b", "shared"]]) {
      assert.match(stdout, new RegExp(`^# ${group}: test/${file}\\.test\\.js$`, "mu"), file);
    }
    assert.equal((stdout.match(/^ℹ pass 1$/gmu) ?? []).length, 4);
    assert.match(stderr, /^jskit test: 4 test file\(s\) in [\d.]+ s \(bound 45\.0 min\); the slowest, time \/ bound:$/mu);
    assert.match(stderr, /^ {2}[\d.]+ s \/ 10\.0 min {2}a: test\/left\.test\.js$/mu);
    // Each group records its own files' times, where `jskit test` in its directory reads them.
    assert.deepEqual(Object.keys(JSON.parse(await readFile(path.join(root, "a", FILE_TIMES), "utf8"))), ["test/left.test.js"]);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(path.join(root, "b", FILE_TIMES), "utf8"))).sort(),
      ["test/network.test.js", "test/right.test.js", "test/shared.test.js"]);
  });
});

test("runTestPool runs the longest files first by their groups' records, files with none before them, and fails with any file", async () => {
  const ORDERED = (name) => `import { appendFileSync } from "node:fs";
import test from "node:test";
test("${name}", () => appendFileSync(process.env.POOL_ORDER, "${name}\\n"));
`;
  await withProject({
    "a/test/short.test.js": ORDERED("short"),
    "a/test/long.test.js": ORDERED("long"),
    "a/test/new.test.js": ORDERED("new"),
    "b/test/middle.test.js": ORDERED("middle"),
    [`a/${FILE_TIMES}`]: { "test/short.test.js": 100, "test/long.test.js": 9000 },
    [`b/${FILE_TIMES}`]: { "test/middle.test.js": 4000 }
  }, async (root) => {
    const order = path.join(root, "order.txt");
    const groups = ["a", "b"].map((name) => ({ name, cwd: path.join(root, name), args: [], env: { POOL_ORDER: order } }));
    const { code, stdout, stderr } = await runPool(root, groups, 1);
    assert.equal(code, 0, `${stdout}\n${stderr}`);
    assert.equal(await readFile(order, "utf8"), "new\nlong\nmiddle\nshort\n");

    // A failing file fails the pool, which still runs every other file and names it at the end.
    await writeFile(path.join(root, "b/test/failing.test.js"), "import test from \"node:test\";\ntest(\"fails\", () => { throw new Error(\"no\"); });\n");
    await rm(order);
    const failed = await runPool(root, groups, 2);
    assert.equal(failed.code, 1);
    assert.deepEqual((await readFile(order, "utf8")).trim().split("\n").sort(), ["long", "middle", "new", "short"]);
    assert.match(failed.stderr, /^jskit test: 1 of 5 test file\(s\) failed:\n {2}b: test\/failing\.test\.js$/mu);
  });
});

test("runTestPool takes each group's files and globs as its `jskit test` script would, and refuses node options", async () => {
  await withProject({
    "a/test/one.test.js": "import test from \"node:test\";\ntest(\"one\", () => {});\n",
    "a/test/two.test.js": "import test from \"node:test\";\ntest(\"two\", () => {});\n",
    "a/other/three.test.js": "import test from \"node:test\";\ntest(\"three\", () => {});\n"
  }, async (root) => {
    const groups = [{ name: "a", cwd: path.join(root, "a"), args: ["test/*.test.js"] }];
    const { code, stdout, stderr } = await runPool(root, groups, 2);
    assert.equal(code, 0, `${stdout}\n${stderr}`);
    assert.match(stderr, /^jskit test: 2 test file\(s\) of 1 group\(s\)/mu);
    assert.doesNotMatch(stdout, /three/u);
    await assert.rejects(runTestPool([{ name: "a", cwd: path.join(root, "a"), args: ["--test-reporter", "dot"] }]),
      /a: runTestPool takes test files and globs, not node options \(--test-reporter\)/u);
    assert.equal(existsSync(path.join(root, "a", FILE_TIMES)), true);
  });
});

test("runTestPool hands every file's events to the reporters it is given, in place of its spec report", async () => {
  await withProject({
    "a/test/one.test.js": "import test from \"node:test\";\ntest(\"one passes\", () => {});\n",
    "b/test/two.test.js": "import test from \"node:test\";\ntest(\"two fails\", () => { throw new Error(\"two\"); });\n"
  }, async (root) => {
    const groups = ["a", "b"].map((name) => ({ name, cwd: path.join(root, name), args: [] }));
    const reporters = [{ name: "junit", destination: path.join(root, "report.xml") }, { name: "tap", destination: "stdout" }];
    const { code, stdout, stderr } = await runPool(root, groups, 2, { reporters });
    assert.equal(code, 1, `${stdout}\n${stderr}`);
    // One report of the whole run, each test in it once, with its outcome.
    const xml = await readFile(path.join(root, "report.xml"), "utf8");
    assert.equal((xml.match(/<testsuites>/gu) ?? []).length, 1);
    assert.match(xml, /<testcase name="one passes"[^>]*\/>/u);
    assert.match(xml, /<testcase name="two fails"[^>]*>\s*<failure/u);
    // The run's counts, once, over every file, as node --test's run reports them.
    assert.deepEqual(xml.match(/<!-- (?:tests|pass|fail) \d+ -->/gu), ["<!-- tests 2 -->", "<!-- pass 1 -->", "<!-- fail 1 -->"]);
    assert.match(stdout, /^ok 1 - one passes$/mu);
    assert.match(stdout, /^not ok 1 - two fails$/mu);
    assert.equal((stdout.match(/^# tests 2$/gmu) ?? []).length, 1);
    assert.doesNotMatch(stdout, /^# [ab]: test\//mu);
    assert.match(stderr, /^jskit test: 1 of 2 test file\(s\) failed:\n {2}b: test\/two\.test\.js$/mu);
  });
});

test("runTestPool gives its reporters a file whose run throws as a failed test, and says what went wrong on stderr", async () => {
  await withProject({
    "a/test/one.test.js": "import test from \"node:test\";\ntest(\"one passes\", () => {});\n",
    "b/test/broken.test.js": "import test from \"node:test\";\ntest(\"broken passes\", () => {});\n"
  }, async (root) => {
    const groups = ["a", "b"].map((name) => ({ name, cwd: path.join(root, name), args: [] }));
    const reporters = [{ name: "junit", destination: path.join(root, "report.xml") }, { name: "tap", destination: "stdout" }];
    // Recording broken.test.js's times throws, so its run throws after its test passed.
    const prelude = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const writeFileSync = fs.writeFileSync;
fs.writeFileSync = (file, data, ...rest) => {
  if (/run-\\d+\\.json$/u.test(file) && String(data).includes("broken.test.js")) throw new Error("cannot record the times");
  return writeFileSync(file, data, ...rest);
};
syncBuiltinESMExports();`;
    const { code, stdout, stderr } = await runPool(root, groups, 2, { reporters }, prelude);
    assert.equal(code, 1, `${stdout}\n${stderr}`);
    const xml = await readFile(path.join(root, "report.xml"), "utf8");
    assert.match(xml, /<testcase name="one passes"[^>]*\/>/u);
    assert.match(xml, /<testcase name="b: test\/broken\.test\.js"[^>]*>\s*<failure[^>]*message="cannot record the times"/u);
    assert.match(stdout, /^not ok 1 - b: test\/broken\.test\.js$/mu);
    // The stack goes to stderr, out of the reporter's stream on stdout.
    assert.doesNotMatch(stdout, /^# [ab]: test\//mu);
    assert.match(stderr, /^# b: test\/broken\.test\.js\nError: cannot record the times\n\s+at /mu);
    assert.match(stderr, /^jskit test: 1 of 2 test file\(s\) failed:\n {2}b: test\/broken\.test\.js$/mu);
  });
});

test("runTestPool fails a file that declares no tests, and one still running past its linger bound, each named", async () => {
  await withProject({
    "a/test/real.test.js": "import test from \"node:test\";\ntest(\"real\", () => {});\n",
    "a/test/helper.test.js": "export const helper = 1;\n",
    // Its test leaves an interval running, so its process outlives its last test; b's own bounds make that 0.5 s.
    "b/test/lingers.test.js": "import test from \"node:test\";\ntest(\"leaves an interval\", () => { setInterval(() => {}, 1000); });\n",
    "b/test-time-bounds.json": { lingerMs: 500 }
  }, async (root) => {
    const groups = ["a", "b"].map((name) => ({ name, cwd: path.join(root, name), args: [] }));
    const { code, stdout, stderr } = await runPool(root, groups, 3);
    assert.equal(code, 1, `${stdout}\n${stderr}`);
    assert.match(stderr, /^jskit test: 1 file\(s\) it takes as test files declare no tests: .*\n {2}a: test\/helper\.test\.js$/mu);
    assert.match(stderr, /^ {2}b: test\/lingers\.test\.js outlived its last test and after hooks by [\d.]+ s and was stopped, held open by: .*Timeout/mu);
  });
});

test("runTestPool stops from outside a file whose process never yields past its stop time, named by its group", async () => {
  await withProject({
    "a/test/real.test.js": "import test from \"node:test\";\ntest(\"real\", () => {});\n",
    // Its test keeps its process busy for 30 s without a turn of its event loop, past its stop at 3 times its 1 s bound.
    "b/test/spins.test.js": "import test from \"node:test\";\n" +
      "test(\"spins\", () => {\n  const until = Date.now() + 30_000;\n  while (Date.now() < until);\n});\n",
    "b/test-time-bounds.json": { files: { "test/spins.test.js": 1000 } }
  }, async (root) => {
    const groups = ["a", "b"].map((name) => ({ name, cwd: path.join(root, name), args: [] }));
    const started = performance.now();
    const { code, stdout, stderr } = await runPool(root, groups, 3);
    const said = `after ${Math.round(performance.now() - started)} ms\n${stdout}\n${stderr}`;
    assert.equal(code, 1, said);
    assert.ok(performance.now() - started < 20_000, said);
    const stopped = /^ {2}b: test\/spins\.test\.js was stopped after ([\d.]+) s, past 3 times its 1\.0 s bound, not yielding to its event loop: it did not finish\. Find what keeps its process busy/mu
      .exec(stderr);
    assert.ok(stopped && Number(stopped[1]) >= 3 && Number(stopped[1]) < 7, said);
    // Said as it is stopped, named as the pool names it.
    assert.match(stderr, /^jskit test: stopped b: test\/spins\.test\.js after [\d.]+ s, past 3 times its 1\.0 s bound, not yielding to its event loop\.$/mu, said);
    assert.match(stdout, /^✔ real \(/mu, said);
  });
});

test("runTestPool gives each test 3 times its group's testMs, and warns of one past testMs itself, which passes", async () => {
  await withProject({
    "a/test-time-bounds.json": { testMs: 500 },
    "a/test/slow.test.js": `import test from "node:test";
test("takes 750 ms", async () => {
  // jskit-test: fixed-wait - the run time this stand-in test simulates against its group's 500 ms testMs
  await new Promise((resolve) => setTimeout(resolve, 750));
});
`
  }, async (root) => {
    const { code, stdout, stderr } = await runPool(root, [{ name: "a", cwd: path.join(root, "a") }], 1);
    assert.equal(code, 0, `${stdout}${stderr}`);
    assert.match(stderr, /^jskit test: warning: a: test\/slow\.test\.js: takes 750 ms took 0\.[78] s, past its 0\.5 s limit \(×1\.[5-9]\)$/mu);
  });
});

test("runTestPool refuses a group that holds no test files, as `jskit test` in its directory does, naming it", async () => {
  await withProject({
    "a/test/one.test.js": "import test from \"node:test\";\ntest(\"one\", () => {});\n",
    // A helper outside node's default pattern: b's `jskit test` would run nothing.
    "b/lib/helper.js": "export const helper = 1;\n"
  }, async (root) => {
    const groups = ["a", "b"].map((name) => ({ name, cwd: path.join(root, name), args: [] }));
    await assert.rejects(runTestPool(groups), /^Error: b: .* holds no test files, so this run would test nothing\./u);
    assert.equal(existsSync(path.join(root, "a", FILE_TIMES)), false);
  });
});
