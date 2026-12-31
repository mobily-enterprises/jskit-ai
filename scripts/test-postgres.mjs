// The package data tests on PostgreSQL: every package's *.postgres.test.js files, and the package test files whose
// data tests take the run's Knex (test:sqlite's selection), on a DB_CLIENT=pg run, where createPackageTestKnex() gives
// each a schema of its own. `npm run verify` runs the packages' tests on MariaDB, where the PostgreSQL ones skip, so
// this is a whole run's PostgreSQL half, and CI's PostgreSQL job. It picks the files itself, so a new one is never
// left out of a list kept by hand. `npm run test:postgres -- <file>...` runs only those of its files, named as paths from
// the repository, and refuses a named file it does not take.
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { packageTestFiles, runKnexTestFiles, testRunEnvironment } from "./test-sqlite.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const JSKIT_CLI = path.join(ROOT_DIR, "tooling", "jskit-catalog", "scripts", "jskit.mjs");
const POSTGRES_RUN = /\.postgres\.test\.js$/u;

/** The package test files a PostgreSQL run runs, relative to the repository, sorted. */
function postgresTestFiles(rootDir = ROOT_DIR) {
  return [...packageTestFiles((entry) => POSTGRES_RUN.test(entry), rootDir), ...runKnexTestFiles(rootDir)].sort();
}

/**
 * The PostgreSQL run's files the named ones narrow it to, as paths from the repository, and the named files it does not
 * take; with no names, every file.
 * @param {string[]} names files, from the repository
 */
function namedPostgresTestFiles(names, rootDir = ROOT_DIR) {
  const files = postgresTestFiles(rootDir);
  if (names.length === 0) return { files, untaken: [] };
  // The run's files are exact paths, so a name is matched against them as one, never planned as a test:packages run is.
  const named = new Set(names.map((name) => path.relative(rootDir, path.resolve(rootDir, name))));
  return { files: files.filter((file) => named.has(file)), untaken: [...named].filter((name) => !files.includes(name)) };
}

/**
 * The environment a PostgreSQL run gives its files: the test-only part of the caller's (testRunEnvironment), with
 * TEST_DB_NAME as DB_NAME too. The database-runtime
 * PostgreSQL files run only where DB_NAME is the test database, and every file reaches TEST_DB_NAME and the databases
 * named after it, never the database the caller's DB_NAME names. A run that is not on a PostgreSQL test database is
 * refused, since data tests never skip.
 * @param {Record<string, string | undefined>} environment
 */
function postgresRunEnvironment(environment) {
  const { DB_CLIENT, TEST_DB_NAME } = environment;
  if (DB_CLIENT !== "pg" || !TEST_DB_NAME) {
    throw new Error(
      "test:postgres runs on a PostgreSQL test database: set DB_CLIENT=pg and TEST_DB_NAME, and DB_HOST, DB_PORT, " +
      `DB_USER and DB_PASSWORD (DB_CLIENT=${DB_CLIENT || "unset"}, TEST_DB_NAME=${TEST_DB_NAME || "unset"}).`
    );
  }
  return testRunEnvironment(environment, { DB_NAME: TEST_DB_NAME });
}

function main() {
  const env = postgresRunEnvironment(process.env);
  const { files, untaken } = namedPostgresTestFiles(process.argv.slice(2));
  if (untaken.length > 0) {
    process.stderr.write(`test:postgres: its files do not include ${untaken.join(", ")}, so a run of them would run none of them.\n`);
    process.exitCode = 2;
    return;
  }
  process.stderr.write(`test:postgres: ${files.length} package test file(s) on PostgreSQL (TEST_DB_NAME=${env.TEST_DB_NAME}).\n`);
  const run = spawnSync(process.execPath, [JSKIT_CLI, "test", ...files], { cwd: ROOT_DIR, env, stdio: "inherit" });
  process.exitCode = run.status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  main();
}

export { namedPostgresTestFiles, postgresRunEnvironment, postgresTestFiles };
