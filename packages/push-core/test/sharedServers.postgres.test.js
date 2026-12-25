import test from "node:test";
import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";
import {
  proveConcurrentFailuresBothCount,
  proveConcurrentFirstSettingsSavesBothAnswer,
  proveFifthFailureOnEitherServerForgetsTheDevice,
  proveShorterPauseNeverShortensALongerOne,
  proveSlowDownPausesEveryServer
} from "./support/sharedServerCases.js";

// sharedServers.test.js on PostgreSQL: CI's PostgreSQL job runs it (DB_CLIENT=pg, each test in a schema of its own).
// A run for another database leaves it to that job; a run that names none runs it on PostgreSQL, with TEST_DB_NAME.
const skip = skipUnlessDialect("pg", process.env);
if (!skip) process.env.DB_CLIENT = "pg";

test("on PostgreSQL, two servers' failures to one device at once both count", { skip }, proveConcurrentFailuresBothCount);

test("on PostgreSQL, five failures in a row through either server forget the device", { skip }, proveFifthFailureOnEitherServerForgetsTheDevice);

test("on PostgreSQL, a slow-down answer one server hears holds every server's sends", { skip }, proveSlowDownPausesEveryServer);

test("on PostgreSQL, a shorter wait heard later never shortens a longer one another server wrote", { skip }, proveShorterPauseNeverShortensALongerOne);

test("on PostgreSQL, a person's first settings saved through two servers at once both answer", { skip }, proveConcurrentFirstSettingsSavesBothAnswer);
