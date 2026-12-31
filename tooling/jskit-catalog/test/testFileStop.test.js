import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
// As a namespace, so a name a version does not export fails its own test, not the file.
import * as fileStop from "../scripts/testing/file-stop.mjs";
import { testEnvironment } from "./support/environment.js";

const PROC = existsSync("/proc/self/stat");
// This system's ps, which the outside stop reads processes with where there is no /proc.
const PS = process.platform !== "win32" && spawnSync("ps", ["-p", String(process.pid)]).status === 0;
// The outside stop's clock: the machine's monotonic one, in milliseconds.
const clock = () => Number(process.hrtime.bigint()) / 1e6;
// Several turns of the watch, which looks every 250 ms.
const WATCHED_MS = 1500;
const CLI_PATH = fileURLToPath(new URL("../scripts/jskit.mjs", import.meta.url));
// This system's mkfifo, which makes the FIFO a test file opens and no process writes to.
const MKFIFO = process.platform !== "win32" && spawnSync("mkfifo", ["--version"]).status === 0;

/** A process's start time in clock ticks after boot, from its /proc/<pid>/stat (Linux). */
function startOf(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
}

/** A process of this test's own, until stopped, whose command line names `file`, and how it ended once it does. */
async function startProcess(file) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);", file], { stdio: "ignore" });
  const ended = new Promise((resolve) => child.once("exit", (code, signal) => resolve(signal ?? code)));
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  return { child, ended, running: () => child.exitCode === null && child.signalCode === null };
}

/** Writes the record a test file's process writes for its stop from outside, already past that stop, as `name`. */
function writeRunning(directory, fields, name = `running-${fields.pid}.json`) {
  const running = {
    file: "test/x.test.js", ms: 1, reason: "past twice its 0.0 s bound", lingerMs: 1, graceMs: 1, ppid: process.pid,
    startedMs: clock() - 60_000, endedMs: null, hooksEnded: false, ...fields
  };
  running.key ??= `${running.pid}-${running.start}`;
  writeFileSync(path.join(directory, name), JSON.stringify(running));
  return running;
}

/** Watches `directory` for WATCHED_MS, and resolves to what the watch said. */
async function watchFor(directory) {
  let said = "";
  const stopWatching = fileStop.watchFileStops([directory], { write: (text) => { said += text; } });
  // jskit-test: fixed-wait - several turns of the watch, in which it must leave the processes that are not the file's running
  await wait(WATCHED_MS);
  stopWatching();
  return said;
}

async function withDirectory(run) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "jskit-file-stop-"));
  try {
    await run(directory);
  } finally {
    chmodSync(directory, 0o755);
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the outside stop leaves alone a process that is no longer the file's, ended, started later or a thread, says why, and stops one only re-parented", { skip: !PROC && "reads processes from /proc" }, async () => {
  await withDirectory(async (directory) => {
    const dead = await startProcess("test/dead.test.js");
    const deadStart = startOf(dead.child.pid);
    dead.child.kill("SIGKILL");
    await dead.ended;
    const later = await startProcess("test/later.test.js");
    const parent = await startProcess("test/parent.test.js");
    const threaded = await startProcess("test/thread.test.js");
    const own = await startProcess("test/own.test.js");
    const others = [later, threaded];
    try {
      // A thread of a running process, once node has started its threads: /proc answers its id as it answers a process's.
      let thread;
      for (const until = Date.now() + 5000; !thread && Date.now() < until;) {
        thread = Number(readdirSync(`/proc/${threaded.child.pid}/task`).find((id) => Number(id) !== threaded.child.pid)) || undefined;
        if (!thread) await wait(50);
      }
      assert.ok(thread, "the process has a thread besides its own");
      writeRunning(directory, { file: "test/dead.test.js", pid: dead.child.pid, start: deadStart });
      writeRunning(directory, { file: "test/later.test.js", pid: later.child.pid, start: startOf(later.child.pid) - 1 });
      // Its id and start time, under another parent: on Linux, where a start time is read to the tick, the file's own
      // process, orphaned when the runner that started it ended.
      writeRunning(directory, { file: "test/parent.test.js", pid: parent.child.pid, start: startOf(parent.child.pid), ppid: 1 });
      writeRunning(directory, { file: "test/thread.test.js", pid: thread, start: startOf(thread) });
      const ownRecord = writeRunning(directory, { file: "test/own.test.js", pid: own.child.pid, start: startOf(own.child.pid) });
      const said = await watchFor(directory);
      assert.equal(await own.ended, "SIGKILL", said);
      assert.equal(await parent.ended, "SIGKILL", said);
      for (const other of others) assert.ok(other.running(), said);
      assert.match(said, new RegExp(`^jskit test: did not stop test/dead\\.test\\.js: its process ${dead.child.pid} has already ended, without the ` +
        "record its exit writes \\(a signal or a crash ended it\\)\\.$", "mu"), said);
      assert.match(said, new RegExp(`^jskit test: did not stop test/later\\.test\\.js: process id ${later.child.pid} now belongs to another process, so ` +
        "its own process has ended\\.$", "mu"), said);
      assert.match(said, new RegExp(`^jskit test: did not stop test/thread\\.test\\.js: process id ${thread} is now a thread of another process`, "mu"), said);
      assert.match(said, /^jskit test: stopped test\/own\.test\.js after [\d.]+ s, past twice its 0\.0 s bound, not yielding to its event loop\.$/mu, said);
      assert.ok(existsSync(path.join(directory, `stopped-${ownRecord.key}.json`)), said);
    } finally {
      for (const { child } of [...others, parent, own]) child.kill("SIGKILL");
    }
  });
});

