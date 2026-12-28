import assert from "node:assert/strict";
import test from "node:test";
import { ref } from "vue";
import { useLoginViewState } from "../src/client/composables/loginView/useLoginViewState.js";
import { useLoginViewValidation } from "../src/client/composables/loginView/useLoginViewValidation.js";
import { useLoginViewActions } from "../src/client/composables/loginView/useLoginViewActions.js";
import { clearAuthCsrfTokenCache } from "../src/client/runtime/authHttpClient.js";

// The sign-in page's confirm-your-email steps, as a person signing up meets them: the waiting screen and its code, the
// waiting tab that moves on, and the page a confirmation link opens. The page's state and actions run together over
// a mocked server.

const PENDING_KEY = "jskit.auth-web.pending-registration";

function capabilities(features = {}) {
  return {
    provider: { id: "local", label: "Local" },
    features: {
      password: { login: true, register: true, selfRegister: true },
      emailConfirmation: true,
      emailConfirmationCode: true,
      ...features
    }
  };
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "application/json" : null) },
    json: async () => payload,
    text: async () => JSON.stringify(payload)
  };
}

function refusal(status, code, error) {
  return { status, json: { error, code } };
}

// A tab's session storage, as the browser keeps it.
function memorySessionStorage(entries = {}) {
  const values = new Map(Object.entries(entries));
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    values
  };
}

/**
 * The sign-in page at `path`, over `routes` ("METHOD /path" → a function of the body answering `{ status?, json }`)
 * and the session `server.session`. Returns the page's state and actions, the pages it went to, the requests it sent
 * and the messages it posted to the browser's other tabs.
 */
function openSignInPage(t, { path = "/auth/login?returnTo=%2Fhome", storage = memorySessionStorage(), session, routes = {}, features } = {}) {
  const server = {
    session: session || { authenticated: false, csrfToken: "csrf", authCapabilities: capabilities(features) },
    requests: [],
    destinations: [],
    posted: [],
    signOuts: 0
  };
  const originalWindow = globalThis.window;
  const href = `https://example.com${path}`;
  const url = new URL(href);
  globalThis.window = {
    location: {
      href,
      origin: url.origin,
      search: url.search,
      replace: (destination) => server.destinations.push(destination),
      assign: (destination) => server.destinations.push(destination)
    },
    history: {
      replaceState: (_state, _title, next) => {
        globalThis.window.location.href = `https://example.com${next}`;
        globalThis.window.location.search = new URL(globalThis.window.location.href).search;
      }
    },
    sessionStorage: storage
  };
  t.after(() => {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
    clearAuthCsrfTokenCache();
  });
  t.mock.method(globalThis, "fetch", async (requestUrl, options = {}) => {
    const method = String(options.method || "GET").toUpperCase();
    const key = `${method} ${requestUrl}`;
    if (key === "GET /api/session") return jsonResponse(server.session);
    const body = options.body ? JSON.parse(options.body) : undefined;
    server.requests.push({ key, body });
    const answer = routes[key];
    if (!answer) throw new Error(`unexpected ${key}`);
    const { status = 200, json } = answer(body);
    return jsonResponse(json, status);
  });
  const state = useLoginViewState({ placementContext: ref(null) });
  const actions = useLoginViewActions({
    state,
    validation: useLoginViewValidation({ state }),
    queryClient: { fetchQuery: ({ queryFn }) => queryFn() },
    errorRuntime: { report() {} },
    oauthLaunchClient: { async open() {} },
    async signOut() {
      server.signOuts += 1;
      server.session = { ...server.session, authenticated: false, email: undefined };
    },
    postToOtherTabs: (message) => server.posted.push(message)
  });
  return { state, actions, server, storage };
}

function signedInAs(email, server) {
  server.session = { ...server.session, authenticated: true, email, username: email };
}

/** The page's register form filled for sam@example.com, and sent. */
async function register(page) {
  await page.actions.initializeOnMounted();
  page.state.switchMode("register");
  page.state.email.value = "sam@example.com";
  page.state.password.value = "Correct-horse-1";
  page.state.confirmPassword.value = "Correct-horse-1";
  await page.actions.submitAuth();
}

