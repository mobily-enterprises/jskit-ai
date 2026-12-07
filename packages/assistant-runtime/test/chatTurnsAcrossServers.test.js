import test from "node:test";
import {
  messageInterruptsTheOtherServersTurn,
  messageWaitsForTheOtherServersTurn,
  sqliteDatabases,
  stopFailsAStoppedServersTurn,
  stopReachesTheOtherServer,
  stoppedMessageIsRefusedOnTheOtherServer,
  stoppedServersTurnIsTakenOver
} from "./support/turnsAcrossServers.js";

// Two copies of the application on one SQLite database; the MySQL and PostgreSQL files run the same on theirs.

test("Stop sent to the server not running the turn stops it, and the stopped turn names who stopped it",
  t => stopReachesTheOtherServer(t, sqliteDatabases));

test("a message sent to the other server while a turn runs waits for that turn to end, then is answered",
  t => messageWaitsForTheOtherServersTurn(t, sqliteDatabases));

test("a message sent to the other server interrupts the running answer, naming its sender, and is answered after it",
  t => messageInterruptsTheOtherServersTurn(t, sqliteDatabases));

test("a turn whose server stopped beating is failed once its lease runs out, and the next message is answered",
  t => stoppedServersTurnIsTakenOver(t, sqliteDatabases));

test("Stop of a turn whose server stopped beating fails it once its lease runs out",
  t => stopFailsAStoppedServersTurn(t, sqliteDatabases));

test("a stopped message sent again to the other server is refused with its stop, never run",
  t => stoppedMessageIsRefusedOnTheOtherServer(t, sqliteDatabases));