test("the file's own stop, its exit and the stop from outside claim one stop: whichever claims first makes it, and the others record nothing", { skip: !PROC && "reads processes from /proc" }, async () => {
  await withDirectory(async (directory) => {
    const claimedInside = await startProcess("test/inside.test.js");
    const stoppedOutside = await startProcess("test/outside.test.js");
    try {
      // The file's own stop, or its exit, claimed it first: the watch leaves it to them, and stops it only if it is still
      // exiting its linger bound later, which this one is not yet.
      const inside = writeRunning(directory, {
        file: "test/inside.test.js", pid: claimedInside.child.pid, start: startOf(claimedInside.child.pid), lingerMs: 60_000
      });
      assert.equal(fileStop.claimStop(directory, inside.key), true);
      const outside = writeRunning(directory, { file: "test/outside.test.js", pid: stoppedOutside.child.pid, start: startOf(stoppedOutside.child.pid) });
      const said = await watchFor(directory);
      assert.ok(claimedInside.running(), said);
      assert.doesNotMatch(said, /inside\.test\.js/u, said);
      assert.equal(await stoppedOutside.ended, "SIGKILL", said);
      // The stop from outside claimed it first: its own stop, or its exit, then records nothing.
      assert.equal(fileStop.claimStop(directory, outside.key), false);
      assert.deepEqual(readdirSync(directory).filter((name) => /^(?:stopped|lingered|exited)-/u.test(name)), [`stopped-${outside.key}.json`]);
    } finally {
      claimedInside.child.kill("SIGKILL");
      stoppedOutside.child.kill("SIGKILL");
    }
  });
});

test("an exiting file whose process has ended, or whose id another process now has, goes without a word, its exit timed", { skip: !PROC && "reads processes from /proc" }, async () => {
  await withDirectory(async (directory) => {
    const dead = await startProcess("test/ended.test.js");
    const deadStart = startOf(dead.child.pid);
    dead.child.kill("SIGKILL");
    await dead.ended;
    const reused = await startProcess("test/reused.test.js");
    try {
      // Its exit began moments ago and its bound is far off; or its bound passed long ago.
      const recent = writeRunning(directory, { file: "test/ended.test.js", pid: dead.child.pid, start: deadStart, lingerMs: 60_000,
        exitingMs: clock() - 300 }, `running-${dead.child.pid}-1.json`);
      const past = writeRunning(directory, { file: "test/past.test.js", pid: dead.child.pid, start: deadStart, key: `${dead.child.pid}-2`,
        exitingMs: clock() - 120_000 }, `running-${dead.child.pid}-2.json`);
      // Past its bound, under an id a later process now has.
      writeRunning(directory, { file: "test/reused.test.js", pid: reused.child.pid, start: startOf(reused.child.pid) - 1, exitingMs: clock() - 120_000 });
      const said = await watchFor(directory);
      assert.equal(said, "");
      assert.ok(reused.running());
      assert.deepEqual(readdirSync(directory).filter((name) => name.startsWith("running-")), []);
      const took = (key) => JSON.parse(readFileSync(path.join(directory, `exit-took-${key}.json`), "utf8"));
      assert.equal(took(recent.key).file, "test/ended.test.js");
      assert.ok(took(recent.key).ms >= 300, JSON.stringify(took(recent.key)));
      assert.ok(took(past.key).ms >= 120_000, JSON.stringify(took(past.key)));
    } finally {
      reused.child.kill("SIGKILL");
    }
  });
});