function registerRoute() {
  return () => ({
    status: 201,
    json: {
      ok: true,
      requiresEmailConfirmation: true,
      pendingRegistration: "handle-1",
      message: "Check your email to confirm the account before logging in.",
      messageCode: "auth.register.confirmEmail"
    }
  });
}

function screen(state) {
  return { title: state.authTitle.value, sentence: state.authSubtitle.value, step: state.confirmationStep.value };
}

test("the waiting screen asks only for the emailed code, which signs the new account in without a password", async (t) => {
  const page = openSignInPage(t, {
    routes: {
      "POST /api/register": registerRoute(),
      "POST /api/register/confirm": (body) => {
        page.server.session = { ...page.server.session, authenticated: true, email: "sam@example.com" };
        return { json: { ok: true, email: body.email, username: "Sam", message: "Your email is confirmed." } };
      }
    }
  });
  await register(page);
  assert.deepEqual(screen(page.state), {
    title: "Check your email",
    sentence: "We sent a code and a link to sam@example.com.",
    step: "code"
  });
  // A reload keeps waiting: the tab keeps the address and the handle, never the password.
  assert.deepEqual(JSON.parse(page.storage.getItem(PENDING_KEY)), { email: "sam@example.com", pendingRegistration: "handle-1" });

  // Typing the code: case, spaces and dashes are ignored, and the eighth character sends it.
  page.state.confirmationCode.value = "7kq2 m";
  await page.actions.confirmTypedCode(page.state.confirmationCode.value);
  assert.equal(page.server.requests.filter(({ key }) => key === "POST /api/register/confirm").length, 0);
  page.state.confirmationCode.value = "7kq2-m9xd";
  await page.actions.confirmTypedCode(page.state.confirmationCode.value);
  assert.deepEqual(page.server.requests.at(-1), {
    key: "POST /api/register/confirm",
    body: { email: "sam@example.com", pendingRegistration: "handle-1", code: "7KQ2M9XD" }
  });
  assert.deepEqual(page.server.destinations, ["/home"]);
  assert.equal(page.storage.getItem(PENDING_KEY), null);
});

test("a whole link pasted in the code field confirms with the password just chosen, asked for again nowhere", async (t) => {
  const page = openSignInPage(t, {
    routes: {
      "POST /api/register": registerRoute(),
      "POST /api/register/confirm": () => {
        page.server.session = { ...page.server.session, authenticated: true, email: "sam@example.com" };
        return { json: { ok: true, email: "sam@example.com", username: "Sam" } };
      }
    }
  });
  await register(page);
  page.state.confirmationCode.value = "https://example.com/auth/login?confirmation_token=link-code";
  await page.actions.confirmTypedCode(page.state.confirmationCode.value);
  assert.deepEqual(page.server.requests.at(-1).body, { token: "link-code", password: "Correct-horse-1" });
  assert.deepEqual(page.server.destinations, ["/home"]);
});

test("a wrong code is refused in plain words, and the fifth leaves the code expired with Send a new code", async (t) => {
  let tries = 0;
  const page = openSignInPage(t, {
    routes: {
      "POST /api/register": registerRoute(),
      "POST /api/register/confirm": () => {
        tries += 1;
        return tries < 5
          ? refusal(400, "auth.local.register.confirmationCodeWrong", "That code isn't right. Check the email and try again.")
          : refusal(400, "auth.local.register.confirmationCodeExpired", "That code has expired. Send a new one.");
      },
      "POST /api/register/confirmation/resend": () => ({
        json: { ok: true, message: "If a registration is waiting for that email, a new confirmation link has been sent." }
      })
    }
  });
  await register(page);
  page.state.confirmationCode.value = "11111111";
  await page.actions.confirmRegistration();
  assert.deepEqual(page.state.confirmationFieldError.value, "That code isn't right. Check the email and try again.");
  assert.equal(page.state.confirmationStep.value, "code");
  for (const code of ["22222222", "33333333", "44444444", "55555555"]) {
    page.state.confirmationCode.value = code;
    await page.actions.confirmRegistration();
  }
  assert.deepEqual(screen(page.state), { title: "Check your email", sentence: "That code has expired.", step: "expired" });

  await page.actions.resendRegisterConfirmationEmail();
  assert.deepEqual(page.server.requests.at(-1), { key: "POST /api/register/confirmation/resend", body: { email: "sam@example.com" } });
  assert.deepEqual(screen(page.state), { title: "Check your email", sentence: "We sent a new code to sam@example.com.", step: "code" });
  assert.equal(page.state.confirmationCode.value, "");
  assert.equal(page.state.confirmationFieldError.value, "");
});

