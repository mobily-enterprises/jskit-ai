import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { twoServerCases } from "./support/twoServerCases.js";

// Two hub servers sharing one PostgreSQL database (a schema of the test's own in TEST_DB_NAME).

// A PostgreSQL test on a run for another database, such as CI's MariaDB run, is left to the PostgreSQL run.
const POSTGRES_ELSEWHERE = process.env.DB_CLIENT && process.env.DB_CLIENT !== "pg"
  ? `a PostgreSQL test, on a ${process.env.DB_CLIENT} run`
  : false;

twoServerCases((context) => createPackageTestKnex(context, { environment: { ...process.env, DB_CLIENT: "pg" } }),
  { skip: POSTGRES_ELSEWHERE });
