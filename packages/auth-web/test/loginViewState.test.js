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
const CONFIRMATION_LOGGED = "This server sends no email: the confirmation link is written to the app's server log.";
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

test("the confirm email screen says where its link goes, unless the link is on the page already", (t) => {
  const logged = stateAt(t, "");
  logged.applyCapabilities(capabilities("log"));
  logged.enterEmailConfirmationPendingState({ emailAddress: "ada@example.com" });
  assert.equal(logged.emailDeliveryNotice.value, CONFIRMATION_LOGGED);
  assert.equal(logged.authSubtitle.value, "Open your confirmation link to finish signing in.");

  const staging = stateAt(t, "");
  staging.applyCapabilities(capabilities("staging-redirect"));
  staging.enterEmailConfirmationPendingState({ emailAddress: "ada@example.com" });
  assert.equal(staging.emailDeliveryNotice.value, STAGING_INBOX);

  // Development's link in the response, and a page opened from the link, need no word about email.
  const withDevLink = stateAt(t, "");
  withDevLink.applyCapabilities(capabilities("log"));
  withDevLink.enterEmailConfirmationPendingState({ emailAddress: "ada@example.com", confirmationUrl: "http://localhost/x" });
  assert.equal(withDevLink.emailDeliveryNotice.value, "");
  const fromLink = stateAt(t, "");
  fromLink.applyCapabilities(capabilities("log"));
  fromLink.enterEmailConfirmationPendingState({ linkToken: "abc" });
  assert.equal(fromLink.emailDeliveryNotice.value, "");

  const real = stateAt(t, "");
  real.applyCapabilities(capabilities("email"));
  real.enterEmailConfirmationPendingState({ emailAddress: "ada@example.com" });
  assert.equal(real.emailDeliveryNotice.value, "");
  // Sign in has no notice.
  const signIn = stateAt(t, "");
  signIn.applyCapabilities(capabilities("log"));
  assert.equal(signIn.emailDeliveryNotice.value, "");
});
