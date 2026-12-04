// Preloaded (`--import`) by `jskit test --databases` into every test file's process. When the run has disposable
// databases (JSKIT_TEST_DATABASES names the run's directory, from testDatabaseRun() in testDatabases.js), the file takes
// one no other file is using, for as long as it runs, as both DB_NAME and TEST_DB_NAME, with the connection it was
// restored on (DB_HOST, DB_PORT, DB_USER, DB_PASSWORD) and the client the app's knexfile.js names (DB_CLIENT, so a
// package data test in the file, createPackageTestKnex(), claims its scratch database on the same server): it never
// reaches the developer's database, and the app's knexfile settings and runtime refuse any database but these
// (JSKIT_TEST_DATABASE_GUARD, testDatabaseGuard.js). The run's designated
// database, whose numbered copies the others are, stays named in JSKIT_DESIGNATED_TEST_DB_NAME: a package data test on
// MySQL or MariaDB claims its lettered copies (mysqlPackageTestDatabase.js), not a copy's own. Every file starts
// from the snapshot, rows included: a database an earlier file of the run used is restored before the next file takes
// it, since that file may have written rows, or changed tables or the migration ledger (a migration test); on MySQL and
// MariaDB only the tables it changed are replaced. The run restores it in the background as soon as its file ends, and
// a file takes a database that is ready, the run's spares among them, first; only when none is free does it take one
// that still needs its restore, and restore it itself, as every file did before.
//
// A file named as a test that is not a database test, `<name>.test.js` and not `<name>.integration.test.js` (as `jskit
// test` names them), takes no database: it would otherwise hold one for as long as it ran and leave it to be restored
// after, though it never opened it. Its process may open none (JSKIT_TEST_DATABASE_GUARD names none), so one that does
// fails, naming the file and the name it should have, instead of writing to a database another file may be using.
//
// The directory holds the run's settings (only this user may read them: they include the connection password, which
// reaches only the test files' own processes) and the databases' claims (testDatabaseClaims.js). The runner's own
// `node --test` process and every worker thread a test starts load this module too, since they inherit --import: there
// it does nothing (and loads nothing more), and nothing a file starts takes a database of its own.
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { isMainThread } from "node:worker_threads";

const CLAIM_TIMEOUT_MS = 60_000;

/**
 * Takes a free database, one that is ready first, and answers it and whether it still needs its restore.
 */
async function claimDatabase(directory, databases, { markUsed, needsRestore, releaseDatabase, takeDatabase }) {
  const deadline = Date.now() + CLAIM_TIMEOUT_MS;
  while (Date.now() < deadline) {
    for (const readyOnly of [true, false]) {
      for (const [index, database] of databases.entries()) {
        if (readyOnly && needsRestore(directory, index)) continue;
        if (!takeDatabase(directory, index)) continue;
        process.once("exit", () => releaseDatabase(directory, index));
        const used = needsRestore(directory, index);
        if (!used) markUsed(directory, index);
        return { database, used };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`No test database came free within ${CLAIM_TIMEOUT_MS / 1000}s.`);
}

// A test file's name that says it opens no database: a `.test` file that is not an `.integration.test` one.
const UNIT_TEST_FILE = /\.test\.[cm]?[jt]s$/u;
const DATABASE_TEST_FILE = /\.integration\.test\.[cm]?[jt]s$/u;

const directory = process.env.JSKIT_TEST_DATABASES;
const file = path.basename(String(process.argv[1] || ""));
const unitFile = UNIT_TEST_FILE.test(file) && !DATABASE_TEST_FILE.test(file);
if (isMainThread && process.env.NODE_TEST_CONTEXT && directory && unitFile) {
  delete process.env.JSKIT_TEST_DATABASES;
  const { TEST_DATABASE_GUARD } = await import("./testDatabaseGuard.js");
  process.env[TEST_DATABASE_GUARD] = JSON.stringify({
    databases: [],
    given: `this test file, ${file}, was given by \`jskit test --databases\`, which gives a database only to a database test`,
    fix: "A test that opens a database is a database test: name its file <name>.integration.test.js."
  });
} else if (isMainThread && process.env.NODE_TEST_CONTEXT && directory) {
  delete process.env.JSKIT_TEST_DATABASES;
  const { RUN_SETTINGS_FILE, RUN_SETTINGS_VARIABLE, restoreTestDatabase } = await import("./testDatabases.js");
  const claims = await import("./testDatabaseClaims.js");
  const { DESIGNATED_TEST_DATABASE, letteredCopies } = await import("./mysqlPackageTestDatabase.js");
  const { TEST_DATABASE_GUARD } = await import("./testDatabaseGuard.js");
  const { databases, snapshot, knexConfig } = JSON.parse(readFileSync(path.join(directory, RUN_SETTINGS_FILE), "utf8"));
  const { database, used } = await claimDatabase(directory, databases, claims);
  if (used) {
    // Its share of the fill's connections: the run's other files, and the run itself, may be restoring at the same time.
    const started = performance.now();
    await restoreTestDatabase(knexConfig, database, snapshot, databases.length);
    claims.recordClaim(directory, `restored ${Math.round(performance.now() - started)}`);
  } else {
    claims.recordClaim(directory, "ready");
  }
  const { host, port, user, password } = knexConfig.connection;
  Object.assign(process.env, {
    DB_CLIENT: knexConfig.client,
    DB_HOST: String(host),
    DB_PORT: String(port),
    DB_USER: String(user),
    DB_PASSWORD: String(password ?? ""),
    DB_NAME: database,
    TEST_DB_NAME: database,
    [DESIGNATED_TEST_DATABASE]: databases[0],
    // For claimTestDatabaseCopy(): the run's settings, which only this user may read.
    [RUN_SETTINGS_VARIABLE]: path.join(directory, RUN_SETTINGS_FILE),
    // The file, and what it starts, opens only its copy and the copies its package data tests claim.
    [TEST_DATABASE_GUARD]: JSON.stringify({
      databases: [database, ...letteredCopies(databases[0])],
      given: "this test file was given by `jskit test --databases`",
      fix: "Open the database through the file's environment (process.env), whose DB_NAME and TEST_DB_NAME are its " +
        "own copy, and claim an empty one with createPackageTestKnex()."
    })
  });
}
