import test from "node:test";
import {
  proveConcurrentFailuresBothCount,
  proveConcurrentFirstSettingsSavesBothAnswer,
  proveFifthFailureOnEitherServerForgetsTheDevice,
  proveShorterPauseNeverShortensALongerOne,
  proveSlowDownPausesEveryServer
} from "./support/sharedServerCases.js";

// Two servers on the run's database (SQLite, MySQL or MariaDB; PostgreSQL in sharedServers.postgres.test.js).

test("two servers' failures to one device at once both count", proveConcurrentFailuresBothCount);

test("five failures in a row, sent through either server, forget the device", proveFifthFailureOnEitherServerForgetsTheDevice);

test("a slow-down answer one server hears holds every server's sends of that kind until its wait ends", proveSlowDownPausesEveryServer);

test("a shorter wait heard later never shortens a longer one another server wrote", proveShorterPauseNeverShortensALongerOne);

test("a person's first settings saved through two servers at once both answer", proveConcurrentFirstSettingsSavesBothAnswer);
