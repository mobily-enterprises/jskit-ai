import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { requireTestDatabase } from "@jskit-ai/database-runtime/server/testDatabases";
import { createFirstAccountSetup, createLocalAuthService } from "../../../auth-provider-local-core/src/server/lib/index.js";
import { localServiceOptions } from "../../../auth-provider-local-core/test-support/localService.js";
import { approveAtProvider, oidcProviderEntry, startOidcProvider } from "../../../auth-provider-local-core/test-support/oauthHarness.js";
import { startLocalAuthRecords } from "./localAuthRuntime.js";

// Two servers on one database, behind a router that sends each request to either: of two first registrations at once
// exactly one is the app's first account, as is exactly one of two first provider sign-ups, and of two confirmations of one link at once exactly one creates the account.

const ROUNDS = 3;
const PASSWORD = "correct horse battery staple";
const closed = { status: 403, code: "auth.local.register.closed" };
// The loser of two confirmations of one link at once finds its account made since the link was sent.
const usedLink = { status: 400, code: "auth.local.register.confirmationUsed" };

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
   * a start of each server, as its provider starts it, answering its logged setup code and its service. With
   * `issuers`, each server signs in with its own Google stand-in, so each server's sign-up is another person's.
   */
  async function twoServers(context, suffix, env, calls, { issuers = [], invitationContextResolver = null } = {}) {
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
      return Promise.all([first, second].map(async (backend, index) => {
        const codes = [];
        const logger = { info() {}, warn: (fields) => codes.push(fields.firstAccountSetupCode), error() {}, debug() {} };
        const firstAccountSetup = createFirstAccountSetup({ backend, config: options.config, logger });
        await firstAccountSetup.start();
        const service = createLocalAuthService({
          ...options,
          ...(issuers[index] && {
            config: { ...options.config, oauthProviders: [oidcProviderEntry(issuers[index])], oauthEnabled: true }
          }),
          ...(invitationContextResolver && { invitationContextResolver }),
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

  test("of two first provider sign-ups at once, on two servers, exactly one is the first account and the other an ordinary one", { skip }, async (context) => {
    const accounts = [{}, {}];
    const issuers = await Promise.all(accounts.map((account) => startOidcProvider({ account })));
    context.after(() => Promise.all(issuers.map((issuer) => issuer.close())));
    const { knex, made, startRound } = await twoServers(context, "da_local_oauth", {},
      ["users.create", "users.createFirst"], { issuers });

    for (let round = 0; round < ROUNDS; round += 1) {
      await emptyAccounts(knex);
      const emails = [`owner-a${round}@example.com`, `owner-b${round}@example.com`];
      accounts.forEach((account, index) => Object.assign(account, { sub: `sub-${index}-${round}`, email: emails[index], name: `Owner ${index}` }));
      const servers = await startRound();
      made.length = 0;
      // Each person starts on their server with the setup code, then both return from the provider at once. A
      // production server's attempt cookie is a __Host- one, so each returns as an app, sending its attempt's key.
      const approved = [];
      for (const { service, setupCode } of servers) {
        approved.push(await approveAtProvider(service, { setupCode }));
      }
      const answers = await Promise.allSettled(servers.map(({ service }, index) => service.oauthComplete(
        { ...approved[index].input, attempt: approved[index].started.attempt },
        { authCredentials: "app" }
      )));

      const label = `round ${round}: ${JSON.stringify(answers.map((answer) => answer.status === "fulfilled" ? "in" : answer.reason?.code))} ${JSON.stringify(made)}`;
      for (const answer of answers) {
        assert.equal(answer.status, "fulfilled", label);
        assert.equal(answer.value.registered, true, label);
        assert.ok(answer.value.session.access_token, label);
      }
      const users = await knex("auth_local_users").select("email", "first_account").orderBy("email");
      assert.deepEqual(users.map((user) => user.email), emails, label);
      assert.equal(users.filter((user) => Boolean(user.first_account)).length, 1, label);
      assert.equal((await knex("auth_local_identities").select()).length, 2, label);
      // Both read no account before either wrote, so both tried to be the first. A deadlock victim's transaction runs
      // again, and when it runs before the winner commits it reads no account yet and tries to be the first once more,
      // so a busy server may count three; exactly one first account (above) is the guarantee.
      if (!oneWriter) assert.ok(made.filter((call) => call === "users.createFirst").length >= 2, label);
    }
  });

  // With self-registration off, accounts are by invitation only for every way in: a provider sign-up of someone new is
  // refused on any server, as a registration is, while an account that exists signs in with its provider, and an
  // invitation still admits someone new.
  test("with self-registration off, a new provider sign-up is refused on either server, an existing account signs in with its provider, and an invitation admits", { skip }, async (context) => {
    const accounts = [{}, {}];
    const issuers = await Promise.all(accounts.map((account) => startOidcProvider({ account })));
    context.after(() => Promise.all(issuers.map((issuer) => issuer.close())));
    const invitationContextResolver = {
      async resolveInvitationContext({ token, email }) {
        return token === "invite-1" && email === "invited@example.com" ? { token, email, source: "workspace-invite" } : null;
      }
    };
    const { knex, startRound } = await twoServers(context, "da_local_provider_closed", { AUTH_LOCAL_SELF_REGISTRATION: "false" }, [],
      { issuers, invitationContextResolver });
    const servers = await startRound();
    const signIn = async (index, account, options = {}) => {
      Object.assign(accounts[index], account);
      const approved = await approveAtProvider(servers[index].service, options);
      return servers[index].service.oauthComplete({ ...approved.input, attempt: approved.started.attempt }, { authCredentials: "app" });
    };
    // The app's owner, the first account, by the setup code on the first server.
    await servers[0].service.register({ email: "owner@example.com", password: PASSWORD, setupCode: servers[0].setupCode });

    for (const index of [0, 1]) {
      await assert.rejects(signIn(index, { sub: `stranger-${index}`, email: `stranger-${index}@example.com`, name: "Stranger" }),
        closed, `a new person is refused on server ${index}`);
    }
    assert.deepEqual((await rows(knex, "auth_local_users")).map((user) => user.email), ["owner@example.com"], "no account made");
    assert.equal((await knex("auth_local_identities").select()).length, 0, "no identity linked");

    const owner = await signIn(1, { sub: "owner-google", email: "owner@example.com", name: "Owner" });
    assert.equal(owner.registered, false, "the existing account signs in with its provider, on the other server");
    assert.ok(owner.session.access_token);

    const invited = await signIn(0, { sub: "invited-google", email: "invited@example.com", name: "Invited" }, { invitationToken: "invite-1" });
    assert.equal(invited.registered, true, "an invitation still admits someone new");
    assert.deepEqual((await rows(knex, "auth_local_users")).map((user) => user.email).sort(), ["invited@example.com", "owner@example.com"]);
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
      assert.equal(answers[1 - winner].reason.status, usedLink.status, label);
      assert.equal(answers[1 - winner].reason.code, usedLink.code, label);
      assert.equal((await knex("auth_local_users").where({ email })).length, 1, label);
      assert.equal((await knex("auth_local_registrations").where({ email })).length, 0, label);
      // The loser's delete found the registration gone, so it never tried to create the account.
      assert.deepEqual(made.filter((call) => call === "users.create"), ["users.create"], `${label}: ${JSON.stringify(made)}`);
    }
  });
}

export { firstAccountRaceCases };
