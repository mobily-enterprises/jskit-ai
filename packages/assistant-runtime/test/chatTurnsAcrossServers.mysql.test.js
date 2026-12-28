import test from "node:test";
import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";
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
const skip = skipUnlessDialect("mysql2", process.env);

test("on MySQL, Stop sent to the server not running the turn stops it", { skip }, t => stopReachesTheOtherServer(t, mysql));

test("on MySQL, a message sent to the other server waits for its running turn", { skip }, t => messageWaitsForTheOtherServersTurn(t, mysql));

test("on MySQL, a message sent to the other server interrupts its running answer", { skip }, t => messageInterruptsTheOtherServersTurn(t, mysql));

test("on MySQL, a turn whose server stopped beating is failed once its lease runs out", { skip }, t => stoppedServersTurnIsTakenOver(t, mysql));

test("on MySQL, Stop of a turn whose server stopped beating fails it", { skip }, t => stopFailsAStoppedServersTurn(t, mysql));

test("on MySQL, a stopped message sent again to the other server is refused with its stop, never run", { skip },
  t => stoppedMessageIsRefusedOnTheOtherServer(t, mysql));
