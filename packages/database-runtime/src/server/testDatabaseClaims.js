// The claims of a `jskit test --databases` run's databases, in the run's directory (testDatabaseRun() in
// testDatabases.js): `<index>.lock` holds the process id of the test file (testDatabaseFile.js) or of the run's restorer
// using database `index`, and `<index>.used` marks a database that needs a restore before a file starts on it, because
// an earlier file used it or, for a spare, because the run has not made it yet. `files` gets a line for each file's
// claim: `ready`, or `restored <ms>` when the file had to restore its database itself. The run's restorer,
// backgroundRestores(), clears the markers as it restores.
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

/**
 * The run's restorer: restores each of `databases` that needs it while no file holds it, at once and then as soon as
 * the file that held it ends, with `restore(database)`. A restore that fails leaves its database as it was, for a file
 * to restore itself, which fails as it would have, naming the cause. Answers how to stop: that restores the designated
 * database if the last files left it used, waits for the restores going on, and answers the run's `summary` (how many files started on a ready
 * database, and how many restored theirs first) and its `failure`, when one of its own restores failed.
 * @param {string} directory The run's directory.
 * @param {string[]} databases
 * @param {(database: string) => Promise<unknown>} restore
 * @returns {() => Promise<{ summary: string, failure: string }>}
 */
function backgroundRestores(directory, databases, restore) {
  const going = new Set();
  const failed = new Map();
  let restored = 0;
  let restoreMs = 0;
  const restoreOne = async (index) => {
    const started = performance.now();
    try {
      await restore(databases[index]);
      markRestored(directory, index);
      restored += 1;
      restoreMs += performance.now() - started;
    } catch (error) {
      failed.set(databases[index], error.sqlMessage ?? error.message);
    } finally {
      releaseDatabase(directory, index);
    }
  };
  const restoreFreed = (wanted = () => true) => {
    for (const index of databases.keys()) {
      if (!wanted(index) || failed.has(databases[index]) || !needsRestore(directory, index) || !takeDatabase(directory, index)) continue;
      const restoring = restoreOne(index).finally(() => going.delete(restoring));
      going.add(restoring);
    }
  };
  restoreFreed();
  const timer = setInterval(restoreFreed, 25);
  // The run's own processes keep it going; a run nobody ends must not be kept alive by it.
  timer.unref();
  return async () => {
    clearInterval(timer);
    // The designated database the last files used too, the one database the run keeps (its copies are dropped): the
    // next run finds it ready, and a state no restore takes (a view, say) fails this run, not the next.
    restoreFreed((index) => index === 0);
    await Promise.all(going);
    const claims = readClaims(directory);
    return {
      summary: `${claims.ready} of ${claims.files} test file(s) started on a ready test database` +
        (claims.restored ? `, ${claims.restored} restored theirs first (${claims.restoreMs}ms)` : "") +
        `; ${restored} restore(s) in the background (${Math.round(restoreMs)}ms)`,
      failure: [...failed].map(([database, reason]) => `the run could not restore ${database}: ${reason}`).join("; ")
    };
  };
}

export { backgroundRestores, markUsed, needsRestore, recordClaim, releaseDatabase, takeDatabase };