test("the waiting tab moves on once the email is confirmed elsewhere: signed in with the password it holds", async (t) => {
  let status = "pending";
  const page = openSignInPage(t, {
    routes: {
      "POST /api/register": registerRoute(),
      "POST /api/register/confirmation/status": () => ({ json: { ok: true, status } }),
      "POST /api/login": (body) => {
        page.server.session = { ...page.server.session, authenticated: true, email: body.email };
        return { json: { ok: true, username: "Sam" } };
      }
    }
  });
  await register(page);
  await page.actions.recheckOnShow();
  assert.deepEqual(page.server.requests.at(-1), {
    key: "POST /api/register/confirmation/status",
    body: { email: "sam@example.com", pendingRegistration: "handle-1" }
  });
  assert.deepEqual(page.server.destinations, []);
  status = "confirmed";
  await page.actions.checkRegistrationStatus();
  assert.deepEqual(page.server.requests.at(-1), { key: "POST /api/login", body: { email: "sam@example.com", password: "Correct-horse-1" } });
  assert.deepEqual(page.server.destinations, ["/home"]);
});

test("a reloaded waiting tab keeps waiting, and once confirmed elsewhere says so with Continue to sign in", async (t) => {
  const storage = memorySessionStorage({ [PENDING_KEY]: JSON.stringify({ email: "sam@example.com", pendingRegistration: "handle-1" }) });
  let status = "pending";
  const page = openSignInPage(t, {
    storage,
    routes: { "POST /api/register/confirmation/status": () => ({ json: { ok: true, status } }) }
  });
  await page.actions.initializeOnMounted();
  assert.deepEqual(screen(page.state), {
    title: "Check your email",
    sentence: "We sent a code and a link to sam@example.com.",
    step: "code"
  });
  status = "confirmed";
  await page.actions.checkRegistrationStatus();
  assert.deepEqual(screen(page.state), { title: "Confirm your email", sentence: "Your email is confirmed.", step: "confirmed" });
  await page.actions.continueAfterConfirmation();
  assert.equal(page.state.isLogin.value, true);
  assert.equal(page.state.email.value, "sam@example.com");
  assert.equal(storage.getItem(PENDING_KEY), null);

  const expired = openSignInPage(t, {
    storage: memorySessionStorage({ [PENDING_KEY]: JSON.stringify({ email: "sam@example.com", pendingRegistration: "handle-1" }) }),
    routes: { "POST /api/register/confirmation/status": () => ({ json: { ok: true, status: "expired" } }) }
  });
  await expired.actions.initializeOnMounted();
  await expired.actions.checkRegistrationStatus();
  assert.deepEqual(screen(expired.state), { title: "Check your email", sentence: "That code has expired.", step: "expired" });
});

function linkRoutes(page, inspectAnswer) {
  return {
    "POST /api/register/confirmation/inspect": () => ({ json: { ok: true, ...inspectAnswer } }),
    "POST /api/register/confirm": (body) => {
      if (body.password !== "Correct-horse-1") {
        return refusal(400, "auth.local.register.confirmationPasswordInvalid", "That is not the password this registration was made with.");
      }
      signedInAs("sam@example.com", page.server);
      return { json: { ok: true, email: "sam@example.com", username: "Sam" } };
    },
    "POST /api/register/confirmation/resend": () => ({ json: { ok: true, message: "Sent." } })
  };
}

const LINK_PATH = "/auth/login?confirmation_token=link-code&returnTo=%2Fhome";

