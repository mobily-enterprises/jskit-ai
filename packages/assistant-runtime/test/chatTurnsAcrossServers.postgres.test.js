import test from "node:test";
import {
  claimedDatabases,
  messageInterruptsTheOtherServersTurn,
  messageWaitsForTheOtherServersTurn,
  stopFailsAStoppedServersTurn,
  stopReachesTheOtherServer,
  stoppedMessageIsRefusedOnTheOtherServer,
  stoppedServersTurnIsTakenOver
} from "./support/turnsAcrossServers.js";
import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";

// Two copies of the application, each with its own connections, on one PostgreSQL schema of the test's own.
const postgres = claimedDatabases("pg");

test("on PostgreSQL, Stop sent to the server not running the turn stops it", { skip: skipUnlessDialect("pg", process.env) },
  t => stopReachesTheOtherServer(t, postgres));

test("on PostgreSQL, a message sent to the other server waits for its running turn", { skip: skipUnlessDialect("pg", process.env) },
  t => messageWaitsForTheOtherServersTurn(t, postgres));

test("on PostgreSQL, a message sent to the other server interrupts its running answer", { skip: skipUnlessDialect("pg", process.env) },
  t => messageInterruptsTheOtherServersTurn(t, postgres));

test("on PostgreSQL, a turn whose server stopped beating is failed once its lease runs out", { skip: skipUnlessDialect("pg", process.env) },
  t => stoppedServersTurnIsTakenOver(t, postgres));

test("on PostgreSQL, Stop of a turn whose server stopped beating fails it", { skip: skipUnlessDialect("pg", process.env) },
  t => stopFailsAStoppedServersTurn(t, postgres));

test("on PostgreSQL, a stopped message sent again to the other server is refused with its stop, never run", { skip: skipUnlessDialect("pg", process.env) },
  t => stoppedMessageIsRefusedOnTheOtherServer(t, postgres));
