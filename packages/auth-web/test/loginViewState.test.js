import assert from "node:assert/strict";
import test from "node:test";
import { ref } from "vue";
import { useLoginViewState } from "../src/client/composables/loginView/useLoginViewState.js";

// The sign-in page's state for the address `search`, with no surfaces placed.
function stateAt(t, search, options = {}) {
  const originalWindow = globalThis.window;
  globalThis.window = { location: { href: `https://example.com/auth/login${search}`, origin: "https://example.com", search } };
  t.after(() => {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  });
  return useLoginViewState({ placementContext: ref(null), ...options });
}

test("a sign-in with no usable returnTo lands where the app names, and on / when it names nothing and places no surface", (t) => {
  assert.equal(stateAt(t, "").requestedReturnTo.value, "/");
  for (const search of ["", "?returnTo=https://elsewhere.example/steal", "?returnTo=/auth/login", "?returnTo=/auth/signout"]) {
    assert.equal(stateAt(t, search, { fallbackReturnTo: "/account" }).requestedReturnTo.value, "/account", search);
  }
  assert.equal(
    stateAt(t, "?returnTo=/console/projects", { fallbackReturnTo: "/account" }).requestedReturnTo.value,
    "/console/projects"
  );
});

// An app whose web root is its public website, served beside it, and whose own screens start at its default surface.
const WEBSITE_AT_ROOT = Object.freeze({
  surfaceConfig: {
    defaultSurfaceId: "home",
    enabledSurfaceIds: ["home", "auth"],
    surfacesById: {
      home: { id: "home", enabled: true, pagesRoot: "home", routeBase: "/home" },
      auth: { id: "auth", enabled: true, pagesRoot: "auth", routeBase: "/auth" }
    }
  }
});

test("a sign-in with no usable returnTo, as after a sign-out, lands on the app's default surface, not on a website at /", (t) => {
  for (const search of ["", "?returnTo=https://elsewhere.example/steal", "?returnTo=/auth/login", "?returnTo=/auth/signout"]) {
    const state = stateAt(t, search, { placementContext: ref(WEBSITE_AT_ROOT) });
    assert.equal(state.requestedReturnTo.value, "/home", search);
  }
  assert.equal(stateAt(t, "?returnTo=/home/orders", { placementContext: ref(WEBSITE_AT_ROOT) }).requestedReturnTo.value, "/home/orders");
  assert.equal(stateAt(t, "", { placementContext: ref(WEBSITE_AT_ROOT), fallbackReturnTo: "/account" }).requestedReturnTo.value,
    "/account");
});

test("a browser the shell found signed in is shown no form, unless it opened a confirmation link or a callback", (t) => {
  assert.equal(stateAt(t, "?returnTo=/home").redirectingSignedIn.value, false);
  assert.equal(stateAt(t, "?returnTo=/home", { signedIn: true }).redirectingSignedIn.value, true);
  assert.equal(stateAt(t, "?confirmation_token=abc", { signedIn: true }).redirectingSignedIn.value, false);
  assert.equal(stateAt(t, "?code=abc&state=xyz&provider=google", { signedIn: true }).redirectingSignedIn.value, false);
});

// Local auth's capabilities, with password recovery delivered as `recovery` and emails reaching people as `emailDelivery`.
function capabilities(emailDelivery, recovery = "email") {
  return {
    authCapabilities: {
      provider: { id: "local" },
      features: {
        password: { login: true, register: true },
        passwordRecovery: { request: true, complete: true, delivery: recovery },
        emailConfirmation: true,
        emailConfirmationCode: true,
        emailDelivery
      }
    }
  };
}

const RESET_LOGGED = "This server sends no email: the password reset link is written to the app's server log.";
const STAGING_INBOX = "This is a staging server: its emails go to the staging test inbox, not to the address entered.";

test("on a server whose emails are only logged, the forgot password screen says no email is sent and where the link is", (t) => {
  for (const [emailDelivery, recovery] of [["log", "email"], ["log", "dev-log"], ["email", "dev-log"]]) {
    const state = stateAt(t, "?mode=forgot");
    state.applyCapabilities(capabilities(emailDelivery, recovery));
    assert.equal(state.isForgot.value, true);
    assert.equal(state.emailDeliveryNotice.value, RESET_LOGGED, `${emailDelivery} ${recovery}`);
    assert.equal(state.authSubtitle.value, "Enter your email address to get a password reset link.");
  }
  const staging = stateAt(t, "?mode=forgot");
  staging.applyCapabilities(capabilities("staging-redirect"));
  assert.equal(staging.emailDeliveryNotice.value, STAGING_INBOX);
  assert.equal(staging.authSubtitle.value, "We will send password reset instructions to your email.");

  const real = stateAt(t, "?mode=forgot");
  real.applyCapabilities(capabilities("email"));
  assert.equal(real.emailDeliveryNotice.value, "");
  // Development's link in the response says nothing of the log.
  const inResponse = stateAt(t, "?mode=forgot");
  inResponse.applyCapabilities(capabilities("log", "dev-response"));
  assert.equal(inResponse.emailDeliveryNotice.value, "");
});