test("a link opened while signed in as someone else offers the choice, and is not carried off by the session check", async (t) => {
  const routes = {};
  const page = openSignInPage(t, { path: LINK_PATH, routes });
  Object.assign(routes, linkRoutes(page, { status: "pending", email: "sam@example.com" }));
  signedInAs("ada@example.com", page.server);
  await page.actions.initializeOnMounted();
  assert.deepEqual(page.server.requests[0], { key: "POST /api/register/confirmation/inspect", body: { token: "link-code" } });
  assert.deepEqual(screen(page.state), {
    title: "Confirm your email",
    sentence: "You're signed in as ada@example.com. This link confirms sam@example.com.",
    step: "other-account"
  });
  // Focus or visibility checks the session again: a confirmation in progress stays.
  await page.actions.recheckOnShow();
  assert.deepEqual(page.server.destinations, []);

  // Confirm sam: ada is signed out, then sam's password confirms and signs in.
  await page.actions.confirmOtherAccount();
  assert.equal(page.server.signOuts, 1);
  assert.deepEqual(screen(page.state), {
    title: "Confirm your email",
    sentence: "For your security, enter the password you just chose.",
    step: "password"
  });
  page.state.password.value = "Correct-horse-1";
  await page.actions.confirmRegistration();
  assert.deepEqual(page.server.requests.at(-1).body, { token: "link-code", password: "Correct-horse-1" });
  assert.deepEqual(page.server.destinations, ["/home"]);

  // Stay as ada: the registration is left waiting, and ada goes on into the app.
  const staying = openSignInPage(t, { path: LINK_PATH, routes });
  signedInAs("ada@example.com", staying.server);
  await staying.actions.initializeOnMounted();
  staying.actions.stayAsCurrentAccount();
  assert.deepEqual(staying.server.destinations, ["/home"]);
  assert.equal(staying.server.signOuts, 0);
});

test("a link opened where its own account is signed in says the email is already confirmed", async (t) => {
  const routes = {};
  const page = openSignInPage(t, { path: LINK_PATH, routes });
  Object.assign(routes, linkRoutes(page, { status: "pending", email: "sam@example.com" }));
  signedInAs("Sam@Example.com", page.server);
  await page.actions.initializeOnMounted();
  assert.deepEqual(screen(page.state), { title: "Confirm your email", sentence: "Your email is already confirmed.", step: "same-account" });
  await page.actions.continueAfterConfirmation();
  assert.deepEqual(page.server.destinations, ["/home"]);
});

test("a link opened in a fresh browser asks once for the password, saying why, and signs in", async (t) => {
  const routes = {};
  const page = openSignInPage(t, { path: LINK_PATH, routes });
  Object.assign(routes, linkRoutes(page, { status: "pending", email: "sam@example.com" }));
  await page.actions.initializeOnMounted();
  assert.deepEqual(screen(page.state), {
    title: "Confirm your email",
    sentence: "For your security, enter the password you just chose.",
    step: "password"
  });
  // The browser's other tabs are asked first: a tab still waiting with the password confirms it there.
  assert.deepEqual(page.server.posted.map(({ type, token, email }) => ({ type, token, email })), [
    { type: "confirm-request", token: "link-code", email: "sam@example.com" }
  ]);
  page.state.password.value = "a wrong password";
  await page.actions.confirmRegistration();
  assert.equal(page.state.confirmationFieldError.value, "That isn't the password you chose. Try again.");
  assert.deepEqual(page.server.destinations, []);
  page.state.password.value = "Correct-horse-1";
  await page.actions.confirmRegistration();
  assert.deepEqual(page.server.destinations, ["/home"]);
});

test("a link opened in another tab of the browser that registered confirms there, asking nothing", async (t) => {
  // The waiting tab, holding the password just chosen.
  const waitingRoutes = {};
  const waiting = openSignInPage(t, { routes: waitingRoutes });
  Object.assign(waitingRoutes, { "POST /api/register": registerRoute(), ...linkRoutes(waiting, {}) });
  await register(waiting);
  await waiting.actions.handleConfirmationMessage({ type: "confirm-request", id: "ask-1", token: "link-code", email: "sam@example.com" });
  assert.deepEqual(waiting.server.requests.at(-1).body, { token: "link-code", password: "Correct-horse-1" });
  assert.deepEqual(waiting.server.posted, [{ type: "confirm-accepted", id: "ask-1" }, { type: "confirm-done", id: "ask-1" }]);
  assert.deepEqual(waiting.server.destinations, ["/home"]);

  // The link's tab, hearing that, goes on into the app as the new account.
  const routes = {};
  const linkTab = openSignInPage(t, { path: LINK_PATH, routes });
  Object.assign(routes, linkRoutes(linkTab, { status: "pending", email: "sam@example.com" }));
  await linkTab.actions.initializeOnMounted();
  const { id } = linkTab.server.posted[0];
  await linkTab.actions.handleConfirmationMessage({ type: "confirm-accepted", id });
  assert.equal(linkTab.state.confirmationStep.value, "checking");
  signedInAs("sam@example.com", linkTab.server);
  await linkTab.actions.handleConfirmationMessage({ type: "confirm-done", id });
  assert.deepEqual(linkTab.server.destinations, ["/home"]);
});

