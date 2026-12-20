import test from "node:test";
import { createLocalAuthService } from "../../auth-provider-local-core/src/server/lib/index.js";
import { localServiceOptions } from "../../auth-provider-local-core/test-support/localService.js";
import {
  exerciseConfirmationCode,
  recordingConfirmationSender
} from "../../auth-provider-local-core/test-support/confirmationCodeScenario.js";
import {
  exerciseEmailConfirmation,
  exerciseRegistrationTakeover
} from "../../auth-provider-local-core/test-support/emailConfirmationScenario.js";
import { LOCAL_AUTH_DB_TABLES } from "../src/server/lib/index.js";
import { openSqliteLocalAuth } from "./support/localAuthRuntime.js";

test("registration waits for its email to be confirmed, with a hashed, single-use, expiring link (database backend)", async (t) => {
  const { knex, backend } = await openSqliteLocalAuth(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-06T10:00:00.000Z") });

  // "" leaves AUTH_LOCAL_EMAIL_CONFIRMATION unset: confirmation on, its default.
  const service = createLocalAuthService({ ...localServiceOptions({ env: { AUTH_LOCAL_EMAIL_CONFIRMATION: "" } }), backend });
  await exerciseEmailConfirmation(
    t,
    service,
    async () => JSON.stringify(await knex(LOCAL_AUTH_DB_TABLES.registrations).select()),
    (email) => backend.withTransaction((tx) => tx.users.findByEmail(email))
  );
});

test("registering an email before or after its owner never gives its account someone else's password (database backend)", async (t) => {
  const { backend } = await openSqliteLocalAuth(t);
  const service = createLocalAuthService({ ...localServiceOptions({ env: { AUTH_LOCAL_EMAIL_CONFIRMATION: "" } }), backend });
  await exerciseRegistrationTakeover(service);
});

test("a registration confirms with the 8-character code its email carries, from the browser that registered it (database backend)", async (t) => {
  const { knex, backend } = await openSqliteLocalAuth(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-06T10:00:00.000Z") });
  const recorder = recordingConfirmationSender();
  const service = createLocalAuthService({
    ...localServiceOptions({ env: { AUTH_LOCAL_EMAIL_CONFIRMATION: "" } }),
    confirmationSender: recorder.sender,
    backend
  });
  await exerciseConfirmationCode(t, service, recorder, async () => JSON.stringify(await knex(LOCAL_AUTH_DB_TABLES.registrations).select()));
});
