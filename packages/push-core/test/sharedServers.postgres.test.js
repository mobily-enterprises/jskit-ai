import test from "node:test";
import {
  proveConcurrentFailuresBothCount,
  proveConcurrentFirstSettingsSavesBothAnswer,
  proveFifthFailureOnEitherServerForgetsTheDevice,
  proveShorterPauseNeverShortensALongerOne,
  proveSlowDownPausesEveryServer
} from "./support/sharedServerCases.js";

// sharedServers.test.js on PostgreSQL: CI's PostgreSQL job runs it (DB_CLIENT=pg, each test in a schema of its own).
// A run for another database leaves it to that job.
const POSTGRES_ELSEWHERE = process.env.DB_CLIENT !== "pg"
  ? `a PostgreSQL test, on a ${process.env.DB_CLIENT || "SQLite"} run`
  : false;

test("on PostgreSQL, two servers' failures to one device at once both count", { skip: POSTGRES_ELSEWHERE }, proveConcurrentFailuresBothCount);

test("on PostgreSQL, five failures in a row through either server forget the device", { skip: POSTGRES_ELSEWHERE }, proveFifthFailureOnEitherServerForgetsTheDevice);

test("on PostgreSQL, a slow-down answer one server hears holds every server's sends", { skip: POSTGRES_ELSEWHERE }, proveSlowDownPausesEveryServer);

test("on PostgreSQL, a shorter wait heard later never shortens a longer one another server wrote", { skip: POSTGRES_ELSEWHERE }, proveShorterPauseNeverShortensALongerOne);

test("on PostgreSQL, a person's first settings saved through two servers at once both answer", { skip: POSTGRES_ELSEWHERE }, proveConcurrentFirstSettingsSavesBothAnswer);
