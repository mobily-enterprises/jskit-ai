import assert from "node:assert/strict";
import test from "node:test";
import {
  assertAppEnvironment,
  assertDevelopmentOnlySettings,
  deliverMessage,
  logSideEffect,
  markStagingEmail
} from "./appEnvironment.js";
// The reader through its module, so this file loads, and each test fails on its own, where the reader is missing.
import * as sharedAppEnvironment from "../../shared/support/appEnvironment.js";

const STAGING = Object.freeze({ APP_ENV: "staging", NODE_ENV: "production" });

function recordingLogger() {
  const lines = [];
  const record = (level) => (details, message) => lines.push({ level, details, message });
  return { lines, debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") };
}

/** Sends one email the way local auth or the accounts hub would, recording where each one went. */
async function sendEmail(env, to = "ada@example.com") {
  const logger = recordingLogger();
  const sent = [];
  const delivery = await deliverMessage({
    env,
    logger,
    channel: "email",
    to,
    summary: `the password reset email to ${to}`,
    details: { link: "https://app.example/reset" },
    send: async (recipient, routing) => {
      sent.push({ recipient, ...routing });
      return "message-1";
    }
  });
  return { delivery, sent, lines: logger.lines };
}

test("a development-only setting stops a staging or production server, saying what to do", () => {
  assert.throws(() => assertDevelopmentOnlySettings({ ...STAGING, DEV_OUTPUT: "log" }, ["DEV_OUTPUT", "OTHER"]), {
    message: "DEV_OUTPUT is for development only and APP_ENV is staging. Remove it from the staging environment."
  });
  assert.throws(() => assertDevelopmentOnlySettings({ APP_ENV: "production", A: "1", B: "2" }, ["A", "B"]),
    { message: /^A, B are for development only and APP_ENV is production\. Remove them from the production/u });
  assert.doesNotThrow(() => assertDevelopmentOnlySettings({ ...STAGING, DEV_OUTPUT: " " }, ["DEV_OUTPUT"]));
  assert.doesNotThrow(() => assertDevelopmentOnlySettings({ APP_ENV: "development", DEV_OUTPUT: "log" }, ["DEV_OUTPUT"]));
  assert.doesNotThrow(() => assertDevelopmentOnlySettings(
    { APP_ENV: "test", NODE_ENV: "production", DEV_OUTPUT: "log" }, ["DEV_OUTPUT"]), "NODE_ENV decides nothing");
  assert.throws(() => assertDevelopmentOnlySettings({ DEV_OUTPUT: "log" }, ["DEV_OUTPUT"]), { message: /^APP_ENV is not set/u });
});

test("staging sends an email meant for someone else only to STAGING_EMAIL_TO, logging who it was for", async () => {
  const { delivery, sent, lines } = await sendEmail({ ...STAGING, STAGING_EMAIL_TO: "qa@example.com" });
  assert.deepEqual(sent, [{ recipient: "qa@example.com", originalTo: "ada@example.com" }], "never to ada");
  assert.deepEqual(delivery, { sent: true, to: "qa@example.com", originalTo: "ada@example.com", result: "message-1" });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].message,
    "Staging: the password reset email to *@example.com was sent to *@example.com (STAGING_EMAIL_TO) instead.",
    "staging's log names each address by its domain alone");
  assert.deepEqual(lines[0].details, {
    appEnv: "staging", kind: "email", to: "*@example.com", originalTo: "*@example.com", link: "https://app.example/reset"
  });
});

test("staging without STAGING_EMAIL_TO logs the email and sends nothing; SMS follows STAGING_SMS_TO alone", async () => {
  const { delivery, sent, lines } = await sendEmail({ ...STAGING, STAGING_SMS_TO: "+61400000000" });
  assert.deepEqual(sent, []);
  assert.deepEqual(delivery, { sent: false });
  assert.equal(lines[0].message,
    "Staging: the password reset email to *@example.com was logged, not sent: STAGING_EMAIL_TO is not set.");
  assert.deepEqual(lines[0].details, { appEnv: "staging", kind: "email", to: "*@example.com", link: "https://app.example/reset" });

  const texts = [];
  const smsLogger = recordingLogger();
  const sms = await deliverMessage({
    env: { ...STAGING, STAGING_EMAIL_TO: "qa@example.com", STAGING_SMS_TO: "+61400000000" },
    logger: smsLogger,
    channel: "sms",
    to: "+61411111111",
    summary: "the sign-in code to +61411111111",
    send: async (recipient, routing) => texts.push({ recipient, ...routing })
  });
  assert.deepEqual(texts, [{ recipient: "+61400000000", originalTo: "+61411111111" }]);
  assert.equal(sms.to, "+61400000000");
  assert.equal(smsLogger.lines[0].message, "Staging: the sign-in code to *11 was sent to +61400000000 (STAGING_SMS_TO) instead.");
  assert.equal(smsLogger.lines[0].details.originalTo, "*11", "a phone number by its last two digits");
});

