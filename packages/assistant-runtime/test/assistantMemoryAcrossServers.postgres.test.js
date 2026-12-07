import test from "node:test";
import { claimedDatabases, oneSaveWinsEachRevision } from "./support/assistantMemoryRace.js";

// A PostgreSQL test on a run for another database, such as CI's MariaDB run, is left to the PostgreSQL run.
const POSTGRES_ELSEWHERE = process.env.DB_CLIENT && process.env.DB_CLIENT !== "pg"
  ? `a PostgreSQL test, on a ${process.env.DB_CLIENT} run`
  : false;

// Two copies of the application, each with its own connections, on one PostgreSQL schema of the test's own.
const postgres = claimedDatabases("pg");

test("on PostgreSQL, two servers saving the workspace's memory against one revision at once: exactly one wins",
  { skip: POSTGRES_ELSEWHERE }, t => oneSaveWinsEachRevision(t, postgres));
