import assert from "node:assert/strict";
import test from "node:test";
import { resolveSupabaseConfig } from "../src/server/lib/config.js";
import { createSupabaseAccountFlows } from "../src/server/lib/accountFlows.js";

// Signing in with a password and registering, against a stubbed Supabase client and a profile mirror that records
// what it synchronized.

const SUPABASE_USER = Object.freeze({
  id: "supabase-user-1",
  email: "ada@example.com",
  app_metadata: { provider: "email", providers: ["email"] },
  identities: [{ provider: "email" }]
});

function accountFlowsFixture({ auth = {}, settings = { passwordSignInEnabled: true, passwordSetupRequired: false } } = {}) {
  const synced = [];
  const flows = createSupabaseAccountFlows({
    config: resolveSupabaseConfig({
      config: { auth: { profileMode: "users" } },
      env: { APP_PUBLIC_URL: "http://localhost:5173", APP_ENV: "development" }
    }),
    clients: {
      ensureConfigured() {},
      createSupabaseClient: () => ({ auth })
    },
    sessions: {},
    profileMirror: {
      async syncProfileFromSupabaseUser(user, email) {
        synced.push({ user, email });
        return { id: "7", email };
      }
    },
    securityStatus: {
      async passwordSignInPolicyForUser() {
        return { ...settings };
      }
    }
  });
  return { flows, synced };
}

test("a correct password is refused as invalid credentials while the account's password sign-in is off", async () => {
  const { flows } = accountFlowsFixture({
    settings: { passwordSignInEnabled: false, passwordSetupRequired: true },
    auth: {
      async signInWithPassword() {
        return { data: { user: SUPABASE_USER, session: { access_token: "access" } }, error: null };
      }
    }
  });

  await assert.rejects(
    () => flows.login({ email: "ada@example.com", password: "correct password" }),
    (error) => {
      assert.equal(error.statusCode, 401);
      assert.equal(error.code, "auth.login.invalidCredentials");
      return true;
    }
  );
});

test("a correct password signs in while the account's password sign-in is on", async () => {
  const { flows } = accountFlowsFixture({
    auth: {
      async signInWithPassword() {
        return { data: { user: SUPABASE_USER, session: { access_token: "access" } }, error: null };
      }
    }
  });

  const result = await flows.login({ email: "ada@example.com", password: "correct password" });
  assert.equal(result.profile.id, "7");
  assert.equal(result.session.access_token, "access");
});

test("registering an email that already has an account mirrors no profile and asks for confirmation", async () => {
  // With email confirmation on, Supabase answers a sign-up for a registered email with a stand-in user that has a
  // random id and no identities, instead of an error.
  const { flows, synced } = accountFlowsFixture({
    auth: {
      async signUp() {
        return { data: { user: { id: "random-stand-in", email: "ada@example.com", identities: [] }, session: null }, error: null };
      }
    }
  });

  const result = await flows.register({ email: "ada@example.com", password: "a good password value" });

  assert.equal(result.requiresEmailConfirmation, true);
  assert.equal(result.email, "ada@example.com");
  assert.equal(result.session, null);
  assert.deepEqual(synced, [], "the stand-in user is not mirrored into an app profile");
});

test("registering a new email that waits for confirmation mirrors its profile", async () => {
  const { flows, synced } = accountFlowsFixture({
    auth: {
      async signUp() {
        return { data: { user: SUPABASE_USER, session: null }, error: null };
      }
    }
  });

  const result = await flows.register({ email: "ada@example.com", password: "a good password value" });

  assert.equal(result.requiresEmailConfirmation, true);
  assert.equal(synced.length, 1);
});

// Asking again for a confirmation email or a one-time code answers the same whether or not an account exists for the
// email, so the answer never tells who has one; only a transient Supabase failure is refused, as 503.
const SAME_ANSWER_CASES = [
  {
    flow: "resendRegisterConfirmation",
    method: "resend",
    messageCode: "auth.supabase.register.confirmationSent",
    message: "If an account exists for that email, a confirmation email has been sent."
  },
  {
    flow: "requestOtpLogin",
    method: "signInWithOtp",
    messageCode: "auth.supabase.otp.sent",
    message: "If an account exists for that email, a one-time code has been sent."
  }
];

