import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createAccount, createBrowser } from "./support/browser.js";
import { AccountError, createAccountStore } from "../src/server/accounts.js";
import { startHub } from "./support/hub.js";

const PASSWORD = "correct horse battery staple";
let hub;

before(async () => {
  hub = await startHub();
});

after(async () => {
  await hub?.stop();
});

async function get(browser, path) {
  const response = await browser.request(`${hub.url}${path}`);
  return { status: response.status, body: await response.json() };
}

test("creating an account signs in and sends one confirmation email", async () => {
  const browser = createBrowser();
  const created = await createAccount(browser, hub.url, { email: "Ada@Example.test", password: PASSWORD, displayName: "Ada Lovelace" });
  assert.equal(created.response.status, 200);
  assert.equal(created.body.account.email, "ada@example.test");
  assert.equal(hub.mailer.sent.at(-1).subject, "Confirm your email");
  const { body } = await get(browser, "/hub/api/session");
  assert.equal(body.account.displayName, "Ada Lovelace");
  assert.equal(body.account.emailVerified, false);

  const token = new URL(hub.mailer.lastLink()).searchParams.get("token");
  assert.equal((await browser.api(`${hub.url}/hub/api/email/confirm`, { body: { token } })).status, 200);
  const reused = await browser.api(`${hub.url}/hub/api/email/confirm`, { body: { token } });
  assert.equal(reused.status, 410, "a link works once");
  assert.equal((await get(browser, "/hub/api/session")).body.account.emailVerified, true);
});

test("the same email cannot have two accounts", async () => {
  const again = await createAccount(createBrowser(), hub.url, { email: "ada@example.test", password: PASSWORD });
  assert.equal(again.response.status, 409);
});

test("profile and password changes, with the current password checked", async () => {
  const browser = createBrowser();
  await browser.api(`${hub.url}/hub/api/sign-in`, { body: { email: "ada@example.test", password: PASSWORD } });
  const renamed = await browser.api(`${hub.url}/hub/api/account`, { method: "PATCH", body: { displayName: "Countess" } });
  assert.equal((await renamed.json()).account.displayName, "Countess");
  const wrong = await browser.api(`${hub.url}/hub/api/account/password`, { body: { currentPassword: "nope nope nope", newPassword: "a newer passphrase" } });
  assert.equal(wrong.status, 400);
  const right = await browser.api(`${hub.url}/hub/api/account/password`, { body: { currentPassword: PASSWORD, newPassword: "a newer passphrase" } });
  assert.equal(right.status, 200);
});

test("sessions are listed, can be ended one by one, or everywhere", async () => {
  // An account of the test's own, so the sessions listed are exactly the two it opens.
  const first = createBrowser();
  await createAccount(first, hub.url, { email: "sessions@example.test", password: PASSWORD });
  const second = createBrowser();
  await second.api(`${hub.url}/hub/api/sign-in`, { body: { email: "sessions@example.test", password: PASSWORD } });
  const { body } = await get(first, "/hub/api/account");
  assert.equal(body.sessions.length, 2);
  assert.equal(body.sessions.filter((session) => session.current).length, 1);
  const other = body.sessions.find((session) => !session.current);
  await first.api(`${hub.url}/hub/api/account/sessions/${other.id}`, { method: "DELETE" });
  assert.equal((await get(first, "/hub/api/account")).body.sessions.some((session) => session.id === other.id), false);

  await first.api(`${hub.url}/hub/api/account/sign-out-everywhere`, { body: {} });
  assert.equal((await get(first, "/hub/api/account")).status, 401);
  assert.equal((await get(second, "/hub/api/session")).body.account, null);
});

test("ending a session deletes only the account's own, in one statement", async () => {
  const mine = createBrowser();
  await createAccount(mine, hub.url, { email: "mary@example.test", password: PASSWORD });
  const theirs = createBrowser();
  await createAccount(theirs, hub.url, { email: "alan@example.test", password: PASSWORD });
  const [theirSession] = (await get(theirs, "/hub/api/account")).body.sessions;

  const statements = [];
  const record = ({ sql }) => statements.push(sql);
  hub.knex.on("query", record);
  try {
    assert.equal((await mine.api(`${hub.url}/hub/api/account/sessions/${theirSession.id}`, { method: "DELETE" })).status, 200);
  } finally {
    hub.knex.off("query", record);
  }
  assert.equal((await get(theirs, "/hub/api/session")).body.account?.email, "alan@example.test", "the other account's session is alive");
  const byAccount = statements.filter((sql) => /oidc_issuer_models/u.test(sql) && /account_id/u.test(sql));
  assert.equal(byAccount.length, 1, byAccount.join("\n"));
  assert.match(byAccount[0], /^delete/iu);
});

test("two sign-ups with one email at once make one account and one email_taken refusal", async () => {
  const store = createAccountStore({ knex: hub.knex, now: () => new Date() });
  const results = await Promise.allSettled([
    store.create({ email: "twin@example.test" }),
    store.create({ email: "twin@example.test" })
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const [refused] = results.filter((result) => result.status === "rejected");
  assert.ok(refused.reason instanceof AccountError, String(refused.reason));
  assert.equal(refused.reason.code, "email_taken");
  assert.equal(refused.reason.status, 409);
});

test("an expired or unknown interaction explains itself in one sentence", async () => {
  const { status, body } = await get(createBrowser(), "/hub/interaction/unknown-uid/details");
  assert.equal(status, 404);
  assert.equal(body.message, "This sign-in has expired. Go back to the app and try again.");
});
