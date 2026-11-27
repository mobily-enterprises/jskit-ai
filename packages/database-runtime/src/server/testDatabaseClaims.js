// The claims of a `jskit test --databases` run's databases, in the run's directory (testDatabaseRun() in
// testDatabases.js): `<index>.lock` holds the process id of the test file (testDatabaseFile.js) or of the run's restorer
// using database `index`, and `<index>.used` marks a database that needs a restore before a file starts on it, because
// an earlier file used it or, for a spare, because the run has not made it yet. `files` gets a line for each file's
// claim: `ready`, or `restored <ms>` when the file had to restore its database itself.
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const CLAIMS_FILE = "files";

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

const lockOf = (directory, index) => path.join(directory, `${index}.lock`);
const markerOf = (directory, index) => path.join(directory, `${index}.used`);

/**
 * Takes database `index` for this process, unless a running process holds it; a lock left by a process that died
 * without releasing it is removed, to be taken next time.
 */
function takeDatabase(directory, index) {
  const lock = lockOf(directory, index);
  try {
    const descriptor = openSync(lock, "wx");
    writeSync(descriptor, String(process.pid));
    closeSync(descriptor);
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  let owner = 0;
  try {
    owner = Number.parseInt(readFileSync(lock, "utf8"), 10);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (owner && !isRunning(owner)) rmSync(lock, { force: true });
  return false;
}

const releaseDatabase = (directory, index) => rmSync(lockOf(directory, index), { force: true });
const needsRestore = (directory, index) => existsSync(markerOf(directory, index));
const markUsed = (directory, index) => writeFileSync(markerOf(directory, index), "");
const markRestored = (directory, index) => rmSync(markerOf(directory, index), { force: true });
const recordClaim = (directory, line) => appendFileSync(path.join(directory, CLAIMS_FILE), `${line}\n`);

/** The files' claims so far: how many started on a ready database, and how many restored theirs, in how long. */
function readClaims(directory) {
  let lines = [];
  try {
    lines = readFileSync(path.join(directory, CLAIMS_FILE), "utf8").split("\n").filter(Boolean);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const restores = lines.filter((line) => line.startsWith("restored ")).map((line) => Number(line.slice(9)));
  return {
    files: lines.length,
    ready: lines.length - restores.length,
    restored: restores.length,
    restoreMs: restores.reduce((sum, ms) => sum + ms, 0)
  };
}

export { markRestored, markUsed, needsRestore, readClaims, recordClaim, releaseDatabase, takeDatabase };