test("the link's tab asks for the password again when the waiting tab could not confirm, or its session never came", async (t) => {
  const routes = {};
  const linkTab = openSignInPage(t, { path: LINK_PATH, routes });
  Object.assign(routes, linkRoutes(linkTab, { status: "pending", email: "sam@example.com" }));
  await linkTab.actions.initializeOnMounted();
  const { id } = linkTab.server.posted[0];
  // A message for another tab's question changes nothing.
  await linkTab.actions.handleConfirmationMessage({ type: "confirm-accepted", id: "someone-else" });
  assert.equal(linkTab.state.confirmationStep.value, "password");
  await linkTab.actions.handleConfirmationMessage({ type: "confirm-accepted", id });
  assert.equal(linkTab.state.confirmationStep.value, "checking");
  await linkTab.actions.handleConfirmationMessage({ type: "confirm-failed", id });
  assert.deepEqual(screen(linkTab.state), {
    title: "Confirm your email",
    sentence: "For your security, enter the password you just chose.",
    step: "password"
  });
  assert.equal(linkTab.state.errorMessage.value, "");

  // The waiting tab said done, but this tab has no session: it says so, and asks for the password.
  const doneRoutes = {};
  const unsigned = openSignInPage(t, { path: LINK_PATH, routes: doneRoutes });
  Object.assign(doneRoutes, linkRoutes(unsigned, { status: "pending", email: "sam@example.com" }));
  await unsigned.actions.initializeOnMounted();
  const asked = unsigned.server.posted[0].id;
  await unsigned.actions.handleConfirmationMessage({ type: "confirm-accepted", id: asked });
  await unsigned.actions.handleConfirmationMessage({ type: "confirm-done", id: asked });
  assert.equal(unsigned.state.confirmationStep.value, "password");
  assert.equal(unsigned.state.errorMessage.value, "Login succeeded but the session is not active yet. Please retry.");
  assert.deepEqual(unsigned.server.destinations, []);
  // The question is answered: a second done for it changes nothing.
  unsigned.state.errorMessage.value = "";
  await unsigned.actions.handleConfirmationMessage({ type: "confirm-done", id: asked });
  assert.equal(unsigned.state.errorMessage.value, "");
});

test("a confirmation refused as already confirmed moves on as confirmed elsewhere; one refused as used says the link was used", async (t) => {
  const storage = memorySessionStorage({ [PENDING_KEY]: JSON.stringify({ email: "sam@example.com", pendingRegistration: "handle-1" }) });
  const reloaded = openSignInPage(t, {
    storage,
    routes: {
      "POST /api/register/confirm": () =>
        refusal(409, "auth.local.register.alreadyConfirmed", "This email is already confirmed.")
    }
  });
  await reloaded.actions.initializeOnMounted();
  reloaded.state.confirmationCode.value = "7KQ2M9XD";
  await reloaded.actions.confirmRegistration();
  // This tab holds no password after its reload: the screen says the email is confirmed, with Continue to sign in.
  assert.deepEqual(screen(reloaded.state), { title: "Confirm your email", sentence: "Your email is confirmed.", step: "confirmed" });
  assert.equal(storage.getItem(PENDING_KEY), null);
  assert.equal(reloaded.state.errorMessage.value, "");

  const routes = {};
  const linkTab = openSignInPage(t, { path: LINK_PATH, routes });
  Object.assign(routes, linkRoutes(linkTab, { status: "pending", email: "sam@example.com" }), {
    "POST /api/register/confirm": () => refusal(409, "auth.local.register.confirmationUsed", "This confirmation link was already used.")
  });
  await linkTab.actions.initializeOnMounted();
  linkTab.state.password.value = "Correct-horse-1";
  await linkTab.actions.confirmRegistration();
  assert.deepEqual(screen(linkTab.state), { title: "Confirm your email", sentence: "This link has already been used.", step: "link-used" });
  assert.equal(linkTab.state.confirmationFieldError.value, "");
  assert.deepEqual(linkTab.server.destinations, []);
});

