import test from "node:test";
import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";
import { claimedDatabases, oneSaveWinsEachRevision } from "./support/assistantMemoryRace.js";

// Two copies of the application, each with its own connections, on one PostgreSQL schema of the test's own.
const postgres = claimedDatabases("pg");

test("on PostgreSQL, two servers saving the workspace's memory against one revision at once: exactly one wins",
  { skip: skipUnlessDialect("pg", process.env) }, t => oneSaveWinsEachRevision(t, postgres));
