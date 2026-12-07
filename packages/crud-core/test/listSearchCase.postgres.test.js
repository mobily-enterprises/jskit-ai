import { createPackageTestKnex } from "@jskit-ai/resource-runtime/test";
import { listSearchCases } from "./support/listSearchCases.js";

// A like search on PostgreSQL, whose LIKE compares case by case: run with TEST_DB_NAME (and the usual DB_HOST,
// DB_PORT, DB_USER and DB_PASSWORD) naming a PostgreSQL database, and DB_CLIENT unset or pg.
// A PostgreSQL test on a run for another database, such as CI's MariaDB run, is left to the PostgreSQL run.
const POSTGRES_ELSEWHERE = process.env.DB_CLIENT && process.env.DB_CLIENT !== "pg"
  ? `a PostgreSQL test, on a ${process.env.DB_CLIENT} run`
  : false;

listSearchCases((t) => createPackageTestKnex(t, { environment: { ...process.env, DB_CLIENT: "pg" } }), { skip: POSTGRES_ELSEWHERE });
