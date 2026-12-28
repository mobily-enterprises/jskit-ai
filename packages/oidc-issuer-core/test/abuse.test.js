import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { createAccount, createBrowser } from "./support/browser.js";
import { createRateLimiter } from "../src/server/rateLimits.js";
import { createDatabase, startHub } from "./support/hub.js";

const EMAIL = "ada@example.test";
const PASSWORD = "correct horse battery staple";
let hub;
let clock = Date.now();

before(async () => {
  hub = await startHub({ now: () => new Date(clock) });
  await createAccount(createBrowser(), hub.url, { email: EMAIL, password: PASSWORD });
});

beforeEach(() => {
  clock += 2 * 3600 * 1000;
});

after(async () => {
  await hub?.stop();
});

function signIn(browser, password = PASSWORD) {
  return browser.api(`${hub.url}/hub/api/sign-in`, { body: { email: EMAIL, password } });
}

test("14. sign-in is limited to 10 attempts a minute per address", async () => {
  const browser = createBrowser();
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    assert.equal((await signIn(browser, "wrong password here")).status, 401, `attempt ${attempt}`);
  }
  const limited = await signIn(browser);
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).message, "Too many attempts. Wait a little and try again.");
  clock += 61 * 1000;
  assert.equal((await signIn(browser)).status, 200);
});

test("14. an IPv6 client counts by its /64 network, and an IPv4-mapped address as its IPv4 address", async () => {
  const knex = await createDatabase();
  try {
    const limiter = createRateLimiter({ knex, now: () => new Date(clock) });
    for (let host = 1; host <= 10; host += 1) {
      assert.equal(await limiter.signIn(`2001:db8::${host.toString(16)}`), true, `attempt ${host}`);
    }
    assert.equal(await limiter.signIn("2001:db8::b"), false, "the 11th address of the same /64 is refused");
    assert.equal(await limiter.signIn("2001:db8:0:1::1"), true, "another /64 counts apart");
    for (let attempt = 1; attempt <= 10; attempt += 1) await limiter.signIn("203.0.113.7");
    assert.equal(await limiter.signIn("::ffff:203.0.113.7"), false, "the IPv4-mapped address counts as its IPv4 address");
    for (let attempt = 1; attempt <= 20; attempt += 1) await limiter.email(`person${attempt}@example.test`, `2001:db8:1::${attempt.toString(16)}`);
    assert.equal(await limiter.email("person21@example.test", "2001:db8:1::ff"), false, "emails count by /64 too");
  } finally {
    await knex.destroy();
  }
});

test("maintenance removes the rate-limit windows that have ended and keeps the running ones", async () => {
  const knex = await createDatabase();
  try {
    let at = Date.parse("2026-12-01T10:00:00Z");
    const limiter = createRateLimiter({ knex, now: () => new Date(at) });
    await limiter.signIn("198.51.100.1");
    await limiter.email("ada@example.test", "198.51.100.2");
    const buckets = async () => (await knex("oidc_issuer_rate_limits").orderBy("bucket")).map((row) => row.bucket);
    assert.deepEqual(await buckets(), ["email-ip:198.51.100.2", "email:ada@example.test", "sign-in:198.51.100.1"]);

    at += 59 * 1000;
    assert.equal(await limiter.deleteExpired(), 0, "a sign-in window still running is kept");
    at += 1000;
    assert.equal(await limiter.deleteExpired(), 1, "the sign-in window ends at its 60th second");
    assert.deepEqual(await buckets(), ["email-ip:198.51.100.2", "email:ada@example.test"], "the hour-long email windows stay");
    at += 3600 * 1000;
    assert.equal(await limiter.deleteExpired(), 2);
    assert.deepEqual(await buckets(), []);
  } finally {
    await knex.destroy();
  }
});

// Every test of one Playwright worker reaches its browser test server from the same address, 127.0.0.1, as a different
// person each time: that server counts no address's attempts, and still each account's failures.
test("14. a browser test server's hub counts no address's sign-ins or emails", async () => {
  const testHub = await startHub({ env: { JSKIT_BROWSER_TEST_SERVER: "1" }, now: () => new Date(clock) });
  try {
    const people = Array.from({ length: 12 }, (_, index) => `person${index}@example.test`);
    for (const email of people) {
      const { response } = await createAccount(createBrowser(), testHub.url, { email, password: PASSWORD });
      assert.equal(response.status, 200, `${email}'s account is created from the worker's address`);
    }
    const browser = createBrowser();
    for (const email of people) {
      const response = await browser.api(`${testHub.url}/hub/api/sign-in`, { body: { email, password: PASSWORD } });
      assert.equal(response.status, 200, `${email} signs in from the worker's address`);
    }
    for (let index = 0; index < 22; index += 1) {
      const response = await browser.api(`${testHub.url}/hub/api/recovery/start`, { body: { email: `nobody${index}@example.test` } });
      assert.equal(response.status, 200, `recovery email ${index + 1} from the worker's address`);
      assert.deepEqual(await response.json(), { ok: true });
    }
  } finally {
    await testHub.stop();
  }
});

test("14. after 100 consecutive failures the right password is refused until recovery", async () => {
  await hub.knex("oidc_issuer_accounts").where({ email: EMAIL }).update({ failed_logins: 99 });
  const browser = createBrowser();
  assert.equal((await signIn(browser, "wrong password here")).status, 401, "the 100th failure");
  const locked = await signIn(browser);
  assert.equal(locked.status, 401, "the 101st attempt, with the right password");
  assert.deepEqual(await locked.json(), {
    error: "sign_in_failed",
    message: "That email and password don't match.",
    messageCode: "accounts.signIn.noMatch",
    messageParams: {}
  });

  await browser.api(`${hub.url}/hub/api/recovery/start`, { body: { email: EMAIL } });
  const token = new URL(hub.mailer.lastLink()).searchParams.get("token");
  const reset = await browser.api(`${hub.url}/hub/api/recovery/finish`, { body: { token, password: "a brand new passphrase" } });
  assert.equal(reset.status, 200);
  clock += 61 * 1000;
  assert.equal((await signIn(createBrowser(), "a brand new passphrase")).status, 200);
});

test("14. a common password is refused at registration and at change", async () => {
  const browser = createBrowser();
  const created = await createAccount(browser, hub.url, { email: "grace@example.test", password: "password123" });
  assert.equal(created.response.status, 400);
  assert.equal(created.body.message, "That password is too common. Choose one that is harder to guess.");
  await createAccount(browser, hub.url, { email: "grace@example.test", password: "an uncommon passphrase" });
  const changed = await browser.api(`${hub.url}/hub/api/account/password`, {
    body: { currentPassword: "an uncommon passphrase", newPassword: "iloveyou1" }
  });
  assert.equal(changed.status, 400);
  assert.equal((await changed.json()).error, "password_too_common");
});

test("14. recovery emails are limited to 5 an hour per address", async () => {
  const browser = createBrowser();
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    assert.equal((await browser.api(`${hub.url}/hub/api/recovery/start`, { body: { email: EMAIL } })).status, 200);
  }
  assert.equal((await browser.api(`${hub.url}/hub/api/recovery/start`, { body: { email: EMAIL } })).status, 429);
});

test("recovery answers the same for an unknown email and sends nothing", async () => {
  const before = hub.mailer.sent.length;
  const response = await createBrowser().api(`${hub.url}/hub/api/recovery/start`, { body: { email: "nobody@example.test" } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(hub.mailer.sent.length, before);
});