test("a used or expired link says so in one sentence with one way on, never Register again", async (t) => {
  const usedRoutes = {};
  const used = openSignInPage(t, { path: LINK_PATH, routes: usedRoutes });
  Object.assign(usedRoutes, linkRoutes(used, { status: "used", email: "sam@example.com" }));
  await used.actions.initializeOnMounted();
  assert.deepEqual(screen(used.state), { title: "Confirm your email", sentence: "This link has already been used.", step: "link-used" });
  await used.actions.continueAfterConfirmation();
  assert.equal(used.state.isLogin.value, true);
  assert.equal(used.state.email.value, "sam@example.com");

  const expiredRoutes = {};
  const expired = openSignInPage(t, { path: LINK_PATH, routes: expiredRoutes });
  Object.assign(expiredRoutes, linkRoutes(expired, { status: "expired", email: "sam@example.com" }));
  await expired.actions.initializeOnMounted();
  assert.deepEqual(screen(expired.state), { title: "Confirm your email", sentence: "This link has expired.", step: "link-expired" });
  await expired.actions.resendRegisterConfirmationEmail();
  assert.deepEqual(expired.server.requests.at(-1), { key: "POST /api/register/confirmation/resend", body: { email: "sam@example.com" } });
  assert.deepEqual(screen(expired.state), { title: "Check your email", sentence: "We sent a new email to sam@example.com.", step: "link-resent" });

  // A link nobody knows names no email: sending a new one starts the sign-up again.
  const unknownRoutes = {};
  const unknown = openSignInPage(t, { path: LINK_PATH, routes: unknownRoutes });
  Object.assign(unknownRoutes, linkRoutes(unknown, { status: "expired" }));
  await unknown.actions.initializeOnMounted();
  assert.equal(unknown.state.authSubtitle.value, "This link has expired.");
  await unknown.actions.resendRegisterConfirmationEmail();
  assert.equal(unknown.state.isRegister.value, true);
});

test("on staging the waiting screen says the email is a test copy in the test inbox, and still does after a new code", async (t) => {
  const page = openSignInPage(t, {
    features: { emailDelivery: "staging-redirect" },
    routes: {
      "POST /api/register": registerRoute(),
      "POST /api/register/confirmation/resend": () => ({
        json: { ok: true, message: "If a registration is waiting for that email, a new confirmation link has been sent." }
      })
    }
  });
  const testCopy = "This is a test copy: the email went to the test inbox, not to sam@example.com.";
  await register(page);
  assert.equal(page.state.authSubtitle.value, testCopy);
  await page.actions.resendRegisterConfirmationEmail();
  assert.deepEqual(page.server.requests.at(-1), { key: "POST /api/register/confirmation/resend", body: { email: "sam@example.com" } });
  assert.equal(page.state.authSubtitle.value, testCopy);
});

test("Use a different email forgets the waiting registration and opens a fresh sign-up", async (t) => {
  const page = openSignInPage(t, { routes: { "POST /api/register": registerRoute() } });
  await register(page);
  page.actions.startWithDifferentEmail();
  assert.equal(page.state.isRegister.value, true);
  assert.equal(page.state.email.value, "");
  assert.equal(page.state.password.value, "");
  assert.equal(page.storage.getItem(PENDING_KEY), null);
});

test("Create account's confirm password matches only the same password, spaces included", async (t) => {
  const page = openSignInPage(t);
  await page.actions.initializeOnMounted();
  page.state.switchMode("register");
  const validation = useLoginViewValidation({ state: page.state });
  page.state.email.value = "sam@example.com";
  page.state.password.value = "Correct-horse-1 ";
  page.state.confirmPassword.value = "Correct-horse-1";
  page.state.submitAttempted.value = true;

  assert.deepEqual(validation.confirmPasswordErrorMessages.value, ["Passwords do not match."]);
  assert.equal(validation.canSubmit.value, false);
  page.state.confirmPassword.value = "Correct-horse-1 ";
  assert.deepEqual(validation.confirmPasswordErrorMessages.value, []);
  assert.equal(validation.canSubmit.value, true);
});
