import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import createKnex from "knex";
import { hashPassword, verifyPassword } from "@jskit-ai/auth-provider-local-core/server/lib/index";
import { testEnvironment } from "../../../tooling/test-support/testEnvironment.mjs";
import { adoptOidcAccounts, exportLocalAccounts } from "../src/server/lib/localAccounts.js";

const execFileAsync = promisify(execFile);

// The tables the commands read and write belong to users-core (users) and auth-provider-local-db-core
// (auth_local_users): the tests run those packages' own migrations, as an app's db:migrate does, so a column either
// owner renames or a constraint it adds reaches these tests.
const OWNER_MIGRATION_DIRECTORIES = Object.freeze(["users-core", "auth-provider-local-db-core"]
  .map((owner) => path.resolve(import.meta.dirname, "..", "..", owner, "migrations")));

async function migrateOwners(knex) {
  await knex.migrate.latest({ directory: [...OWNER_MIGRATION_DIRECTORIES], loadExtensions: [".cjs"], sortDirsSeparately: true });
}

function usersRow(authProvider, sid, email, displayName) {
  return { auth_provider: authProvider, auth_provider_user_sid: sid, email, username: `${authProvider}-${sid}`, display_name: displayName };
}

async function fixtureApp(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "jskit-oidc-accounts-"));
  const knex = createKnex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
  t.after(async () => {
    await knex.destroy();
    await rm(dir, { recursive: true, force: true });
  });
  await migrateOwners(knex);
  const now = new Date();
  const accounts = [
    { id: "usr_ada", email: "ada@example.test", name: "Ada", password: "correct horse battery", disabled: false },
    { id: "usr_bob", email: "bob@example.test", name: "Bob", password: "another long secret", disabled: true }
  ];
  for (const account of accounts) {
    const password = await hashPassword(account.password);
    await knex("auth_local_users").insert({
      id: account.id,
      email: account.email,
      display_name: `${account.name} (local)`,
      password_algorithm: password.algorithm,
      password_version: password.version,
      password_salt: password.salt,
      password_hash: password.hash,
      disabled: account.disabled,
      created_at: now,
      updated_at: now
    });
    await knex("users").insert(usersRow("local", account.id, account.email, account.name));
  }
  return { dir, knex, accounts };
}

test("export writes owner-only JSON Lines with unchanged scrypt fields and refuses to overwrite", async (t) => {
  const { dir, knex, accounts } = await fixtureApp(t);
  const out = path.join(dir, "accounts.jsonl");
  assert.deepEqual(await exportLocalAccounts({ knex, out }), { exported: 2 });
  assert.equal((await stat(out)).mode & 0o777, 0o600);
  const lines = (await readFile(out, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => [line.id, line.email, line.display_name, line.disabled]), [
    ["usr_ada", "ada@example.test", "Ada", false],
    ["usr_bob", "bob@example.test", "Bob", true]
  ]);
  const ada = lines[0];
  assert.deepEqual(Object.keys(ada).sort(), [
    "disabled", "display_name", "email", "id", "password_algorithm", "password_hash", "password_salt", "password_version"
  ]);
  const record = { algorithm: ada.password_algorithm, version: ada.password_version, salt: ada.password_salt, hash: ada.password_hash };
  assert.equal(await verifyPassword(accounts[0].password, record), true, "the exported hash still verifies");
  await assert.rejects(exportLocalAccounts({ knex, out }), /already exists/u);
});

test("adopt is a dry run until --apply and keeps every subject id", async (t) => {
  const { dir, knex } = await fixtureApp(t);
  const file = path.join(dir, "accounts.jsonl");
  await exportLocalAccounts({ knex, out: file });
  await writeFile(file, `${await readFile(file, "utf8")}${JSON.stringify({ id: "usr_gone" })}\n`);

  assert.deepEqual(await adoptOidcAccounts({ knex, file }), { adopt: 2, alreadyAdopted: 0, notFound: 1, conflicts: 0 });
  assert.deepEqual((await knex("users").pluck("auth_provider")), ["local", "local"], "dry run changes nothing");

  assert.deepEqual(await adoptOidcAccounts({ knex, file, apply: true }), { adopt: 2, alreadyAdopted: 0, notFound: 1, conflicts: 0 });
  assert.deepEqual(await knex("users").orderBy("id").select("auth_provider", "auth_provider_user_sid"), [
    { auth_provider: "oidc", auth_provider_user_sid: "usr_ada" },
    { auth_provider: "oidc", auth_provider_user_sid: "usr_bob" }
  ]);
  assert.deepEqual(await adoptOidcAccounts({ knex, file, apply: true }), { adopt: 0, alreadyAdopted: 2, notFound: 1, conflicts: 0 });
});

