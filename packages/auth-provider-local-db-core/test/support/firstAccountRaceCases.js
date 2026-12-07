import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { requireTestDatabase } from "@jskit-ai/database-runtime/server/testDatabases";
import { createFirstAccountSetup, createLocalAuthService } from "../../../auth-provider-local-core/src/server/lib/index.js";
import { localServiceOptions } from "../../../auth-provider-local-core/test-support/localService.js";
import { startLocalAuthRecords } from "./localAuthRuntime.js";

// Two servers on one database, behind a router that sends each request to either: of two first registrations at once
// exactly one is the app's first account, and of two confirmations of one link at once exactly one creates the account.

const ROUNDS = 3;
const PASSWORD = "correct horse battery staple";
const closed = { status: 403, code: "auth.local.register.closed" };
const invalidLink = { status: 400, code: "auth.local.register.confirmationInvalid" };

/** Resolves once both parties of a round have called it; later calls (a transaction run again) pass at once. */
function meeting() {
  let waiting = 2;
  const met = Promise.withResolvers();
  return () => {
    waiting -= 1;
    if (waiting === 0) met.resolve();
    return met.promise;
  };
}

// The calls that create an account, each noted in `made`.
const CREATES = Object.freeze(["users.create", "users.createFirst"]);

/**
 * The backend with `wait()` called before each of the named record calls (`collection.method`), so both servers'
 * transactions have read everything before either writes; each call that creates an account is noted in `made`.
 */
function meetingBefore(backend, calls, wait, made) {
  const wrapped = [...new Set([...calls, ...CREATES])];
  const wrap = (tx) => Object.fromEntries(Object.entries(tx).map(([collection, records]) => [collection, {
    ...records,
    ...Object.fromEntries(wrapped
      .filter((call) => call.startsWith(`${collection}.`) && typeof records[call.split(".")[1]] === "function")
      .map((call) => {
        const method = call.split(".")[1];
        return [method, async (...args) => {
          if (CREATES.includes(call)) made.push(call);
          if (calls.includes(call)) await wait();
          return records[method](...args);
        }];
      }))
  }]));
  return { ...backend, withTransaction: (callback) => backend.withTransaction((tx) => callback(wrap(tx))) };
}

async function rows(knex, table) {
  return knex(table).select();
}

/** Every account and waiting registration removed, so the app has no account again. */
async function emptyAccounts(knex) {
  await knex("auth_local_sessions").delete();
  await knex("auth_local_registrations").delete();
  await knex("auth_local_users").delete();
}

/**
 * Registers the tests on the migrated database `open(context, suffix)` answers (`{ knex, backend }`).
 * @param {(context: import("node:test").TestContext, suffix: string) => Promise<any>} open
 * @param {{ database?: boolean, skip?: string | false, oneWriter?: boolean }} [options] `database`: the records need
 *   TEST_DB_NAME; `oneWriter`: the database runs one transaction at a time (SQLite's one connection), so the two
 *   transactions cannot both read before either writes and only race.
 */
