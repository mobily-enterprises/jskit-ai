import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
// As a namespace, so a name a version does not export fails its own test, not the file.
import * as fileStop from "../scripts/testing/file-stop.mjs";

const PROC = existsSync("/proc/self/stat");
// The outside stop's clock: the machine's monotonic one, in milliseconds.
const clock = () => Number(process.hrtime.bigint()) / 1e6;
// Several turns of the watch, which looks every 250 ms.
const WATCHED_MS = 1500;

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

/** Writes the record a test file's process writes for its stop from outside, already past that stop. */
function writeRunning(directory, fields) {
  const running = {
    file: "test/x.test.js", ms: 1, reason: "past twice its 0.0 s bound", lingerMs: 1, graceMs: 1, ppid: process.pid,
    startedMs: clock() - 60_000, endedMs: null, hooksEnded: false, ...fields
  };
  running.key ??= `${running.pid}-${running.start}`;
  writeFileSync(path.join(directory, `running-${running.pid}.json`), JSON.stringify(running));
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

test("the outside stop leaves alone a process that is no longer the file's, ended, started later, under another parent or a thread, and says why", { skip: !PROC && "reads processes from /proc" }, async () => {
  await withDirectory(async (directory) => {
    const dead = await startProcess("test/dead.test.js");
    const deadStart = startOf(dead.child.pid);
    dead.child.kill("SIGKILL");
    await dead.ended;
    const later = await startProcess("test/later.test.js");
    const parent = await startProcess("test/parent.test.js");
    const threaded = await startProcess("test/thread.test.js");
    const own = await startProcess("test/own.test.js");
    const others = [later, parent, threaded];
    try {
      // A thread of a running process, once node has started its threads: /proc answers its id as it answers a process's.
      let thread;
      for (const until = Date.now() + 5000; !thread && Date.now() < until; await wait(50)) {
        thread = Number(readdirSync(`/proc/${threaded.child.pid}/task`).find((id) => Number(id) !== threaded.child.pid)) || undefined;
      }
      assert.ok(thread, "the process has a thread besides its own");
      writeRunning(directory, { file: "test/dead.test.js", pid: dead.child.pid, start: deadStart });
      writeRunning(directory, { file: "test/later.test.js", pid: later.child.pid, start: startOf(later.child.pid) - 1 });
      writeRunning(directory, { file: "test/parent.test.js", pid: parent.child.pid, start: startOf(parent.child.pid), ppid: 1 });
      writeRunning(directory, { file: "test/thread.test.js", pid: thread, start: startOf(thread) });
      const ownRecord = writeRunning(directory, { file: "test/own.test.js", pid: own.child.pid, start: startOf(own.child.pid) });
      const said = await watchFor(directory);
      assert.equal(await own.ended, "SIGKILL", said);
      for (const other of others) assert.ok(other.running(), said);
      assert.match(said, new RegExp(`^jskit test: did not stop test/dead\\.test\\.js: its process ${dead.child.pid} has already ended, without the ` +
        "record its exit writes \\(a signal or a crash ended it\\)\\.$", "mu"), said);
      for (const [file, pid] of [["later", later.child.pid], ["parent", parent.child.pid]]) {
        assert.match(said, new RegExp(`^jskit test: did not stop test/${file}\\.test\\.js: process id ${pid} now belongs to another process, so ` +
          "its own process has ended\\.$", "mu"), said);
      }
      assert.match(said, new RegExp(`^jskit test: did not stop test/thread\\.test\\.js: process id ${thread} is now a thread of another process`, "mu"), said);
      assert.match(said, /^jskit test: stopped test\/own\.test\.js after [\d.]+ s, past twice its 0\.0 s bound, not yielding to its event loop\.$/mu, said);
      assert.ok(existsSync(path.join(directory, `stopped-${ownRecord.key}.json`)), said);
    } finally {
      for (const { child } of [...others, own]) child.kill("SIGKILL");
    }
  });
});

test("the file's own stop, its exit and the stop from outside claim one stop: whichever claims first makes it, and the others record nothing", { skip: !PROC && "reads processes from /proc" }, async () => {
  await withDirectory(async (directory) => {
    const claimedInside = await startProcess("test/inside.test.js");
    const stoppedOutside = await startProcess("test/outside.test.js");
    try {
      // The file's own stop, or its exit, claimed it first: the watch leaves it to them.
      const inside = writeRunning(directory, { file: "test/inside.test.js", pid: claimedInside.child.pid, start: startOf(claimedInside.child.pid) });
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

test("a stop is made even when its claim cannot be written, and the watch says what failed instead of failing", { skip: !PROC && "reads processes from /proc" }, async () => {
  await withDirectory(async (directory) => {
    // Only a claim another made holds a stop back.
    let warned = "";
    chmodSync(directory, 0o555);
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

test("ps's process lines are read as the outside stop reads processes on macOS: id, parent, state and start time", async () => {
  // Captured from `LC_ALL=C TZ=UTC ps -ww -o pid= -o ppid= -o stat= -o lstart=` (procps-ng 4.0.4, the desktop test host,
  // 9 Dec 2026): the columns and the C locale's start time macOS's ps prints, less a line it cannot read.
  const captured = "2259215 2259212 S    Wed Dec  9 15:14:01 2026\n      1       0 Ss   Fri Nov 20 08:38:14 2026\n" +
    "      4       2 I<   Fri Nov 20 08:38:14 2026\n  77   1 Z+   not a time\n";
  assert.deepEqual(fileStop.parsePs(captured), [
    { pid: 2259215, ppid: 2259212, state: "S", start: Date.UTC(2026, 11, 9, 15, 14, 1) / 1000 },
    { pid: 1, ppid: 0, state: "Ss", start: Date.UTC(2026, 10, 20, 8, 38, 14) / 1000 },
    { pid: 4, ppid: 2, state: "I<", start: Date.UTC(2026, 10, 20, 8, 38, 14) / 1000 }
  ]);
  // The same reading of a running process and of an ended one, from this system's ps.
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