for (const { flow, method, messageCode, message } of SAME_ANSWER_CASES) {
  test(`${flow} answers an unknown email exactly as a known one, and refuses a transient failure as 503`, async () => {
    const answers = {
      known: { data: {}, error: null },
      unknown: { data: {}, error: { status: 400, message: "User not found" } },
      transient: { data: {}, error: { status: 502, message: "Bad gateway" } }
    };
    let next = "known";
    const requests = [];
    const { flows } = accountFlowsFixture({
      auth: {
        async [method](input) {
          requests.push(input);
          if (next === "thrown") {
            throw new Error("fetch failed");
          }
          return answers[next];
        }
      }
    });
    const expected = { ok: true, message, messageCode, messageParams: {} };

    next = "known";
    assert.deepEqual(await flows[flow]({ email: "ada@example.com" }), expected);
    next = "unknown";
    assert.deepEqual(await flows[flow]({ email: "nobody@example.com" }), expected);
    assert.deepEqual(
      requests.map((input) => input.email),
      ["ada@example.com", "nobody@example.com"]
    );

    for (const failure of ["transient", "thrown"]) {
      next = failure;
      await assert.rejects(
        () => flows[flow]({ email: "ada@example.com" }),
        (error) => {
          assert.equal(error.statusCode, 503);
          assert.equal(error.code, "auth.session.unavailable");
          return true;
        },
        failure
      );
    }
  });
}

test("resendRegisterConfirmation asks Supabase to resend the sign-up email", async () => {
  const requests = [];
  const { flows } = accountFlowsFixture({
    auth: {
      async resend(input) {
        requests.push(input);
        return { data: {}, error: null };
      }
    }
  });

  await flows.resendRegisterConfirmation({ email: "ada@example.com" });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].type, "signup");
  assert.equal(requests[0].email, "ada@example.com");
});

test("requestOtpLogin never creates an account for an unknown email", async () => {
  const requests = [];
  const { flows } = accountFlowsFixture({
    auth: {
      async signInWithOtp(input) {
        requests.push(input);
        return { data: {}, error: null };
      }
    }
  });

  await flows.requestOtpLogin({ email: "nobody@example.com" });

  assert.equal(requests[0].options.shouldCreateUser, false);
});

function assertFieldCodes(error, expected) {
  assert.equal(error.statusCode, 400);
  assert.deepEqual(
    Object.fromEntries(Object.entries(error.details.fieldErrorCodes).map(([field, entry]) => [field, entry.code])),
    expected
  );
  return true;
}

test("verifyOtpLogin refuses a missing code, and a missing email when no token hash is given", async () => {
  const calls = [];
  const { flows } = accountFlowsFixture({
    auth: {
      async verifyOtp(input) {
        calls.push(input);
        return { data: {}, error: null };
      }
    }
  });

  await assert.rejects(
    () => flows.verifyOtpLogin({}),
    (error) => assertFieldCodes(error, { token: "auth.supabase.otp.codeRequired", email: "auth.validation.emailRequired" })
  );
  await assert.rejects(
    () => flows.verifyOtpLogin({ email: "ada@example.com" }),
    (error) => assertFieldCodes(error, { token: "auth.supabase.otp.codeRequired" })
  );
  await assert.rejects(
    () => flows.verifyOtpLogin({ token: "123456" }),
    (error) => assertFieldCodes(error, { email: "auth.validation.emailRequired" })
  );
  assert.deepEqual(calls, [], "Supabase is never asked to verify an incomplete code");
});

test("verifyOtpLogin verifies a code with its email, or a token hash alone, and signs in", async () => {
  const calls = [];
  const { flows, synced } = accountFlowsFixture({
    auth: {
      async verifyOtp(input) {
        calls.push(input);
        return { data: { user: SUPABASE_USER, session: { access_token: "access" } }, error: null };
      }
    }
  });

  const byCode = await flows.verifyOtpLogin({ email: "ada@example.com", token: "123456" });
  const byHash = await flows.verifyOtpLogin({ tokenHash: "hash-value" });

  assert.deepEqual(calls, [
    { email: "ada@example.com", token: "123456", type: "email" },
    { token_hash: "hash-value", type: "email" }
  ]);
  assert.equal(byCode.session.access_token, "access");
  assert.equal(byHash.profile.id, "7");
  assert.deepEqual(
    synced.map((entry) => entry.email),
    ["ada@example.com", "ada@example.com"]
  );
});

test("verifyOtpLogin refuses a wrong or expired code as auth.supabase.otp.invalid, and a transient failure as 503", async () => {
  let answer = { data: { user: null, session: null }, error: { status: 403, message: "Token has expired or is invalid" } };
  const { flows, synced } = accountFlowsFixture({
    auth: {
      async verifyOtp() {
        if (answer instanceof Error) {
          throw answer;
        }
        return answer;
      }
    }
  });

  await assert.rejects(
    () => flows.verifyOtpLogin({ email: "ada@example.com", token: "000000" }),
    (error) => {
      assert.equal(error.statusCode, 401);
      assert.equal(error.code, "auth.supabase.otp.invalid");
      return true;
    }
  );

  answer = new Error("network timeout");
  await assert.rejects(
    () => flows.verifyOtpLogin({ email: "ada@example.com", token: "000000" }),
    (error) => {
      assert.equal(error.statusCode, 503);
      assert.equal(error.code, "auth.session.unavailable");
      return true;
    }
  );
  assert.deepEqual(synced, []);
});
