import assert from "node:assert/strict";
import { confirmationCodeHash } from "../src/server/lib/registrationReferences.js";
import { sha256Base64url } from "../src/server/lib/tokens.js";

// A confirmation code: eight characters of Crockford's base32, the digits and the capitals without I, L, O and U.
const CODE_FORMAT = /^[0-9A-HJKMNP-TV-Z]{8}$/u;

const PASSWORD = "correct horse battery staple";
const codeWrong = {
  status: 400,
  code: "auth.local.register.confirmationCodeWrong",
  message: "That code isn't right. Check the email and try again."
};
const codeExpired = {
  status: 400,
  code: "auth.local.register.confirmationCodeExpired",
  message: "That code has expired. Send a new one."
};
const linkUsed = {
  status: 400,
  code: "auth.local.register.confirmationUsed",
  message: "This link has already been used. Sign in."
};
const alreadyConfirmed = {
  status: 400,
  code: "auth.local.register.alreadyConfirmed",
  message: "This email address is already confirmed. Sign in."
};
const linkExpired = {
  status: 400,
  code: "auth.local.register.confirmationExpired",
  message: "This link has expired. Send a new one."
};

/** The code of a confirmation link. */
function linkToken(confirmationUrl) {
  return new URL(confirmationUrl).searchParams.get("confirmation_token");
}

/** The words of stored text, each run of letters, digits, `-` and `_`, so a stored confirmation code would be one. */
function storedWords(stored) {
  return new Set(String(stored).split(/[^A-Za-z0-9_-]+/u));
}

/**
 * A confirmation sender that keeps each delivery it is given, newest last.
 * @returns {{ sender: import("../src/server/types.js").AuthLocalConfirmationSender, deliveries: object[], last(email: string): object }}
 */
function recordingConfirmationSender() {
  const deliveries = [];
  return {
    deliveries,
    async sender(delivery) {
      deliveries.push(delivery);
    },
    last(email) {
      return deliveries.filter((delivery) => delivery.email === email).at(-1);
    }
  };
}

/** A request from one network address, as the code's per-address limit reads it. */
function fromAddress(ip) {
  return { ip, headers: {}, cookies: {} };
}

/**
 * Confirming a registration with the 8-character code its email carries, against any backend, in development: run with
 * Date mocked through `t.mock.timers`, and a service given `recorder.sender` as its confirmation sender.
 * `storedRegistrations` answers what the backend keeps of waiting registrations, as text.
 * @param {import("node:test").TestContext} t
 * @param {import("@jskit-ai/auth-core/server/types").AuthService} service
 * @param {ReturnType<typeof recordingConfirmationSender>} recorder
 * @param {() => Promise<string>} storedRegistrations
 */
