import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { removeStaleLock, takeDatabase } from "../src/server/testDatabaseClaims.js";

// A database's claim is `<index>.lock` holding its holder's process id. Files and the run's restorer remove a lock
// whose holder died without releasing it; two of them can read the same dead holder, and by the time the slower one
// removes it, the faster one has removed it and another file has taken the database with a lock of its own.

/** The id of a process that has ended. */
function deadPid() {
  return spawnSync(process.execPath, ["-e", ""]).pid;
}

async function runDirectory(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "jskit-test-database-claims-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("a lock its holder left when it died is removed, and the database is taken at the next try", async (t) => {
  const directory = await runDirectory(t);
  await writeFile(path.join(directory, "0.lock"), String(deadPid()));
  assert.equal(takeDatabase(directory, 0), false);
  assert.equal(takeDatabase(directory, 0), true);
  assert.equal(await readFile(path.join(directory, "0.lock"), "utf8"), String(process.pid));
});

test("a running holder's lock is never removed", async (t) => {
  const directory = await runDirectory(t);
  await writeFile(path.join(directory, "0.lock"), String(process.pid));
  assert.equal(takeDatabase(directory, 0), false);
  assert.equal(await readFile(path.join(directory, "0.lock"), "utf8"), String(process.pid));
});

test("removing a dead holder's lock that another file has since replaced with its own leaves the live lock", async (t) => {
  const directory = await runDirectory(t);
  const lock = path.join(directory, "0.lock");
  const dead = deadPid();
  // Read as the dead holder's; meanwhile another claimant removed it and a running file took the database.
  await writeFile(lock, String(process.pid));
  removeStaleLock(lock, dead);
  assert.equal(await readFile(lock, "utf8"), String(process.pid), "the live file's lock survives");
  assert.equal(takeDatabase(directory, 0), false, "so no second file takes its database");
});
