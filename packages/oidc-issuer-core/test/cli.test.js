import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { USAGE, runOidcIssuerCli } from "../src/server/cli.js";
import { createAccount, createBrowser } from "./support/browser.js";
import { REGISTRATION_TOKEN, OWNER_EMAIL, startHub } from "./support/hub.js";

const HUB_SECRET = "a-test-hub-secret-that-is-long-enough-0123456789";
let hub;
let folder;

before(async () => {
  hub = await startHub();
  folder = await mkdtemp(path.join(os.tmpdir(), "oidc-issuer-cli-"));
  await createAccount(createBrowser(), hub.url, { email: "taken@example.test", password: "someone else entirely" });
});

after(async () => {
  await hub?.stop();
  if (folder) await rm(folder, { recursive: true, force: true });
});

/** Runs the command on the test hub's database, keeping what it printed. */
async function run(argv) {
  const printed = { log: [], error: [], dotEnvLoads: 0 };
  const code = await runOidcIssuerCli(argv, {
    env: { APP_ENV: "test", APP_PUBLIC_URL: hub.url, OIDC_HUB_SECRET: HUB_SECRET, OIDC_HUB_REGISTRATION_TOKEN: REGISTRATION_TOKEN, OIDC_HUB_OWNER_EMAIL: OWNER_EMAIL },
    cwd: folder,
    loadDotEnv: () => {
      printed.dotEnvLoads += 1;
    },
    withKnex: (work) => work(hub.knex),
    log: (line) => printed.log.push(line),
    error: (line) => printed.error.push(line)
  });
  return { code, ...printed };
}

test("an unknown command, or none, prints the usage and exits 1", async () => {
  for (const argv of [[], ["keys"], ["keys", "forget"], ["export-accounts"]]) {
    const result = await run(argv);
    assert.deepEqual([result.code, result.error, result.log], [1, [USAGE], []], argv.join(" "));
  }
});

test("import-accounts without --in, or naming a missing file, exits 1 and names the flag", async () => {
  for (const argv of [["import-accounts"], ["import-accounts", "--in"], ["import-accounts", "--in", "missing.jsonl", "--apply"]]) {
    const result = await run(argv);
    assert.deepEqual([result.code, result.error, result.log], [1, ["Name the exported accounts file with --in <file>."], []], argv.join(" "));
  }
});

test("import-accounts reads the file from the hub's folder, exits 2 on a conflict and 0 once nothing conflicts", async () => {
  const line = (id, email) => JSON.stringify({ id, email, password_algorithm: "scrypt", password_version: "1", password_salt: "salt", password_hash: "hash" });
  await writeFile(path.join(folder, "clash.jsonl"), [line("usr_cliClash000000000000", "taken@example.test"), line("usr_cliAda00000000000000", "cli-ada@example.test")].join("\n"));
  await writeFile(path.join(folder, "clean.jsonl"), line("usr_cliGrace000000000000", "cli-grace@example.test"));

  const dryRun = await run(["import-accounts", "--in", "clash.jsonl"]);
  assert.equal(dryRun.code, 2);
  assert.equal(dryRun.log[0].split("\n")[0], "Would import 1 accounts, skip 0 already present, refuse 1 conflicts.");
  assert.equal(await hub.knex("oidc_issuer_accounts").where({ email: "cli-ada@example.test" }).first(), undefined, "a dry run writes nothing");

  const applied = await run(["import-accounts", "--in", "clash.jsonl", "--apply"]);
  assert.equal(applied.code, 2, "a conflict exits 2 even when the rest is imported");
  assert.ok(await hub.knex("oidc_issuer_accounts").where({ id: "usr_cliAda00000000000000" }).first());

  const clean = await run(["import-accounts", "--apply", "--in", "clean.jsonl"]);
  assert.deepEqual([clean.code, clean.error], [0, []]);
  assert.ok(await hub.knex("oidc_issuer_accounts").where({ id: "usr_cliGrace000000000000" }).first());
});

test("keys rotate makes a new active key, keeps the old one retiring, and says so", async () => {
  const [previous] = await hub.knex("oidc_issuer_signing_keys").where({ state: "active" });
  const result = await run(["keys", "rotate"]);
  assert.equal(result.code, 0);
  assert.equal(result.dotEnvLoads, 1, "the hub folder's .env is read first");
  const rows = Object.fromEntries((await hub.knex("oidc_issuer_signing_keys")).map((row) => [row.kid, row.state]));
  const [newKid] = Object.entries(rows).find(([, state]) => state === "active");
  assert.notEqual(newKid, previous.kid);
  assert.equal(rows[previous.kid], "retiring");
  assert.deepEqual(result.log, [`New signing key ${newKid} is active. The previous key keeps verifying for two hours. Every running hub serves the new key from its next protocol request.`]);
});
