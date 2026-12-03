import test from "node:test";
import { createLocalAuthService } from "@jskit-ai/auth-provider-local-core/server/lib/index";
import appTokensMigration from "../migrations/auth_local_db_sessions_app_tokens.cjs";
import { localServiceOptions } from "../../auth-provider-local-core/test-support/localService.js";
import { exerciseAppSessions, exerciseRefreshRace } from "../../auth-provider-local-core/test-support/appSessionScenario.js";
import { openSqliteLocalAuth } from "./support/localAuthRuntime.js";

test("an app's session: tokens in the body, the access token in a header, rotating refresh, reuse revokes (database backend)", async (t) => {
  const { backend, knex } = await openSqliteLocalAuth(t);
  // The migration runs again on a database that has its column, as a rerun deploy does.
  await appTokensMigration.up(knex);
  await exerciseAppSessions({ service: createLocalAuthService({ ...localServiceOptions(), backend }) });
});

test("two refreshes racing with one refresh token: the loser is refused and the session ends (database backend)", async (t) => {
  const { backend } = await openSqliteLocalAuth(t);
  await exerciseRefreshRace({ backend, createService: (racing) => createLocalAuthService({ ...localServiceOptions(), backend: racing }) });
});
