import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { grantOnceCases } from "./support/grantOnceCases.js";

// A PostgreSQL test on a run for another database, such as CI's MariaDB run, is left to the PostgreSQL run: run with
// TEST_DB_NAME (and DB_HOST, DB_PORT, DB_USER and DB_PASSWORD) naming a PostgreSQL database, and DB_CLIENT unset or pg.
const POSTGRES_ELSEWHERE = process.env.DB_CLIENT && process.env.DB_CLIENT !== "pg"
  ? `a PostgreSQL test, on a ${process.env.DB_CLIENT} run`
  : false;

grantOnceCases((t) => createPackageTestKnex(t, { environment: { ...process.env, DB_CLIENT: "pg" } }), { skip: POSTGRES_ELSEWHERE });
