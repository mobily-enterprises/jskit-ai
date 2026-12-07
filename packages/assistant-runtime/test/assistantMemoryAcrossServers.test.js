import test from "node:test";
import { oneSaveWinsEachRevision, sqliteDatabases } from "./support/assistantMemoryRace.js";

// Two copies of the application on one SQLite database; the MySQL and PostgreSQL files run the same on theirs.

test("two servers saving the workspace's memory against one revision at once: exactly one wins, the other is refused",
  t => oneSaveWinsEachRevision(t, sqliteDatabases));