test("development and test log every email; production sends it to its recipient", async () => {
  for (const APP_ENV of ["development", "test"]) {
    const { delivery, sent, lines } = await sendEmail({ APP_ENV, STAGING_EMAIL_TO: "qa@example.com" });
    assert.deepEqual(sent, [], APP_ENV);
    assert.deepEqual(delivery, { sent: false });
    const label = APP_ENV === "test" ? "Test" : "Development";
    assert.equal(lines[0].message, `${label}: the password reset email to ada@example.com was logged, not sent.`,
      "development and test name the address in full");
  }
  const { delivery, sent, lines } = await sendEmail({ APP_ENV: "production", NODE_ENV: "production", STAGING_EMAIL_TO: "qa@example.com" });
  assert.deepEqual(sent, [{ recipient: "ada@example.com", originalTo: "" }]);
  assert.equal(delivery.result, "message-1");
  assert.deepEqual(lines, []);
  await assert.rejects(sendEmail({}), { message: /^APP_ENV is not set/u });
  await assert.rejects(deliverMessage({ env: STAGING, channel: "push", send: async () => {} }), {
    name: "TypeError", message: "deliverMessage sends email or sms, not push."
  });
});

test("a staging server real people use sends each email and SMS to the person it was for, unmarked, and logs it", async () => {
  const REAL_PEOPLE = { ...STAGING, STAGING_REACHES_REAL_PEOPLE: "true" };
  for (const env of [REAL_PEOPLE, { ...REAL_PEOPLE, STAGING_EMAIL_TO: "qa@example.com", STAGING_SMS_TO: "+61400000000" }]) {
    const { delivery, sent, lines } = await sendEmail(env);
    assert.deepEqual(sent, [{ recipient: "ada@example.com", originalTo: "" }], "to ada, never to a test address");
    assert.deepEqual(delivery, { sent: true, to: "ada@example.com", originalTo: "", result: "message-1" });
    assert.equal(lines.length, 1);
    assert.equal(lines[0].message, "Staging: the password reset email to *@example.com was sent to *@example.com, " +
      "since real people use this staging (STAGING_REACHES_REAL_PEOPLE).");
    assert.deepEqual(lines[0].details, {
      appEnv: "staging", kind: "email", to: "*@example.com", stagingReachesRealPeople: true, link: "https://app.example/reset"
    });
  }
  const texts = [];
  const sms = await deliverMessage({
    env: { ...REAL_PEOPLE, STAGING_SMS_TO: "+61400000000" },
    logger: recordingLogger(),
    channel: "sms",
    to: "+61411111111",
    summary: "the sign-in code to +61411111111",
    send: async (recipient, routing) => texts.push({ recipient, ...routing })
  });
  assert.deepEqual(texts, [{ recipient: "+61411111111", originalTo: "" }]);
  assert.equal(sms.to, "+61411111111");
  // The email it sends is the one the application wrote: nothing marks it as staging's.
  const email = { subject: "Reset", text: "Follow the link." };
  assert.equal(markStagingEmail(email, (await sendEmail(REAL_PEOPLE)).delivery.originalTo), email);
});

test("STAGING_REACHES_REAL_PEOPLE is true only in staging and only as true; anything else throws, naming the fix", () => {
  assert.equal(sharedAppEnvironment.stagingReachesRealPeople({ ...STAGING, STAGING_REACHES_REAL_PEOPLE: "true" }), true);
  assert.equal(sharedAppEnvironment.stagingReachesRealPeople({ ...STAGING, STAGING_REACHES_REAL_PEOPLE: " true " }), true);
  assert.equal(sharedAppEnvironment.stagingReachesRealPeople(STAGING), false);
  assert.equal(sharedAppEnvironment.stagingReachesRealPeople({ ...STAGING, STAGING_REACHES_REAL_PEOPLE: " " }), false, "empty is unset");
  for (const APP_ENV of ["production", "development", "test"]) {
    assert.throws(() => sharedAppEnvironment.stagingReachesRealPeople({ APP_ENV, STAGING_REACHES_REAL_PEOPLE: "true" }), {
      message: `STAGING_REACHES_REAL_PEOPLE is set and APP_ENV is ${APP_ENV}. It says real people use a staging ` +
        `server, so only APP_ENV=staging takes it: remove STAGING_REACHES_REAL_PEOPLE from the ${APP_ENV} environment.`
    });
  }
  for (const value of ["yes", "1", "TRUE", "false"]) {
    assert.throws(() => sharedAppEnvironment.stagingReachesRealPeople({ ...STAGING, STAGING_REACHES_REAL_PEOPLE: value }), {
      message: `STAGING_REACHES_REAL_PEOPLE is "${value}". Set it to true when real people use this staging server, ` +
        "or leave it unset."
    });
  }
  assert.throws(() => sharedAppEnvironment.stagingReachesRealPeople({ STAGING_REACHES_REAL_PEOPLE: "true" }), { message: /^APP_ENV is not set/u });
});

