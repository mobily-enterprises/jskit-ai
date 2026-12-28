import assert from "node:assert/strict";
import test from "node:test";
import { countQueries, requireTestDatabase } from "@jskit-ai/database-runtime/server/testDatabases";
import { createLocalAuthService } from "../../../auth-provider-local-core/src/server/lib/index.js";
import {
  SCENARIO_START,
  exerciseSecondFactor,
  secondFactorServiceOptions
} from "../../../auth-provider-local-core/test-support/secondFactorScenario.js";
import secondFactorsMigration from "../../migrations/auth_local_db_users_second_factors.cjs";
import { LOCAL_AUTH_DB_TABLES } from "../../src/server/lib/index.js";

// Second factors in the database, on SQLite, MariaDB/MySQL and PostgreSQL alike: the whole scenario through local
// auth's service, and the migration, which runs again, down and up, and whose rows go with their account.

/**
 * Registers the tests on the records `open(context, suffix)` answers: its Knex and startLocalAuthRecords()'s records.
 * @param {(context: import("node:test").TestContext, suffix: string) => Promise<any>} open
 * @param {{ database?: boolean, skip?: string | false }} [options] `database`: the records need TEST_DB_NAME.
 */
function secondFactorCases(open, { database = false, skip = false } = {}) {
  test("an authenticator sets up, proves sessions, refuses wrong, used and expired codes, waits, and resets (database backend)", { skip }, async (t) => {
    if (database) requireTestDatabase(process.env);
    const { knex, backend } = await open(t, "da_local_2fa");
    t.mock.timers.enable({ apis: ["Date"], now: SCENARIO_START });
    const { events, options } = secondFactorServiceOptions();
    await exerciseSecondFactor(t, {
      service: createLocalAuthService({ ...options, backend }),
      events,
      async storedText() {
        return JSON.stringify([
          await knex(LOCAL_AUTH_DB_TABLES.secondFactors).select(),
          await knex(LOCAL_AUTH_DB_TABLES.sessions).select()
        ]);
      }
    });

    // Ada's started setup is the one factor left, with the secret sealed for her account.
    const [factor] = await knex(LOCAL_AUTH_DB_TABLES.secondFactors).select();
    assert.equal(factor.confirmed_at, null);
    assert.match(factor.secret_sealed, /^v1\./u);
  });

  test("accountStateOf reads the named account in one statement and writes nothing (database backend)", { skip }, async (t) => {
    if (database) requireTestDatabase(process.env);
    const { knex, backend } = await open(t, "da_local_account_state");
    const at = "2026-11-13T10:00:00.000Z";
    await backend.withTransaction(async (tx) => {
      await tx.users.create({ id: "usr_ada", email: "ada@example.com", displayName: "Ada", password: {}, createdAt: at });
      await tx.users.create({ id: "usr_off", email: "off@example.com", displayName: "Off", password: {}, disabled: true, createdAt: at });
      await tx.secondFactors.save({
        userId: "usr_ada", secretSealed: "v1.nonce.body.tag", confirmedAt: at, lastUsedStep: 0, recoveryCodes: ["hash-one"],
        failures: 2, lastFailedAt: at, lockedUntil: "", createdAt: at, updatedAt: at
      });
    });
    const { options } = secondFactorServiceOptions();
    const service = createLocalAuthService({ ...options, backend });
    const stored = async () => JSON.stringify([
      await knex(LOCAL_AUTH_DB_TABLES.users).orderBy("id").select(),
      await knex(LOCAL_AUTH_DB_TABLES.secondFactors).select()
    ]);
    const before = await stored();
    const statements = [];
    const record = ({ sql }) => statements.push(String(sql).trim());
    knex.on("query", record);
    const states = [];
    for (const userId of ["usr_ada", "usr_off", "usr_missing"]) {
      statements.length = 0;
      states.push(await service.accountStateOf({ userId }));
      // A transaction's own BEGIN, COMMIT or SAVEPOINT aside, one statement: a read of the account.
      const sent = statements.filter((sql) => !/^(begin|commit|rollback|start transaction|savepoint|release savepoint)\b/iu.test(sql));
      assert.equal(sent.length, 1, `${userId}: ${JSON.stringify(statements)}`);
      assert.match(sent[0], /^select\b/iu);
      assert.ok(sent[0].includes(LOCAL_AUTH_DB_TABLES.users), sent[0]);
    }
    knex.removeListener("query", record);
    assert.deepEqual(states, ["active", "disabled", "missing"]);
    assert.equal(await stored(), before, "no account or factor changed: the two failures still count");
  });

  test("the second factor migration runs again, goes down and up, and deleting an account deletes its factor", { skip }, async (t) => {
    if (database) requireTestDatabase(process.env);
    const { knex, backend } = await open(t, "da_local_2fa_migration");
    await secondFactorsMigration.up(knex);
    const at = "2026-11-13T10:00:00.000Z";
    await backend.withTransaction(async (tx) => {
      await tx.users.create({ id: "usr_ada", email: "ada@example.com", displayName: "Ada", password: {}, createdAt: at });
      await tx.sessions.create({ id: "ses_ada", userId: "usr_ada", tokenHash: "hash-ada", expiresAt: "2026-12-01T00:00:00.000Z", createdAt: at });
      await tx.secondFactors.save({
        userId: "usr_ada",
        secretSealed: "v1.nonce.body.tag",
        confirmedAt: at,
        lastUsedStep: 58767600,
        recoveryCodes: ["hash-one", "hash-two"],
        failures: 0,
        lastFailedAt: "",
        lockedUntil: "",
        createdAt: at,
        updatedAt: at
      });
      assert.equal((await tx.sessions.markSecondFactorProved("ses_ada", at)).secondFactorAt, at);
    });
    assert.deepEqual(await backend.withTransaction((tx) => tx.secondFactors.findMany(["usr_ada", "usr_missing", "usr_ada"])), [{
      userId: "usr_ada",
      secretSealed: "v1.nonce.body.tag",
      confirmedAt: at,
      lastUsedStep: 58767600,
      recoveryCodes: ["hash-one", "hash-two"],
      failures: 0,
      lastFailedAt: "",
      lockedUntil: "",
      createdAt: at,
      updatedAt: at
    }]);
    assert.equal(await backend.withTransaction((tx) => tx.sessions.clearSecondFactorForUser("usr_ada")), 1);
    assert.equal(await backend.withTransaction((tx) => tx.sessions.clearSecondFactorForUser("usr_ada")), 0, "a session without a proof is left alone");
    assert.equal((await backend.withTransaction((tx) => tx.sessions.findById("ses_ada"))).secondFactorAt, "");

    await backend.withTransaction(async (tx) => {
      await tx.users.create({ id: "usr_bob", email: "bob@example.com", displayName: "Bob", password: {}, createdAt: at });
      await tx.sessions.create({ id: "ses_bob", userId: "usr_bob", tokenHash: "hash-bob", expiresAt: "2026-12-01T00:00:00.000Z", createdAt: at });
    });
    await knex(LOCAL_AUTH_DB_TABLES.users).where({ id: "usr_ada" }).delete();
    assert.deepEqual(await knex(LOCAL_AUTH_DB_TABLES.secondFactors).select("user_id"), []);

    // Down removes the table and the sessions' column, keeping Bob's session; up brings both back.
    const schema = async () => [
      await knex.schema.hasTable(LOCAL_AUTH_DB_TABLES.secondFactors),
      await knex.schema.hasColumn(LOCAL_AUTH_DB_TABLES.sessions, "second_factor_at")
    ];
    await secondFactorsMigration.down(knex);
    assert.deepEqual(await schema(), [false, false]);
    assert.deepEqual(await knex(LOCAL_AUTH_DB_TABLES.sessions).pluck("id"), ["ses_bob"]);
    await secondFactorsMigration.up(knex);
    assert.deepEqual(await schema(), [true, true]);
  });

  test("reading many accounts' second factors sends one read per 1,000 accounts: one for 3, three for 2,500", { skip }, async (t) => {
    if (database) requireTestDatabase(process.env);
    const { knex, backend } = await open(t, "da_local_2fa_many");
    const at = "2026-11-13T10:00:00.000Z";
    const userIds = Array.from({ length: 2_500 }, (_, index) => `usr_${String(index).padStart(5, "0")}`);
    await knex.batchInsert(LOCAL_AUTH_DB_TABLES.users, userIds.map((id) => ({
      id, email: `${id}@example.com`, display_name: id, password_algorithm: "", password_version: "", password_salt: "",
      password_hash: "", created_at: new Date(at), updated_at: new Date(at)
    })), 200);
    // Every other account has an authenticator set up.
    const enrolled = userIds.filter((_, index) => index % 2 === 0);
    await knex.batchInsert(LOCAL_AUTH_DB_TABLES.secondFactors, enrolled.map((id) => ({
      user_id: id, secret_sealed: "v1.nonce.body.tag", confirmed_at: new Date(at), last_used_step: 0, recovery_code_hashes: "",
      failures: 0, created_at: new Date(at), updated_at: new Date(at)
    })), 200);

    const read = async (ids) => {
      const { result, count } = await countQueries(knex, () => backend.withTransaction((tx) => tx.secondFactors.findMany(ids)));
      return { userIds: result.map((factor) => factor.userId).sort(), selects: count };
    };
    const few = await read(["usr_00000", "usr_00001", "usr_00002", "usr_00000"]);
    assert.deepEqual(few.userIds, ["usr_00000", "usr_00002"], "each account's factor once, and none for an account without one");
    const many = await read([...userIds, "usr_missing", ...userIds.slice(0, 10)]);
    assert.deepEqual(many.userIds, enrolled, "every enrolled account of 2,501 distinct ids, across the reads");
    assert.equal(many.selects - few.selects, 2, `the 2,501 ids took ${many.selects} statements and 3 ids ${few.selects}: one read more per 1,000 ids`);
  });
}

export { secondFactorCases };