async function exerciseConfirmationCode(t, service, recorder, storedRegistrations) {
  const email = "ada@example.com";
  const registered = await service.register({ email, password: PASSWORD, displayName: "Ada" });
  const { pendingRegistration } = registered;

  // The email carries the link and an 8-character code of letters and digits; development's answer shows both, and the browser that registered
  // gets a handle of its registration that is not the email.
  const delivery = recorder.last(email);
  assert.deepEqual(Object.keys(delivery).sort(), ["code", "confirmationUrl", "email"]);
  assert.match(delivery.code, CODE_FORMAT);
  assert.equal(registered.confirmationCode, delivery.code);
  assert.equal(registered.confirmationUrl, delivery.confirmationUrl);
  assert.equal(typeof pendingRegistration, "string");
  assert.ok(pendingRegistration.length >= 40);
  assert.equal(pendingRegistration.includes(email), false);
  assert.equal(pendingRegistration.includes(Buffer.from(email).toString("base64url")), false);

  // Only hashes are kept: neither the code nor the handle.
  const stored = await storedRegistrations();
  assert.equal(storedWords(stored).has(delivery.code), false);
  assert.equal(stored.includes(confirmationCodeHash(email, delivery.code)), true);
  assert.equal(stored.includes(pendingRegistration), false);
  assert.equal(stored.includes(sha256Base64url(pendingRegistration)), true);

  // The waiting tab asks with its handle: pending. Anyone else's handle, or the handle with another email, learns
  // nothing: expired, as for an email nobody registered.
  assert.deepEqual(await service.getRegistrationStatus({ email, pendingRegistration }), { ok: true, status: "pending" });
  for (const asked of [
    { email, pendingRegistration: "not-a-handle" },
    { email: "bob@example.com", pendingRegistration },
    { email: "nobody@example.com", pendingRegistration: "not-a-handle" }
  ]) {
    assert.deepEqual(await service.getRegistrationStatus(asked), { ok: true, status: "expired" }, JSON.stringify(asked));
  }

  // The link says which email it confirms.
  assert.deepEqual(await service.inspectRegistrationConfirmation({ token: linkToken(delivery.confirmationUrl) }), {
    ok: true,
    status: "pending",
    email
  });

  // A wrong code is refused plainly, and the code needs the handle of the registration it was sent for.
  const wrongCode = delivery.code === "00000000" ? "11111111" : "00000000";
  await assert.rejects(service.confirmRegistration({ email, pendingRegistration, code: wrongCode }), codeWrong);
  await assert.rejects(service.confirmRegistration({ email, pendingRegistration: "not-a-handle", code: delivery.code }), codeExpired);

  // The right code, typed in lower case with a dash and a space as an application may show it ("7kq2- m9xd"), creates
  // the account and signs in.
  const typed = `${delivery.code.slice(0, 4)}- ${delivery.code.slice(4)}`.toLowerCase();
  const confirmed = await service.confirmRegistration({ email, pendingRegistration, code: typed });
  assert.ok(confirmed.session.access_token);
  assert.equal(confirmed.actor.email, email);
  assert.equal((await service.login({ email, password: PASSWORD })).actor.email, email);

  // Afterwards the waiting tab reads confirmed, and its link says it was used, with its email.
  assert.deepEqual(await service.getRegistrationStatus({ email, pendingRegistration }), { ok: true, status: "confirmed" });
  await assert.rejects(service.confirmRegistration({ email, pendingRegistration, code: delivery.code }), alreadyConfirmed);
  assert.deepEqual(await service.inspectRegistrationConfirmation({ token: linkToken(delivery.confirmationUrl) }), {
    ok: true,
    status: "used",
    email
  });
  await assert.rejects(service.confirmRegistration({ token: linkToken(delivery.confirmationUrl), password: PASSWORD }), linkUsed);

  // Five wrong codes kill the code: even the right one is then refused as expired, while the link still confirms.
  const bob = "bob@example.com";
  const bobRegistered = await service.register({ email: bob, password: PASSWORD });
  const bobCode = recorder.last(bob).code;
  const bobWrong = bobCode === "00000000" ? "11111111" : "00000000";
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await assert.rejects(service.confirmRegistration({ email: bob, pendingRegistration: bobRegistered.pendingRegistration, code: bobWrong }), codeWrong);
  }
  await assert.rejects(service.confirmRegistration({ email: bob, pendingRegistration: bobRegistered.pendingRegistration, code: bobWrong }), codeExpired);
  await assert.rejects(service.confirmRegistration({ email: bob, pendingRegistration: bobRegistered.pendingRegistration, code: bobCode }), codeExpired);
  assert.deepEqual(await service.getRegistrationStatus({ email: bob, pendingRegistration: bobRegistered.pendingRegistration }), {
    ok: true,
    status: "pending"
  });

  // Asking for a new code sends a new code and link, and kills the old ones; the handle stays, and the new code
  // has its five tries again.
  await service.resendRegisterConfirmation({ email: bob });
  const resent = recorder.last(bob);
  assert.notEqual(resent.confirmationUrl, recorder.deliveries.find((entry) => entry.email === bob).confirmationUrl);
  await assert.rejects(
    service.confirmRegistration({ token: linkToken(bobRegistered.confirmationUrl), password: PASSWORD }),
    linkExpired
  );
  assert.deepEqual(await service.inspectRegistrationConfirmation({ token: linkToken(bobRegistered.confirmationUrl) }), {
    ok: true,
    status: "expired",
    email: bob
  });
  if (resent.code !== bobCode) {
    await assert.rejects(service.confirmRegistration({ email: bob, pendingRegistration: bobRegistered.pendingRegistration, code: bobCode }), codeWrong);
  }
  assert.equal(
    (await service.confirmRegistration({ email: bob, pendingRegistration: bobRegistered.pendingRegistration, code: resent.code })).actor.email,
    bob
  );

  // A registration's code and handle expire with it, and an unknown link reads as expired, with no email.
  const late = "late@example.com";
  const lateRegistered = await service.register({ email: late, password: PASSWORD });
  t.mock.timers.tick(24 * 60 * 60 * 1000 + 1000);
  await assert.rejects(
    service.confirmRegistration({ email: late, pendingRegistration: lateRegistered.pendingRegistration, code: lateRegistered.confirmationCode }),
    codeExpired
  );
  await assert.rejects(service.confirmRegistration({ token: linkToken(lateRegistered.confirmationUrl), password: PASSWORD }), linkExpired);
  assert.deepEqual(await service.getRegistrationStatus({ email: late, pendingRegistration: lateRegistered.pendingRegistration }), {
    ok: true,
    status: "expired"
  });
  assert.deepEqual(await service.inspectRegistrationConfirmation({ token: "unknown-token" }), { ok: true, status: "expired" });
  await assert.rejects(service.confirmRegistration({ token: "unknown-token", password: PASSWORD }), linkExpired);
}