// `jskit browser tests` sets it on each server it starts, beside APP_ENV=test: every test of one Playwright worker
// reaches that server from the same address, so it is many people at one address.
test("JSKIT_BROWSER_TEST_SERVER is 1 only on a test server; anything else stops startup, naming the fix", () => {
  const TEST = Object.freeze({ APP_ENV: "test" });
  assert.equal(sharedAppEnvironment.browserTestServer({ ...TEST, JSKIT_BROWSER_TEST_SERVER: "1" }), true);
  assert.equal(sharedAppEnvironment.browserTestServer({ ...TEST, JSKIT_BROWSER_TEST_SERVER: " 1 " }), true);
  assert.equal(sharedAppEnvironment.browserTestServer(TEST), false);
  assert.equal(sharedAppEnvironment.browserTestServer({ ...TEST, JSKIT_BROWSER_TEST_SERVER: " " }), false, "empty is unset");
  for (const env of [{ APP_ENV: "development" }, STAGING, { APP_ENV: "production", NODE_ENV: "production" }]) {
    assert.throws(() => sharedAppEnvironment.browserTestServer({ ...env, JSKIT_BROWSER_TEST_SERVER: "1" }), {
      message: `JSKIT_BROWSER_TEST_SERVER is set and APP_ENV is ${env.APP_ENV}. It says every client of this server ` +
        "shares one address, so the server counts no per-address rate limit; only the servers `jskit browser tests` " +
        `starts take it, with APP_ENV=test: remove JSKIT_BROWSER_TEST_SERVER from the ${env.APP_ENV} environment.`
    });
    assert.throws(() => assertAppEnvironment({ ...env, JSKIT_BROWSER_TEST_SERVER: "1" }), {
      message: /^JSKIT_BROWSER_TEST_SERVER is set and APP_ENV is /u
    }, "a server with it refuses to start");
  }
  for (const value of ["true", "yes", "0"]) {
    assert.throws(() => sharedAppEnvironment.browserTestServer({ ...TEST, JSKIT_BROWSER_TEST_SERVER: value }), {
      message: `JSKIT_BROWSER_TEST_SERVER is "${value}". Only \`jskit browser tests\` sets it, to 1; leave it unset.`
    });
  }
  assert.doesNotThrow(() => assertAppEnvironment({ ...TEST, JSKIT_BROWSER_TEST_SERVER: "1" }));
});

test("an email staging redirected shows who it was for in its text, its HTML and a header", () => {
  const email = { subject: "Reset", text: "Follow the link.", html: "<html><body class=\"m\"><p>Follow</p></body></html>" };
  assert.equal(markStagingEmail(email, ""), email, "a real email is unchanged");
  const marked = markStagingEmail({ ...email, headers: { "X-Other": "1" } }, "ada@example.com");
  assert.equal(marked.text, "Staging: this email was for ada@example.com.\n\nFollow the link.");
  assert.equal(marked.html, "<html><body class=\"m\"><p>Staging: this email was for ada@example.com.</p><p>Follow</p></body></html>");
  assert.deepEqual(marked.headers, { "X-Other": "1", "X-Staging-Original-To": "ada@example.com" });
  assert.equal(markStagingEmail({ html: "<p>Hi</p>" }, "<x>@example.com").html,
    "<p>Staging: this email was for &#60;x&#62;@example.com.</p><p>Hi</p>");
});

test("a logged side effect names the environment, and staging says only production acts for real", () => {
  const logger = recordingLogger();
  logSideEffect(logger, "staging", { kind: "push notification", summary: "the reminder to device 4", details: { device: 4 } });
  logSideEffect(logger, "test", { kind: "connector operation", summary: "the stripe charge request" });
  assert.deepEqual(logger.lines.map(({ message }) => message), [
    "Staging: the reminder to device 4 was logged, not sent: only production acts for real.",
    "Test: the stripe charge request was logged, not sent."
  ]);
  assert.deepEqual(logger.lines[0].details, { appEnv: "staging", kind: "push notification", device: 4 });
});
