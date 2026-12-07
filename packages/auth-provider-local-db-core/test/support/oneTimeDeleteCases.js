import assert from "node:assert/strict";
import test from "node:test";
import { requireTestDatabase } from "@jskit-ai/database-runtime/server/testDatabases";
import { createLocalAuthService } from "../../../auth-provider-local-core/src/server/lib/index.js";
import { secondFactorServiceOptions } from "../../../auth-provider-local-core/test-support/secondFactorScenario.js";
import { startLocalAuthRecords } from "./localAuthRuntime.js";

// A record deleted once answers so once: of two deletes of one record at once, on two servers sharing the database,
// exactly one answers that it deleted it, whatever the database's isolation lets each transaction read first.

const ROUNDS = 6;
const AT = "2026-11-13T10:00:00.000Z";

/** Resolves once both parties of a round have called it. */
function meeting() {
  let waiting = 2;
  const met = Promise.withResolvers();
  return () => {
    waiting -= 1;
    if (waiting === 0) met.resolve();
    return met.promise;
  };
}

/**
 * Seeds an account with every single-use record local sign-in deletes: its second factor, its email's sign-in
 * failures and a registration waiting for its email.
 */
async function seedAccount(backend, round) {
  const userId = `usr_race_${round}`;
  const email = `race${round}@example.com`;
  await backend.withTransaction(async (tx) => {
    await tx.users.create({ id: userId, email, displayName: "Ada", password: {}, createdAt: AT });
    await tx.secondFactors.save({
      userId, secretSealed: "v1.nonce.body.tag", confirmedAt: AT, lastUsedStep: 0, recoveryCodes: ["hash-one"],
      failures: 0, lastFailedAt: "", lockedUntil: "", createdAt: AT, updatedAt: AT
    });
    await tx.signInFailures.save({ email, failures: 1, lastFailedAt: AT, lockedUntil: "" });
    await tx.registrations.save({
      email, displayName: "Ada", password: {}, tokenHash: `token-${round}`, createdAt: AT, expiresAt: "2026-12-01T00:00:00.000Z"
    });
  });
  return { userId, email };
}

/**
 * Registers the tests on the migrated database `open(context, suffix)` answers (`{ knex, backend }`).
 * @param {(context: import("node:test").TestContext, suffix: string) => Promise<any>} open
 * @param {{ database?: boolean, skip?: string | false, oneWriter?: boolean }} [options] `database`: the records need
 *   TEST_DB_NAME; `oneWriter`: the database runs one transaction at a time (SQLite's one connection), so the two
 *   deletes cannot both read before either deletes and only race.
 */
function oneTimeDeleteCases(open, { database = false, skip = false, oneWriter = false } = {}) {
  test("of two deletes of one record at once, on two servers, each after reading it, exactly one answers that it deleted it", { skip }, async (context) => {
    if (database) requireTestDatabase(process.env);
    const { knex, backend: first } = await open(context, "da_local_deletes");
    const { backend: second } = await startLocalAuthRecords(knex);
    const deletes = {
      "secondFactors.delete": (tx, { userId }) => tx.secondFactors.delete(userId),
      "signInFailures.clear": (tx, { email }) => tx.signInFailures.clear(email),
      "registrations.delete": (tx, { email }) => tx.registrations.delete(email),
      "users.delete": async (tx, { userId }) => Number(await tx.users.delete(userId))
    };

    for (let round = 0; round < ROUNDS; round += 1) {
      const account = await seedAccount(first, round);
      for (const [name, remove] of Object.entries(deletes)) {
        const met = oneWriter ? async () => {} : meeting();
        // Each transaction reads the account's records first, as a caller does before it deletes, so on a database
        // that reads a snapshot both have seen the record before either deletes it.
        const race = (backend) => backend.withTransaction(async (tx) => {
          await tx.users.findById(account.userId);
          await tx.secondFactors.findMany([account.userId]);
          await tx.registrations.findByEmail(account.email);
          await met();
          return remove(tx, account);
        });
        const answers = await Promise.all([race(first), race(second)]);
        assert.deepEqual(answers.sort(), [0, 1], `round ${round}, ${name}: ${JSON.stringify(answers)}`);
      }
    }
  });

  test("of two resets of one account's second factor at once, on two servers, exactly one resets it and records it", { skip }, async (context) => {
    if (database) requireTestDatabase(process.env);
    const { knex, backend: first } = await open(context, "da_local_resets");
    const { backend: second } = await startLocalAuthRecords(knex);
    const { events, options } = secondFactorServiceOptions();
    const services = [first, second].map((backend) => createLocalAuthService({ ...options, backend }));

    for (let round = 0; round < ROUNDS; round += 1) {
      const { userId } = await seedAccount(first, round);
      events.length = 0;
      const answers = await Promise.all(services.map((service) => service.resetSecondFactor({ userId, byUserId: "usr_admin" })));
      assert.deepEqual(answers.map(({ reset }) => reset).sort(), [false, true], `round ${round}: ${JSON.stringify(answers)}`);
      assert.equal(events.filter((event) => event.type === "reset").length, 1, `round ${round}: ${JSON.stringify(events)}`);
    }
  });
}

export { oneTimeDeleteCases };
