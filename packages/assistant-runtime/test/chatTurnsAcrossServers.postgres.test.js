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

// A PostgreSQL test on a run for another database, such as CI's MariaDB run, is left to the PostgreSQL run.
const POSTGRES_ELSEWHERE = process.env.DB_CLIENT && process.env.DB_CLIENT !== "pg"
  ? `a PostgreSQL test, on a ${process.env.DB_CLIENT} run`
  : false;

// Two copies of the application, each with its own connections, on one PostgreSQL schema of the test's own.
const postgres = claimedDatabases("pg");

test("on PostgreSQL, Stop sent to the server not running the turn stops it", { skip: POSTGRES_ELSEWHERE },
  t => stopReachesTheOtherServer(t, postgres));

test("on PostgreSQL, a message sent to the other server waits for its running turn", { skip: POSTGRES_ELSEWHERE },
  t => messageWaitsForTheOtherServersTurn(t, postgres));

test("on PostgreSQL, a message sent to the other server interrupts its running answer", { skip: POSTGRES_ELSEWHERE },
  t => messageInterruptsTheOtherServersTurn(t, postgres));

test("on PostgreSQL, a turn whose server stopped beating is failed once its lease runs out", { skip: POSTGRES_ELSEWHERE },
  t => stoppedServersTurnIsTakenOver(t, postgres));

test("on PostgreSQL, Stop of a turn whose server stopped beating fails it", { skip: POSTGRES_ELSEWHERE },
  t => stopFailsAStoppedServersTurn(t, postgres));

test("on PostgreSQL, a stopped message sent again to the other server is refused with its stop, never run", { skip: POSTGRES_ELSEWHERE },
  t => stoppedMessageIsRefusedOnTheOtherServer(t, postgres));
