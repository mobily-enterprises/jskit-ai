import test from "node:test";
import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";
import { claimedDatabases, oneSaveWinsEachRevision } from "./support/assistantMemoryRace.js";

// Two copies of the application, each with its own connections, on one MySQL test database: the memory's conditional
// save is its own statement on each.
const mysql = claimedDatabases("mysql2");
const skip = skipUnlessDialect("mysql2", process.env);

test("on MySQL, two servers saving the workspace's memory against one revision at once: exactly one wins", { skip },
  t => oneSaveWinsEachRevision(t, mysql));
