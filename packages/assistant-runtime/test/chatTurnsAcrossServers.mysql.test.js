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

// Two copies of the application, each with its own connections, on one MySQL test database: their turn leases are
// its rows, compared and changed by its own statements.
const mysql = claimedDatabases("mysql2");

test("on MySQL, Stop sent to the server not running the turn stops it", t => stopReachesTheOtherServer(t, mysql));

test("on MySQL, a message sent to the other server waits for its running turn", t => messageWaitsForTheOtherServersTurn(t, mysql));

test("on MySQL, a message sent to the other server interrupts its running answer", t => messageInterruptsTheOtherServersTurn(t, mysql));

test("on MySQL, a turn whose server stopped beating is failed once its lease runs out", t => stoppedServersTurnIsTakenOver(t, mysql));

test("on MySQL, Stop of a turn whose server stopped beating fails it", t => stopFailsAStoppedServersTurn(t, mysql));

test("on MySQL, a stopped message sent again to the other server is refused with its stop, never run",
  t => stoppedMessageIsRefusedOnTheOtherServer(t, mysql));
