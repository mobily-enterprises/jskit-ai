import test from "node:test";
import {
  nextRunDropsWhatAKilledRunLeft,
  runLeavesOnlyItsDatabaseAndSnapshot,
  runTouchesNoOtherSessionsDatabases
} from "./support/copyCleanup.js";

// Beside the PostgreSQL test database: run with DB_NAME set to TEST_DB_NAME (and the usual DB_HOST, DB_PORT, DB_USER and
// DB_PASSWORD), DB_CLIENT unset or pg, and a database user that may create databases (CREATEDB).
const TEST_DB_NAME = process.env.TEST_DB_NAME?.trim();
const ON_TEST_DATABASE = Boolean(TEST_DB_NAME) && process.env.DB_NAME === TEST_DB_NAME;
const POSTGRES_CLIENT = !process.env.DB_CLIENT || process.env.DB_CLIENT === "pg";
const SKIP = ON_TEST_DATABASE && POSTGRES_CLIENT ? false : "not on a PostgreSQL test database (DB_NAME=$TEST_DB_NAME)";
const options = (name, extra = {}) => ({ client: "pg", environment: { ...process.env, DB_CLIENT: "pg", DB_NAME: TEST_DB_NAME, DATABASE_URL: "" },
  name: `${TEST_DB_NAME}_${name}`, server: TEST_DB_NAME, ...extra });

test("a run on PostgreSQL drops its copies and spares when it ends, leaving TEST_DB_NAME and its snapshot", { skip: SKIP }, async (context) => {
  await runLeavesOnlyItsDatabaseAndSnapshot(context, options("cr"));
});

test("a run on PostgreSQL drops the copies a killed run left before it makes its own", { skip: SKIP }, async (context) => {
  await nextRunDropsWhatAKilledRunLeft(context, options("ck"));
});

test("a run on PostgreSQL never touches another session's test databases, nor a copy a session uses", { skip: SKIP }, async (context) => {
  await runTouchesNoOtherSessionsDatabases(context, options("cs", { other: `${TEST_DB_NAME}_co` }));
});