test("adopt leaves an account alone when the app already has an oidc row for it", async (t) => {
  const { dir, knex } = await fixtureApp(t);
  const file = path.join(dir, "accounts.jsonl");
  await exportLocalAccounts({ knex, out: file });
  await knex("users").insert(usersRow("oidc", "usr_ada", "ada+hub@example.test", "Ada"));
  assert.deepEqual(await adoptOidcAccounts({ knex, file, apply: true }), { adopt: 1, alreadyAdopted: 0, notFound: 0, conflicts: 1 });
  assert.equal((await knex("users").where({ auth_provider_user_sid: "usr_ada", auth_provider: "local" }).first()).email, "ada@example.test");
});

test("adopt reads and moves thousands of accounts in a bounded number of queries", async (t) => {
  const { dir, knex } = await fixtureApp(t);
  const file = path.join(dir, "accounts.jsonl");
  await exportLocalAccounts({ knex, out: file });
  const gone = Array.from({ length: 2998 }, (_, index) => `${JSON.stringify({ id: `usr_gone_${index}` })}\n`).join("");
  await writeFile(file, `${await readFile(file, "utf8")}${gone}`);
  let queries = 0;
  const count = () => { queries += 1; };
  knex.on("query", count);
  t.after(() => knex.off("query", count));

  assert.deepEqual(await adoptOidcAccounts({ knex, file, apply: true }), { adopt: 2, alreadyAdopted: 0, notFound: 2998, conflicts: 0 });
  assert.ok(queries <= 20, `${queries} queries for 3000 accounts`);
  assert.deepEqual(await knex("users").orderBy("id").pluck("auth_provider"), ["oidc", "oidc"]);
});

test("the command reads the app's knexfile and prints only counts", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "jskit-oidc-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const database = path.join(dir, "app.sqlite");
  await writeFile(path.join(dir, "knexfile.js"),
    `export default ${JSON.stringify({ client: "better-sqlite3", connection: { filename: database }, useNullAsDefault: true })};\n`);
  const knex = createKnex({ client: "better-sqlite3", connection: { filename: database }, useNullAsDefault: true });
  await migrateOwners(knex);
  const password = await hashPassword("correct horse battery");
  const stamp = new Date();
  await knex("auth_local_users").insert({ id: "usr_ada", email: "ada@example.test", display_name: "Ada", disabled: false,
    password_algorithm: password.algorithm, password_version: password.version, password_salt: password.salt, password_hash: password.hash,
    created_at: stamp, updated_at: stamp });
  await knex("users").insert(usersRow("local", "usr_ada", "ada@example.test", "Ada"));
  await knex.destroy();

  const bin = path.resolve(import.meta.dirname, "../bin/jskit-oidc-sign-in.js");
  const runWith = (env, ...args) => execFileAsync(process.execPath, [bin, ...args], { cwd: dir, env: testEnvironment(env) });
  const run = (...args) => runWith({}, ...args);
  const exported = await run("export-local-accounts", "--out", "accounts.jsonl");
  assert.match(exported.stdout, /^Exported 1 accounts to accounts\.jsonl\./u);
  // An --issuer other than the app's AUTH_OIDC_ISSUER is refused before anything is read; a trailing slash is the same address.
  const adopt = ["adopt-oidc", "--issuer", "https://accounts.example.test", "--in", "accounts.jsonl"];
  await assert.rejects(runWith({ AUTH_OIDC_ISSUER: "https://other.example.test" }, ...adopt), (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.stderr, "--issuer does not match AUTH_OIDC_ISSUER (https://other.example.test).\n");
    assert.equal(error.stdout, "");
    return true;
  });
  assert.equal((await runWith({ AUTH_OIDC_ISSUER: "https://accounts.example.test/" }, ...adopt)).stdout,
    "Would adopt 1 accounts, 0 already adopted, 0 not found, 0 conflicts.\n");
  const dryRun = await run("adopt-oidc", "--issuer", "https://accounts.example.test", "--in", "accounts.jsonl");
  assert.equal(dryRun.stdout, "Would adopt 1 accounts, 0 already adopted, 0 not found, 0 conflicts.\n");
  const applied = await run("adopt-oidc", "--issuer", "https://accounts.example.test", "--in", "accounts.jsonl", "--apply");
  assert.equal(applied.stdout, "Adopted 1 accounts, 0 already adopted, 0 not found, 0 conflicts.\n");
  await assert.rejects(run("bogus"), (error) => error.code === 2 && /Usage/u.test(error.stderr));
});