test("an exiting file whose process has ended but waits for its parent to collect it has its exit timed, even writing coverage", { skip: !PROC && "reads processes from /proc" }, async () => {
  await withDirectory(async (directory) => {
    // A parent that never collects its child: the child, ended at once, stays a zombie while the parent runs.
    const parent = spawn("sh", ["-c", "sh -c 'exit 0' & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const pid = Number(await new Promise((resolve) => parent.stdout.once("data", resolve)));
      const state = () => readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[0];
      for (const until = Date.now() + 5000; state() !== "Z" && Date.now() < until;) await wait(20);
      assert.equal(state(), "Z", "the child has ended, uncollected");
      // Past its bound long ago, Node writing its coverage as it exits.
      const record = writeRunning(directory, { file: "test/zombie.test.js", pid, start: startOf(pid), ppid: parent.pid,
        exitingMs: clock() - 120_000, exitWork: "NODE_V8_COVERAGE" });
      const said = await watchFor(directory);
      assert.equal(said, "");
      assert.deepEqual(readdirSync(directory).filter((name) => name.startsWith("running-")), []);
      const took = JSON.parse(readFileSync(path.join(directory, `exit-took-${record.key}.json`), "utf8"));
      assert.equal(took.file, "test/zombie.test.js");
      assert.ok(took.ms >= 120_000, JSON.stringify(took));
    } finally {
      parent.kill("SIGKILL");
    }
  });
});

test("a stop is made even when its claim cannot be written, and the watch says what failed instead of failing", { skip: !PROC && "reads processes from /proc" }, async (t) => {
  await withDirectory(async (directory) => {
    // Only a claim another made holds a stop back.
    let warned = "";
    chmodSync(directory, 0o555);
    try {
      writeFileSync(path.join(directory, "probe"), "");
      // Root, or any user with that power, writes into a read-only directory, so no claim fails for it.
      t.skip("this user writes into a read-only directory");
      return;
    } catch {
      // A claim here cannot be written, as the test needs.
    }
    assert.equal(fileStop.claimStop(directory, "1-1", (text) => { warned += text; }), true);
    assert.match(warned, /^jskit test: could not claim a test file's stop in .+ \(EACCES\); stopping it anyway\.$/mu);
    chmodSync(directory, 0o755);
    // A record that is not one: the watch says so, and still stops the file beside it.
    writeFileSync(path.join(directory, "running-1.json"), "null");
    const own = await startProcess("test/own.test.js");
    try {
      writeRunning(directory, { file: "test/own.test.js", pid: own.child.pid, start: startOf(own.child.pid) });
      const said = await watchFor(directory);
      assert.equal(await own.ended, "SIGKILL", said);
      assert.match(said, /^jskit test: could not read a test file's stop record running-1\.json \(.+\)\.$/mu, said);
    } finally {
      own.child.kill("SIGKILL");
    }
  });
});

test("the key of a file process's records and claims is its id and start time, or with no start time its id and a part no other has", () => {
  assert.equal(fileStop.stopKey(123, 456), "123-456");
  const first = fileStop.stopKey(123, null);
  const second = fileStop.stopKey(123, null);
  // A later process given the same id, its start time unread too (Windows, or a ps that failed), never finds its claims.
  assert.match(first, /^123-\S+$/u);
  assert.notEqual(first, second);
  assert.notEqual(first, "123");
});

test("ps's process lines are read as the outside stop reads processes where there is no /proc: id, parent, state and start time", () => {
  // Captured from `LC_ALL=C TZ=UTC ps -ww -o pid= -o ppid= -o stat= -o lstart=` on Linux (procps-ng 4.0.4, the desktop
  // test host, 9 Dec 2026), plus a line it cannot read: the columns macOS's ps is asked for, not yet checked on a Mac.
  const captured = "2259215 2259212 S    Wed Dec  9 15:14:01 2026\n      1       0 Ss   Fri Nov 20 08:38:14 2026\n" +
    "      4       2 I<   Fri Nov 20 08:38:14 2026\n  77   1 Z+   not a time\n";
  assert.deepEqual(fileStop.parsePs(captured), [
    { pid: 2259215, ppid: 2259212, state: "S", start: Date.UTC(2026, 11, 9, 15, 14, 1) / 1000 },
    { pid: 1, ppid: 0, state: "Ss", start: Date.UTC(2026, 10, 20, 8, 38, 14) / 1000 },
    { pid: 4, ppid: 2, state: "I<", start: Date.UTC(2026, 10, 20, 8, 38, 14) / 1000 }
  ]);
});

test("the outside stop reads a running process and an ended one from this system's ps", { skip: !PS && "this system has no ps" }, async () => {
  const own = await startProcess("test/own.test.js");
  try {
    const found = fileStop.processOf(own.child.pid, { procfs: false });
    assert.equal(found.state, "found", JSON.stringify(found));
    assert.equal(found.ppid, process.pid);
    assert.equal(found.tgid, own.child.pid);
    assert.ok(Math.abs(found.start - Date.now() / 1000) < 10, JSON.stringify(found));
  } finally {
    own.child.kill("SIGKILL");
    await own.ended;
  }
  assert.deepEqual(fileStop.processOf(own.child.pid, { procfs: false }), { state: "gone" });
});

test("jskit test ends the run within its bound when a stopped file's exit waits on a FIFO open in Node's thread pool, even writing coverage", { skip: !(PROC && MKFIFO) && "reads processes from /proc and makes a FIFO with mkfifo" }, async () => {
  await withDirectory(async (root) => {
    const fifo = path.join(root, "nobody-writes");
    spawnSync("mkfifo", [fifo]);
    mkdirSync(path.join(root, "test"));
    // Its test waits on an open() of a FIFO no process opens to write, which blocks a thread of Node's thread pool; Node
    // waits for that thread as the process exits, so its exit never ends.
    writeFileSync(path.join(root, "test/fifo.test.js"), "import { open } from \"node:fs/promises\";\nimport test from \"node:test\";\n" +
      `test("opens a FIFO nobody writes to", () => open(${JSON.stringify(fifo)}, "r"));\n`);
    writeFileSync(path.join(root, "test-time-bounds.json"), JSON.stringify({ lingerMs: 1000, files: { "test/fifo.test.js": 500 } }));
    // Coverage, which the stop from outside otherwise leaves a file's exit to finish however long it takes.
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "1", NODE_V8_COVERAGE: path.join(root, "coverage") });
    const started = performance.now();
    try {
      const outcome = await promisify(execFile)(process.execPath, [CLI_PATH, "test"], { cwd: root, env, timeout: 20_000 })
        .then((result) => ({ ...result, code: 0 }), (error) => error);
      const elapsed = performance.now() - started;
      const said = `after ${Math.round(elapsed)} ms\nstdout:\n${outcome.stdout}\nstderr:\n${outcome.stderr}`;
      // Its stop at 2 s, then its exit's linger bound and grace: about 4 s.
      assert.equal(outcome.signal, null, said);
      assert.equal(outcome.code, 1, said);
      assert.ok(elapsed < 12_000, said);
      assert.match(outcome.stderr, /^ {2}test\/fifo\.test\.js was stopped after 2\.\d s, past 3 times its 0\.5 s bound: it did not finish\.$/mu, said);
      assert.match(outcome.stderr, new RegExp("^ {2}test/fifo\\.test\\.js was still exiting [\\d.]+ s after its process began to exit, and it was " +
        "stopped, busy, not yielding to its event loop\\. It had been stopped, and its exit then waited on work still running in Node's thread " +
        "pool, which Node waits for as a process exits \\(a file system call that never returns, such as opening a FIFO no process opens to " +
        "write\\), or on its process\\.on\\(\"exit\"\\) listeners: end that work in the test, and make those listeners end\\.$", "mu"), said);
    } finally {
      // A reader and writer at once, which never blocks on Linux: the file's open() returns, so a process left behind ends.
      closeSync(openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK));
    }
  });
});