/**
 * Codes tried from one network address are limited, whatever registration they are for and whether they are right:
 * guesses for unknown registrations, wrong codes and a right code for real ones all count, the eleventh in a quarter
 * of an hour is refused unchecked, another address still confirms, and once the quarter of an hour has passed the
 * address confirms again. Run with Date mocked through `t.mock.timers`.
 * @param {import("node:test").TestContext} t
 * @param {import("@jskit-ai/auth-core/server/types").AuthService} service
 */
async function exerciseConfirmationCodeAddressLimit(t, service) {
  const crowded = fromAddress("203.0.113.7");
  const register = (email) => service.register({ email, password: PASSWORD });
  const ada = await register("ada@example.com");
  const bob = await register("bob@example.com");
  const carol = await register("carol@example.com");
  const dan = await register("dan@example.com");
  const confirm = (email, registered, code, request) =>
    service.confirmRegistration({ email, pendingRegistration: registered.pendingRegistration, code }, request);

  // Ten codes: four wrong ones for Bob's real registration, one right one for Carol's, five guesses for nothing.
  const bobWrong = bob.confirmationCode === "00000000" ? "11111111" : "00000000";
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await assert.rejects(confirm("bob@example.com", bob, bobWrong, crowded), codeWrong);
  }
  assert.equal((await confirm("carol@example.com", carol, carol.confirmationCode, crowded)).actor.email, "carol@example.com");
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    await assert.rejects(
      service.confirmRegistration({ email: `guess${attempt}@example.com`, pendingRegistration: "guessed", code: "123456" }, crowded),
      codeExpired
    );
  }

  await assert.rejects(confirm("ada@example.com", ada, ada.confirmationCode, crowded), (error) => {
    assert.equal(error.status, 429);
    assert.equal(error.code, "auth.local.register.confirmationCodeRateLimited");
    assert.match(error.message, /^Too many codes were tried from this network\. Try again in \d+ minutes?\.$/u);
    assert.ok(Number(error.headers["retry-after"]) > 0);
    return true;
  });
  const elsewhere = await confirm("dan@example.com", dan, dan.confirmationCode, fromAddress("198.51.100.4"));
  assert.equal(elsewhere.actor.email, "dan@example.com", "another address still confirms");

  t.mock.timers.tick(15 * 60 * 1000 + 1000);
  const later = await confirm("ada@example.com", ada, ada.confirmationCode, crowded);
  assert.equal(later.actor.email, "ada@example.com", "a quarter of an hour later the address confirms again");
}

export { exerciseConfirmationCode, exerciseConfirmationCodeAddressLimit, recordingConfirmationSender };
