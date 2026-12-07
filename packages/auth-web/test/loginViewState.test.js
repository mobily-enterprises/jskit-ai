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
    assert.equal(state.mainScreenPath.value, "/home", search);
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

// What the register answer says, which promises an email the person may never get.
const CHECK_YOUR_EMAIL = "Check your email to confirm the account before logging in.";
const NEUTRAL_CONFIRM = "Please confirm your email address. After confirmation, you can sign in.";

/** The confirm email screen after registering ada@example.com on a server whose emails reach people as `emailDelivery`. */
function confirmEmailScreen(t, emailDelivery, pending = {}) {
  const state = stateAt(t, "");
  state.applyCapabilities(capabilities(emailDelivery));
  state.enterEmailConfirmationPendingState({ emailAddress: "ada@example.com", message: CHECK_YOUR_EMAIL, ...pending });
  return {
    message: state.emailConfirmationMessage.value,
    subtitle: state.authSubtitle.value,
    notice: state.emailDeliveryNotice.value
  };
}

test("on staging the confirm email screen says no email was sent to the address registered, and where the link is", (t) => {
  assert.deepEqual(confirmEmailScreen(t, "staging-redirect"), {
    message: NEUTRAL_CONFIRM,
    subtitle: "Open the confirmation link from the staging test inbox to finish signing in.",
    notice: "This is staging: no email was sent to a***@example.com. Staging sends its emails only to its test inbox " +
      "(STAGING_EMAIL_TO), so the confirmation link is there."
  });
  assert.deepEqual(confirmEmailScreen(t, "log"), {
    message: NEUTRAL_CONFIRM,
    subtitle: "Open your confirmation link to finish signing in.",
    notice: "No email was sent to a***@example.com: this server sends no email (as on staging without " +
      "STAGING_EMAIL_TO, and in development), so the confirmation link is written to the app's server log."
  });
  // Development's link in the response is on the page, so it needs no word about email, and promises none.
  assert.deepEqual(confirmEmailScreen(t, "log", { confirmationUrl: "http://localhost/x" }), {
    message: NEUTRAL_CONFIRM,
    subtitle: "Open your confirmation link to finish signing in.",
    notice: ""
  });
});

test("where emails reach people, the confirm email screen says what it always has", (t) => {
  assert.deepEqual(confirmEmailScreen(t, "email"), {
    message: CHECK_YOUR_EMAIL,
    subtitle: "Open the confirmation link sent to a***@example.com to finish signing in.",
    notice: ""
  });
});

test("a page opened from the confirmation link asks for the password whatever the delivery, and sign in has no notice", (t) => {
  for (const emailDelivery of ["email", "staging-redirect", "log"]) {
    const fromLink = stateAt(t, "");
    fromLink.applyCapabilities(capabilities(emailDelivery));
    fromLink.enterEmailConfirmationPendingState({ message: "Enter the password you chose when you registered.", linkToken: "abc" });
    assert.equal(fromLink.emailDeliveryNotice.value, "", emailDelivery);
    assert.equal(fromLink.emailConfirmationMessage.value, "Enter the password you chose when you registered.", emailDelivery);
    assert.equal(fromLink.authSubtitle.value, "Enter your password to finish confirming your email.", emailDelivery);
  }
  const signIn = stateAt(t, "");
  signIn.applyCapabilities(capabilities("log"));
  assert.equal(signIn.emailDeliveryNotice.value, "");
});
