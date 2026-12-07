import test from "node:test";
import { claimedDatabases, oneSaveWinsEachRevision } from "./support/assistantMemoryRace.js";

// Two copies of the application, each with its own connections, on one MySQL test database: the memory's conditional
// save is its own statement on each.
const mysql = claimedDatabases("mysql2");

test("on MySQL, two servers saving the workspace's memory against one revision at once: exactly one wins",
  t => oneSaveWinsEachRevision(t, mysql));