function firstAccountRaceCases(open, { database = false, skip = false, oneWriter = false } = {}) {
  /**
   * Two production servers on one database, each a backend of its own whose named calls wait for the other server's:
   * a start of each server, as its provider starts it, answering its logged setup code and its service.
   */
  async function twoServers(context, suffix, env, calls) {
    if (database) requireTestDatabase(process.env);
    const { knex, backend: first } = await open(context, suffix);
    const { backend: second } = await startLocalAuthRecords(knex);
    const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-db-race-"));
    context.after(() => fs.rm(storeDir, { recursive: true, force: true }));
    const sent = [];
    const made = [];
    const options = localServiceOptions({
      env: { APP_ENV: "production", NODE_ENV: "production", AUTH_LOCAL_STORE_DIR: storeDir, AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "", ...env },
      emailConfirmationSender: true
    });
    const startRound = async () => {
      const wait = oneWriter ? async () => {} : meeting();
      return Promise.all([first, second].map(async (backend) => {
        const codes = [];
        const logger = { info() {}, warn: (fields) => codes.push(fields.firstAccountSetupCode), error() {}, debug() {} };
        const firstAccountSetup = createFirstAccountSetup({ backend, config: options.config, logger });
        await firstAccountSetup.start();
        const service = createLocalAuthService({
          ...options,
          backend: meetingBefore(backend, calls, wait, made),
          logger,
          firstAccountSetup,
          confirmationSender: async (link) => sent.push(link)
        });
        return { setupCode: codes[0], service };
      }));
    };
    return { knex, made, sent, startRound };
  }

  test("of two first registrations at once, on two servers, exactly one is the first account and the other waits for its link", { skip }, async (context) => {
    const { knex, startRound } = await twoServers(context, "da_local_first", { AUTH_LOCAL_EMAIL_CONFIRMATION: "" },
      ["users.create", "users.createFirst"]);

    for (let round = 0; round < ROUNDS; round += 1) {
      await emptyAccounts(knex);
      const servers = await startRound();
      const emails = [`owner-a${round}@example.com`, `owner-b${round}@example.com`];
      const answers = await Promise.all(servers.map(({ service, setupCode }, index) =>
        service.register({ email: emails[index], password: PASSWORD, setupCode })));

      const label = `round ${round}: ${JSON.stringify(answers.map((answer) => answer.requiresEmailConfirmation))}`;
      const owner = answers.findIndex((answer) => answer.requiresEmailConfirmation === false);
      assert.notEqual(owner, -1, label);
      assert.equal(answers[1 - owner].requiresEmailConfirmation, true, label);
      assert.equal(answers[1 - owner].session, null, label);
      const users = await rows(knex, "auth_local_users");
      assert.deepEqual(users.map((user) => user.email), [emails[owner]], label);
      assert.ok(users[0].email_verified_at, label);
      assert.deepEqual((await rows(knex, "auth_local_registrations")).map((registration) => registration.email), [emails[1 - owner]], label);
    }
  });

  test("of two first registrations at once, on two servers with self-registration off, exactly one gets in and the other is refused", { skip }, async (context) => {
    const { knex, startRound } = await twoServers(context, "da_local_closed", { AUTH_LOCAL_SELF_REGISTRATION: "false" },
      ["users.create", "users.createFirst"]);

    for (let round = 0; round < ROUNDS; round += 1) {
      await emptyAccounts(knex);
      const servers = await startRound();
      const emails = [`owner-a${round}@example.com`, `owner-b${round}@example.com`];
      const answers = await Promise.allSettled(servers.map(({ service, setupCode }, index) =>
        service.register({ email: emails[index], password: PASSWORD, setupCode })));

      const label = `round ${round}: ${JSON.stringify(answers.map((answer) => answer.status === "fulfilled" ? "in" : answer.reason?.code))}`;
      const owner = answers.findIndex((answer) => answer.status === "fulfilled");
      assert.notEqual(owner, -1, label);
      assert.equal(answers[1 - owner].status, "rejected", label);
      assert.equal(answers[1 - owner].reason.status, closed.status, label);
      assert.equal(answers[1 - owner].reason.code, closed.code, label);
      assert.deepEqual((await rows(knex, "auth_local_users")).map((user) => user.email), [emails[owner]], label);
    }
  });

  test("of two confirmations of one link at once, on two servers, exactly one creates the account and the other is told the link is used", { skip }, async (context) => {
    // Not the first account: the app has one already, so the registration waits for its link.
    const { knex, made, sent, startRound } = await twoServers(context, "da_local_confirm", { AUTH_LOCAL_EMAIL_CONFIRMATION: "" },
      ["registrations.delete"]);
    const [owner] = await startRound();
    await owner.service.register({ email: "owner@example.com", password: PASSWORD, setupCode: owner.setupCode });

    for (let round = 0; round < ROUNDS; round += 1) {
      const servers = await startRound();
      const email = `ada${round}@example.com`;
      sent.length = 0;
      made.length = 0;
      const registered = await servers[0].service.register({ email, password: PASSWORD });
      assert.equal(registered.requiresEmailConfirmation, true);
      const token = new URL(sent[0].confirmationUrl).searchParams.get("confirmation_token");

      const answers = await Promise.allSettled(servers.map(({ service }) => service.confirmRegistration({ token, password: PASSWORD })));
      const label = `round ${round}: ${JSON.stringify(answers.map((answer) => answer.status === "fulfilled" ? "in" : answer.reason?.code))}`;
      const winner = answers.findIndex((answer) => answer.status === "fulfilled");
      assert.notEqual(winner, -1, label);
      assert.ok(answers[winner].value.session.access_token, label);
      assert.equal(answers[1 - winner].status, "rejected", label);
      assert.equal(answers[1 - winner].reason.status, invalidLink.status, label);
      assert.equal(answers[1 - winner].reason.code, invalidLink.code, label);
      assert.equal((await knex("auth_local_users").where({ email })).length, 1, label);
      assert.equal((await knex("auth_local_registrations").where({ email })).length, 0, label);
      // The loser's delete found the registration gone, so it never tried to create the account.
      assert.deepEqual(made.filter((call) => call === "users.create"), ["users.create"], `${label}: ${JSON.stringify(made)}`);
    }
  });
}

export { firstAccountRaceCases };
