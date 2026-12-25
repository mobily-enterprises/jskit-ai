import assert from "node:assert/strict";
import test from "node:test";
import { createLocalAuthService } from "../../auth-provider-local-core/src/server/lib/index.js";
import { localServiceOptions } from "../../auth-provider-local-core/test-support/localService.js";
import { sessionCookies } from "../../auth-provider-local-core/test-support/oauthHarness.js";
import { LOCAL_AUTH_DB_TABLES } from "../src/server/lib/index.js";
import { openSqliteLocalAuth } from "./support/localAuthRuntime.js";

const EMAIL = "ada@example.com";
const PASSWORD = "correct horse";

/**
 * A password strategy whose records are what `record` makes of the password, matched whole.
 * @param {(password: string) => unknown} record
 */
function strategyOf(record) {
  return {
    hashPassword: async (password) => record(password),
    verifyPassword: async (password, stored) => JSON.stringify(stored) === JSON.stringify(record(password))
  };
}

/**
 * Registers, signs in, changes the password and signs in with the new one, then confirms a registration that waited
 * for its email and signs in with it: every place the database backend keeps a password record.
 * @param {import("node:test").TestContext} t
 * @param {ReturnType<typeof strategyOf>} passwordStrategy
 */
async function exercisePasswordRecords(t, passwordStrategy) {
  const { backend } = await openSqliteLocalAuth(t);
  const options = (env) => ({ ...localServiceOptions({ env }), passwordStrategy, backend });

  const direct = createLocalAuthService(options());
  await direct.register({ email: EMAIL, password: PASSWORD });
  const signedIn = await direct.login({ email: EMAIL, password: PASSWORD });
  assert.equal(signedIn.actor.email, EMAIL);
  await direct.changePassword({ cookies: sessionCookies(signedIn.session) }, { currentPassword: PASSWORD, newPassword: "a new password" });
  assert.equal((await direct.login({ email: EMAIL, password: "a new password" })).actor.email, EMAIL);
  await assert.rejects(direct.login({ email: EMAIL, password: PASSWORD }), /Invalid email or password/u);

  // A registration waiting for its email keeps the record too, until its link creates the account.
  const confirming = createLocalAuthService(options({ AUTH_LOCAL_EMAIL_CONFIRMATION: "" }));
  const waiting = await confirming.register({ email: "grace@example.com", password: PASSWORD });
  const token = new URL(waiting.confirmationUrl).searchParams.get("confirmation_token");
  await confirming.confirmRegistration({ token, password: PASSWORD });
  assert.equal((await confirming.login({ email: "grace@example.com", password: PASSWORD })).actor.email, "grace@example.com");
  return backend;
}

test("the database backend keeps a custom strategy's password record that is a string with colons", async (t) => {
  // A PHC-style string, as bcrypt or argon2 libraries answer.
  const backend = await exercisePasswordRecords(t, strategyOf((password) => `$custom$v=1:${Buffer.from(password).toString("hex")}`));
  const user = await backend.withRecords((records) => records.users.findByEmail(EMAIL));
  assert.equal(user.password, `$custom$v=1:${Buffer.from("a new password").toString("hex")}`);
});

test("the database backend keeps a custom strategy's password record that is an object of its own shape", async (t) => {
  const record = (password) => ({ algorithm: "argon2id", params: { memory: 65536, passes: 3 }, hash: Buffer.from(password).toString("hex") });
  const backend = await exercisePasswordRecords(t, strategyOf(record));
  const user = await backend.withRecords((records) => records.users.findByEmail(EMAIL));
  assert.deepEqual(user.password, record("a new password"));
});

test("scrypt records stay in their four columns, as rows stored before custom records are read", async (t) => {
  const { backend, knex } = await openSqliteLocalAuth(t);
  const service = createLocalAuthService({ ...localServiceOptions(), backend });
  await service.register({ email: EMAIL, password: PASSWORD });

  const [row] = await knex(LOCAL_AUTH_DB_TABLES.users).where({ email: EMAIL }).select();
  assert.equal(row.password_algorithm, "scrypt");
  assert.equal(row.password_version, "v1");
  assert.match(row.password_salt, /^[\w-]+$/u);
  assert.match(row.password_hash, /^[\w-]+$/u);
  assert.equal((await service.login({ email: EMAIL, password: PASSWORD })).actor.email, EMAIL);
});

test("a custom password record too long for its column is refused, naming the limit", async (t) => {
  const { backend, knex } = await openSqliteLocalAuth(t);
  const service = createLocalAuthService({
    ...localServiceOptions(),
    passwordStrategy: strategyOf(() => "x".repeat(600)),
    backend
  });

  await assert.rejects(service.register({ email: EMAIL, password: PASSWORD }), /at most 512 characters/u);
  assert.equal((await knex(LOCAL_AUTH_DB_TABLES.users).select()).length, 0);
});