/** The confirm email screen at `step` for sam@example.com, on a server whose emails reach people as `emailDelivery`. */
function confirmEmailScreen(t, emailDelivery, step = "code") {
  const state = stateAt(t, "");
  state.applyCapabilities(capabilities(emailDelivery));
  state.enterEmailConfirmationPendingState({ step, emailAddress: "sam@example.com", pendingRegistration: "handle-1" });
  return { title: state.authTitle.value, sentence: state.authSubtitle.value, notice: state.emailDeliveryNotice.value };
}

test("the waiting screen says in one sentence where the email went: the address typed, staging's test inbox, or the log", (t) => {
  assert.deepEqual(confirmEmailScreen(t, "email"), {
    title: "Check your email",
    sentence: "We sent a code and a link to sam@example.com.",
    notice: ""
  });
  assert.deepEqual(confirmEmailScreen(t, "staging-redirect"), {
    title: "Check your email",
    sentence: "This is a test copy: the email went to the test inbox, not to sam@example.com.",
    notice: ""
  });
  assert.deepEqual(confirmEmailScreen(t, "log"), {
    title: "Check your email",
    sentence: "This server sends no email: look in the app's server log.",
    notice: ""
  });
  assert.deepEqual(confirmEmailScreen(t, "email", "inbox"), {
    title: "Check your email",
    sentence: "Open the email we sent to sam@example.com to finish signing up.",
    notice: ""
  });
});

test("a confirmation link's page says what it needs in one sentence, whatever the delivery", (t) => {
  for (const emailDelivery of ["email", "staging-redirect", "log"]) {
    assert.deepEqual(confirmEmailScreen(t, emailDelivery, "password"), {
      title: "Confirm your email",
      sentence: "For your security, enter the password you just chose.",
      notice: ""
    }, emailDelivery);
  }
  const signIn = stateAt(t, "");
  signIn.applyCapabilities(capabilities("log"));
  assert.equal(signIn.emailDeliveryNotice.value, "");
});

// "Remember me on this device" is the person's choice: off by default, kept as `chosen`, and undone only by Forget or
// by signing in as that account with the box clear.
function rememberingStateAt(t, stored = null) {
  const values = new Map(stored ? [["auth.rememberedAccount", JSON.stringify(stored)]] : []);
  const localStorage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: (key) => values.delete(key) };
  const state = stateAt(t, "");
  globalThis.window.localStorage = localStorage;
  return { state, stored: () => JSON.parse(values.get("auth.rememberedAccount") ?? "null") };
}
const ADA = { email: "ada@example.com", displayName: "Ada", maskedEmail: "a***@example.com", lastUsedAt: "2026-12-01T10:00:00.000Z", chosen: true };

test("the remember box is off by default, and a sign-in with it ticked remembers the account as chosen", async (t) => {
  const { state, stored } = rememberingStateAt(t);
  assert.equal(state.rememberAccountOnDevice.value, false);
  state.applyRememberedAccountPreference({ email: "Ada@Example.com", displayName: "Ada", shouldRemember: false });
  assert.equal(stored(), null, "a sign-in without the tick stores nothing");
  state.applyRememberedAccountPreference({ email: "Ada@Example.com", displayName: "Ada", shouldRemember: true });
  assert.deepEqual({ ...stored(), lastUsedAt: "" }, { email: "ada@example.com", displayName: "Ada", maskedEmail: "a***@example.com", lastUsedAt: "", chosen: true });
});

test("a remembered account kept without `chosen`, as earlier releases kept every one, is not offered and is removed", async (t) => {
  const { readRememberedAccountHint } = await import("../src/client/composables/loginView/rememberedAccountStorage.js");
  const { stored } = rememberingStateAt(t, { ...ADA, chosen: undefined });
  assert.equal(readRememberedAccountHint(), null);
  assert.equal(stored(), null);
  rememberingStateAt(t, ADA);
  assert.equal(readRememberedAccountHint()?.email, "ada@example.com");
});

test("Use another account hides the remembered account for this visit and keeps it; Forget removes it and its card", async (t) => {
  const { readRememberedAccountHint } = await import("../src/client/composables/loginView/rememberedAccountStorage.js");
  const { state, stored } = rememberingStateAt(t, ADA);
  state.applyRememberedAccountHint(readRememberedAccountHint());
  assert.equal(state.showRememberedAccount.value, true);
  assert.equal(state.rememberAccountOnDevice.value, true, "an account the person chose to remember keeps the box ticked");

  state.switchAccount();
  assert.equal(state.showRememberedAccount.value, false);
  assert.equal(state.email.value, "");
  assert.equal(state.rememberAccountOnDevice.value, false);
  assert.equal(stored()?.email, "ada@example.com", "it stays remembered");
  // Someone else signing in here with the box clear leaves Ada remembered; Ada signing in with it clear forgets her.
  state.applyRememberedAccountPreference({ email: "grace@example.com", displayName: "Grace", shouldRemember: false });
  assert.equal(stored()?.email, "ada@example.com");
  state.applyRememberedAccountPreference({ email: "ada@example.com", displayName: "Ada", shouldRemember: false });
  assert.equal(stored(), null);

  const again = rememberingStateAt(t, ADA);
  again.state.applyRememberedAccountHint(readRememberedAccountHint());
  again.state.password.value = "typed";
  again.state.forgetRememberedAccount();
  assert.equal(again.stored(), null);
  assert.equal(again.state.showRememberedAccount.value, false);
  assert.equal(again.state.rememberAccountOnDevice.value, false);
  assert.deepEqual([again.state.email.value, again.state.password.value], ["", ""]);
});
