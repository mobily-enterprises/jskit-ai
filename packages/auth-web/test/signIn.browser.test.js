import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { materialSymbols } from "@jskit-ai/material-web/client/symbols";
import { expect, test as base } from "../../../tooling/testUtils/browserTest.mjs";

// axe-core as the page runs it, to check a rule the way axe reports it on an app's screens.
const AXE_PATH = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
const options = { tag: "@auth-web-browser-integration" };
const GUARD_EVALUATOR_KEY = "__JSKIT_WEB_SHELL_GUARD_EVALUATOR__";
const CAPABILITIES = {
  provider: { id: "local", label: "Local" },
  features: {
    password: { login: true, register: true },
    passwordRecovery: { request: true, complete: true },
    otp: { login: true },
    oauthLogin: { enabled: true, defaultProvider: "google", providers: [{ id: "google", label: "Google" }] },
    emailConfirmation: true
  }
};
const SIGNED_OUT = { authenticated: false, csrfToken: "fixture-csrf", authCapabilities: CAPABILITIES };
const SIGNED_IN = {
  ...SIGNED_OUT,
  authenticated: true,
  username: "Ada Lovelace",
  email: "ada@example.com",
  permissions: ["read"]
};

function deny(status, message) {
  return { status, json: { error: message } };
}

/**
 * One page with the auth API behind it. `routes` answers "METHOD /path" with a fulfil value or a function of the
 * request's body; anything else under /api is a test failure. `sameBrowserAs`, another page's api, opens this page as
 * another tab of that page's browser.
 */
async function openAppPage(browser, baseURL, { session = SIGNED_OUT, routes = {}, viewport = { width: 1280, height: 900 }, sameBrowserAs = null } = {}) {
  const context = sameBrowserAs ? sameBrowserAs.page.context() : await browser.newContext({ baseURL, viewport });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.setDefaultNavigationTimeout(60_000);
  // `holdSession`, a promise, holds every session read after the first (the shell's, at boot) until it settles.
  const api = { session, routes, requests: [], unexpected: [], errors: [], page, sessionReads: 0, holdSession: null };
  page.on("pageerror", (error) => api.errors.push(error.message));
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname, search } = new URL(request.url());
    const key = `${request.method()} ${pathname}`;
    if (key === "GET /api/session") {
      api.sessionReads += 1;
      if (api.sessionReads > 1 && api.holdSession) await api.holdSession;
      await route.fulfill({ json: api.session });
      return;
    }
    api.requests.push({ key, search, body: request.postDataJSON(), csrf: request.headers()["csrf-token"] });
    const answerFor = api.routes[key];
    if (!answerFor) {
      api.unexpected.push(key);
      await route.fulfill({ status: 500, json: { error: `unexpected ${key}` } });
      return;
    }
    const answer = typeof answerFor === "function" ? answerFor(request.postDataJSON()) : answerFor;
    await route.fulfill(answer);
  });
  return api;
}

// A test opens each page it needs with `openApp(settings)` (openAppPage's settings), on the sign-in fixture app.
const test = base.extend({
  openApp: async ({ browser, baseURL }, use) => {
    await use((settings) => openAppPage(browser, baseURL, settings));
  }
});
test.use({ fixtureApp: { fixtureRoot: fileURLToPath(new URL("../fixtures/sign-in/", import.meta.url)) } });
test.describe.configure({ timeout: 120_000 });

async function finish(api) {
  assert.deepEqual(api.unexpected, []);
  assert.deepEqual(api.errors, []);
  await api.page.close();
}

function reports(page) {
  return page.evaluate(() => window.authFixture.reports);
}

// The page itself, not a sign-in page whose returnTo=/home also ends the address. Signing in replaces the page, so
// a check of /home waits for its page load first, under the navigation timeout: expect's own 5 s is too short for a
// whole page load while many browser test files run at once.
function waitForHome(page) {
  return page.waitForURL((url) => url.pathname === "/home");
}

// A Material Symbols alias as the path its svg draws.
function symbolPath(alias) {
  return materialSymbols[alias].slice("svg:".length);
}

// The leading icon of the field labelled `label`, as the path its svg draws ("" when it has none).
function fieldIcon(page, label) {
  return page
    .locator(".v-input", { has: page.getByLabel(label, { exact: true }) })
    .evaluate((input) => input.querySelector(".v-field__prepend-inner .v-icon path")?.getAttribute("d") || "");
}

// A theme role's colour as the page computes it.
function roleColor(page, name) {
  return page.evaluate((role) => {
    const probe = document.body.appendChild(document.createElement("span"));
    probe.style.color = `rgb(var(--v-theme-${role}))`;
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, name);
}

async function signIn(page, email, password) {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByTestId("auth-submit").click();
}

test("password sign-in opens the requested page, remembers the account only when asked, and sign-out brings it back", options, async ({ openApp }) => {
  const api = await openApp({
    routes: {
      "POST /api/login": () => {
        api.session = SIGNED_IN;
        return { json: { ok: true, username: "Ada Lovelace" } };
      },
      "POST /api/logout": () => {
        api.session = SIGNED_OUT;
        return { json: { ok: true } };
      }
    }
  });
  const { page } = api;
  await page.goto("/auth/login?returnTo=/home");
  await expect(page.getByTestId("auth-mode-register")).toBeVisible();
  await expect(page.locator(".login-screen--mobile")).toHaveCount(0);

  await page.getByLabel("Email").fill("not-an-email");
  await page.getByLabel("Email").blur();
  await expect(page.locator(".v-messages__message").first()).toBeVisible();
  await expect(page.getByTestId("auth-submit")).toBeDisabled();

  // "Remember me on this device" is off until the person ticks it.
  const remember = page.getByRole("checkbox", { name: "Remember me on this device" });
  await expect(remember).not.toBeChecked();
  await remember.check();
  await signIn(page, "Ada@Example.com", "correct horse");
  await waitForHome(page);
  await expect(page.getByTestId("home")).toHaveText("Signed in: true");
  assert.equal(new URL(page.url()).pathname, "/home");
  const login = api.requests.find((request) => request.key === "POST /api/login");
  assert.deepEqual(login.body, { email: "ada@example.com", password: "correct horse" });
  assert.equal(login.csrf, "fixture-csrf");
  assert.deepEqual(
    await page.evaluate(() => JSON.parse(localStorage.getItem("auth.rememberedAccount"))),
    {
      email: "ada@example.com",
      displayName: "Ada Lovelace",
      maskedEmail: "a***@example.com",
      lastUsedAt: await page.evaluate(() => JSON.parse(localStorage.getItem("auth.rememberedAccount")).lastUsedAt),
      chosen: true
    }
  );
  await expect(page.getByRole("button", { name: /Ada Lovelace/u })).toBeVisible();
  assert.deepEqual(await page.evaluate(() => window.authFixture.context.auth.permissions), ["read"]);

  await page.goto("/auth/signout?returnTo=/home");
  // Signing out replaces the page with sign-in's.
  await page.waitForURL((url) => url.pathname === "/auth/login");
  await expect(page.getByText("Welcome back, Ada Lovelace")).toBeVisible();
  assert.equal(new URL(page.url()).search, "?returnTo=%2Fhome");
  assert.equal(api.requests.filter((request) => request.key === "POST /api/logout").length, 1);
  await expect(page.getByText("a***@example.com")).toBeVisible();
  await expect(page.getByTestId("auth-mode-register")).toHaveCount(0);

  // A link naming another address (an invitation's sign-in names the invited one) shows that address, not the
  // remembered account, which stays remembered; a value that is no address changes nothing.
  await page.goto("/auth/login?returnTo=/home&email=Grace%40Example.com");
  await expect(page.getByLabel("Email")).toHaveValue("grace@example.com");
  await expect(page.getByText("Welcome back, Ada Lovelace")).toHaveCount(0);
  assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("auth.rememberedAccount"))).email, "ada@example.com");
  await page.goto("/auth/login?returnTo=/home&email=not-an-email");
  await expect(page.getByText("Welcome back, Ada Lovelace")).toBeVisible();
  await page.goto("/auth/login?returnTo=/home&email=ada%40example.com");
  await expect(page.getByText("Welcome back, Ada Lovelace")).toBeVisible();

  // "Use another account" hides the card for this visit; the account stays remembered, and comes back next visit.
  await page.getByRole("button", { name: "Use another account" }).click();
  await expect(page.getByLabel("Email")).toHaveValue("");
  await expect(page.getByTestId("auth-mode-register")).toBeVisible();
  assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("auth.rememberedAccount"))).email, "ada@example.com");
  await page.goto("/auth/login?returnTo=/home");
  await expect(page.getByText("Welcome back, Ada Lovelace")).toBeVisible();

  // Forget: this device no longer remembers the account, and its card goes.
  await page.getByTestId("auth-remembered-forget").click();
  await expect(page.getByText("Welcome back, Ada Lovelace")).toHaveCount(0);
  await expect(page.getByLabel("Email")).toHaveValue("");
  await expect(page.getByRole("checkbox", { name: "Remember me on this device" })).not.toBeChecked();
  assert.equal(await page.evaluate(() => localStorage.getItem("auth.rememberedAccount")), null);
  await page.goto("/auth/login?returnTo=/home");
  await expect(page.getByText("Welcome back, Ada Lovelace")).toHaveCount(0);
  await finish(api);
});

test("an email error shown on blur appears in the field's own line, so the fields below it stay put", options, async ({ openApp }) => {
  const api = await openApp();
  const { page } = api;
  await page.goto("/auth/login");
  await expect(page.getByTestId("auth-mode-register")).toBeVisible();
  const password = page.getByLabel("Password", { exact: true });
  const before = await password.boundingBox();
  await page.getByLabel("Email").fill("not-an-email");
  await page.getByLabel("Email").blur();
  await expect(page.locator(".v-messages__message").first()).toBeVisible();
  assert.deepEqual(await password.boundingBox(), before);
  await finish(api);
});

test("every field of sign in, register, forgot password and reset has its leading icon, and an app's own icon replaces one", options, async ({ openApp }) => {
  const api = await openApp({ routes: { "POST /api/password/recovery": { json: { ok: true } } } });
  const { page } = api;
  await page.goto("/auth/login");
  await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
  assert.equal(await fieldIcon(page, "Email"), symbolPath("mail"));
  assert.equal(await fieldIcon(page, "Password"), symbolPath("lock"));

  await page.getByRole("radio", { name: "Create account" }).click();
  await expect(page.getByLabel("Confirm password", { exact: true })).toBeVisible();
  assert.equal(await fieldIcon(page, "Email"), symbolPath("mail"));
  assert.equal(await fieldIcon(page, "Password"), symbolPath("lock"));
  assert.equal(await fieldIcon(page, "Confirm password"), symbolPath("lock"));

  await page.getByRole("radio", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Forgot password?" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Reset your password" })).toBeVisible();
  assert.equal(await fieldIcon(page, "Email"), symbolPath("mail"));

  await page.goto("/auth/reset-password#access_token=token-a&refresh_token=token-r&type=recovery");
  await expect(page.getByLabel("New password", { exact: true })).toBeVisible();
  assert.equal(await fieldIcon(page, "New password"), symbolPath("lock"));
  assert.equal(await fieldIcon(page, "Confirm password"), symbolPath("lock"));

  await page.goto("/auth/icons/login");
  await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
  assert.equal(await fieldIcon(page, "Email"), symbolPath("person"));
  assert.equal(await fieldIcon(page, "Password"), symbolPath("lock"));
  await finish(api);
});

test("a refused sign-in reports the server's error and leaves the form usable", options, async ({ openApp }) => {
  const api = await openApp({ routes: { "POST /api/login": deny(401, "Invalid email or password.") } });
  const { page } = api;
  await page.goto("/auth/login");
  await signIn(page, "ada@example.com", "wrong password");
  await expect.poll(async () => (await reports(page)).length).toBe(1);
  const [report] = await reports(page);
  assert.deepEqual(
    { source: report.source, message: report.message, severity: report.severity, channel: report.channel },
    { source: "auth-web.default-login-view", message: "Invalid email or password.", severity: "error", channel: "banner" }
  );
  await expect(page.getByLabel("Password", { exact: true })).toHaveValue("wrong password");
  await expect(page.getByTestId("auth-submit")).toBeEnabled();
  assert.equal(new URL(page.url()).pathname, "/auth/login");
  await finish(api);
});

test("a paused password sign-in names the email address and shows the ways forward the app offers", options, async ({ openApp }) => {
  const message = "Password sign-in for this email address is paused for 2 minutes after too many failed attempts. Try again after that.";
  const api = await openApp({
    routes: { "POST /api/login": { status: 429, json: { error: message, code: "auth.local.login.locked", params: { count: 2, retryAfterSeconds: 90 } } } }
  });
  const { page } = api;
  await page.goto("/auth/login");
  await signIn(page, "ada@example.com", "wrong password");
  await expect.poll(async () => (await reports(page)).at(-1)?.message).toBe(message);
  const paused = page.getByTestId("auth-sign-in-paused");
  await expect(paused).toContainText("Password sign-in for this email address is paused. You can try again in 2 minutes.");
  await expect(paused).toContainText("You can also continue with a provider below.");
  await expect(paused.getByRole("button", { name: "Create an account" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue with Google" })).toBeVisible();
  await paused.getByRole("button", { name: "Reset your password" }).click();
  await expect(page.getByTestId("auth-sign-in-paused")).toHaveCount(0);
  await expect(page.getByText("Reset your password")).toBeVisible();
  await finish(api);
});

test("a provider sign-in cancelled at the provider keeps the page and the invitation it started from", options, async ({ openApp }) => {
  const api = await openApp({ routes: { "GET /api/oauth/google/start": { contentType: "text/html", body: "<p>Provider</p>" } } });
  const { page } = api;
  await page.goto("/auth/login?returnTo=/home&invitationToken=inv-1");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await page.getByText("Provider").waitFor();
  assert.equal(api.requests.at(-1).search, "?returnTo=%2Fhome&invitationToken=inv-1");

  // The provider's Cancel returns to the one fixed address, which names neither.
  await page.goto("/auth/login?error=access_denied&error_description=Sign-in%20was%20cancelled.&state=s1");
  await expect.poll(async () => (await reports(page)).at(-1)?.message).toBe("Sign-in was cancelled.");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await page.getByText("Provider").waitFor();
  assert.equal(api.requests.at(-1).search, "?returnTo=%2Fhome&invitationToken=inv-1");
  await finish(api);
});

test("a signed-in visitor leaves the sign-in page, on opening it and when a session starts elsewhere", options, async ({ openApp }) => {
  const signedIn = await openApp({ session: SIGNED_IN });
  await signedIn.page.goto("/auth/login?returnTo=/home");
  await waitForHome(signedIn.page);
  await expect(signedIn.page.getByTestId("home")).toHaveText("Signed in: true");
  await finish(signedIn);

  const api = await openApp();
  const { page } = api;
  await page.goto("/auth/login?returnTo=/home");
  await expect(page.getByTestId("auth-submit")).toBeVisible();
  api.session = SIGNED_IN;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await waitForHome(page);
  await finish(api);
});

test("a browser the shell found signed in is shown no form while sign-in checks again, and the form if its session ended", options, async ({ openApp }) => {
  const api = await openApp({ session: SIGNED_IN });
  const { page } = api;
  let releaseSession;
  api.holdSession = new Promise((resolve) => { releaseSession = resolve; });
  await page.goto("/auth/login?returnTo=/home");
  await expect.poll(() => api.sessionReads).toBe(2);
  await expect(page.locator(".login-screen")).toBeVisible();
  await expect(page.locator(".login-screen form, .login-screen input, .login-screen button")).toHaveCount(0);

  api.session = SIGNED_OUT;
  releaseSession();
  await expect(page.getByTestId("auth-submit")).toBeVisible();
  await expect(page.getByLabel("Email")).toBeVisible();
  assert.equal(new URL(page.url()).pathname, "/auth/login");
  await finish(api);
});

test("a sign-in with no usable returnTo lands on the page the app names", options, async ({ openApp }) => {
  const api = await openApp({
    routes: {
      "POST /api/login": () => {
        api.session = SIGNED_IN;
        return { json: { ok: true, username: "Ada Lovelace" } };
      }
    }
  });
  const { page } = api;
  await page.goto("/auth/landing/login?returnTo=https://elsewhere.example/steal");
  await signIn(page, "ada@example.com", "correct horse");
  await waitForHome(page);
  assert.equal(new URL(page.url()).search, "?landed=app");

  // Signed in now: opening sign-in with no returnTo sends the browser to the same landing.
  await page.goto("/auth/landing/login");
  await waitForHome(page);
  assert.equal(new URL(page.url()).search, "?landed=app");
  await finish(api);
});

test("the shell guard sends a signed-out visitor to sign-in, and follows the session", options, async ({ openApp }) => {
  const api = await openApp();
  const { page } = api;
  await page.goto("/home");
  await expect(page.getByTestId("home")).toHaveText("Signed in: false");
  const evaluate = () => page.evaluate((key) => window[key]({
    guard: { policy: "authenticated" },
    context: { location: { pathname: "/home", search: "?tab=2" } }
  }), GUARD_EVALUATOR_KEY);
  assert.deepEqual(await evaluate(), {
    allow: false,
    redirectTo: "/auth/login?returnTo=%2Fhome%3Ftab%3D2",
    reason: "auth-required"
  });
  assert.deepEqual(
    await page.evaluate((key) => window[key]({ guard: { policy: "public" }, context: {} }), GUARD_EVALUATOR_KEY),
    { allow: true, redirectTo: "", reason: "" }
  );
  await finish(api);

  const signedIn = await openApp({ session: SIGNED_IN });
  await signedIn.page.goto("/home");
  await expect(signedIn.page.getByTestId("home")).toHaveText("Signed in: true");
  assert.deepEqual(
    await signedIn.page.evaluate((key) => window[key]({ guard: { policy: "authenticated" }, context: {} }), GUARD_EVALUATOR_KEY),
    { allow: true, redirectTo: "", reason: "" }
  );
  await finish(signedIn);
});

test("register waits for email confirmation, and the other modes reach their requests", options, async ({ openApp }) => {
  const api = await openApp({
    routes: {
      "POST /api/register": { json: { requiresEmailConfirmation: true, username: "Ada" } },
      "POST /api/register/confirmation/resend": { json: { ok: true } },
      "POST /api/password/forgot": { json: { ok: true } },
      "POST /api/login/otp/request": { json: { ok: true } },
      "POST /api/login/otp/verify": () => {
        api.session = SIGNED_IN;
        return { json: { ok: true, username: "Ada" } };
      }
    }
  });
  const { page } = api;
  await page.goto("/auth/login?returnTo=/home&mode=register&invitationToken=invite-1");
  await expect(page.getByText("Create your account")).toBeVisible();
  // The password's rule shows before anything is typed, in the field's own line.
  await expect(page.getByText("Use at least 8 characters.")).toBeVisible();
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password", { exact: true }).fill("Correct-horse-1");
  await page.getByLabel("Confirm password", { exact: true }).fill("Different-horse-1");
  await page.getByLabel("Confirm password", { exact: true }).blur();
  await expect(page.getByText("Passwords do not match.")).toBeVisible();
  await expect(page.getByTestId("auth-submit")).toBeDisabled();
  await page.getByLabel("Confirm password", { exact: true }).fill("Correct-horse-1");
  await page.getByTestId("auth-submit").click();
  await expect(page.getByRole("heading", { level: 1, name: "Check your email" })).toBeVisible();
  // A provider that takes no code: the email is the way on.
  await expect(page.getByText("Open the email we sent to ada@example.com to finish signing up.")).toBeVisible();
  assert.deepEqual(api.requests.at(-1).body, {
    email: "ada@example.com",
    password: "Correct-horse-1",
    invitation: { token: "invite-1", source: "workspace-invite" }
  });
  await page.getByRole("button", { name: "Send it again" }).click();
  await expect.poll(() => api.requests.at(-1).key).toBe("POST /api/register/confirmation/resend");
  assert.deepEqual(api.requests.at(-1).body, { email: "ada@example.com" });
  await expect(page.getByText("We sent a new email to ada@example.com.")).toBeVisible();

  await page.getByRole("button", { name: "Use a different email" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Create your account" })).toBeVisible();
  await page.getByTestId("auth-mode-sign-in").click();
  await page.getByRole("button", { name: "Forgot password?" }).click();
  await expect(page.getByText("Reset your password")).toBeVisible();
  // The way back is named for where it goes, beside the question it answers.
  const gap = await page.locator(".switch-row").evaluate((row) => {
    const [prompt, link] = [row.querySelector("span"), row.querySelector(".v-btn")];
    return link.getBoundingClientRect().left - prompt.getBoundingClientRect().right;
  });
  assert.ok(gap >= 0 && gap <= 24, `"Sign in" sits beside "Remembered your password?" (${gap}px)`);
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByTestId("auth-submit").click();
  await expect.poll(async () => (await reports(page)).at(-1)?.message).toBe("Password reset instructions sent.");

  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Email me a sign-in code" }).click();
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByRole("button", { name: "Send one-time code" }).click();
  await expect.poll(() => api.requests.at(-1).key).toBe("POST /api/login/otp/request");
  assert.deepEqual(api.requests.at(-1).body, { email: "ada@example.com", returnTo: "/home" });
  await page.getByLabel("One-time code").fill("123456");
  await page.getByTestId("auth-submit").click();
  await waitForHome(page);
  await finish(api);
});

// The local provider: it confirms an email with the emailed code, or its link.
const CODE_CAPABILITIES = { ...CAPABILITIES, features: { ...CAPABILITIES.features, emailConfirmationCode: true } };
const CODE_SIGNED_OUT = { ...SIGNED_OUT, authCapabilities: CODE_CAPABILITIES };
const SAM_SIGNED_IN = { ...CODE_SIGNED_OUT, authenticated: true, username: "Sam", email: "sam@example.com", permissions: ["read"] };
const ADA_SIGNED_IN = { ...SAM_SIGNED_IN, username: "Ada Lovelace", email: "ada@example.com" };
// The register answer of a registration waiting for its email.
const WAITING = {
  status: 201,
  json: {
    ok: true,
    requiresEmailConfirmation: true,
    pendingRegistration: "handle-1",
    message: "Check your email to confirm the account before logging in.",
    messageCode: "auth.register.confirmEmail"
  }
};
const PENDING = { json: { ok: true, status: "pending" } };

function wrongCode() {
  return { status: 400, json: { error: "That code isn't right. Check the email and try again.", code: "auth.local.register.confirmationCodeWrong" } };
}

/** The register form, filled for sam@example.com and sent. */
async function registerSam(page) {
  await page.goto("/auth/login?mode=register&returnTo=/home");
  await page.getByLabel("Email").fill("sam@example.com");
  await page.getByLabel("Password", { exact: true }).fill("Correct-horse-1");
  await page.getByLabel("Confirm password", { exact: true }).fill("Correct-horse-1");
  await page.getByTestId("auth-submit").click();
  await expect(page.getByRole("heading", { level: 1, name: "Check your email" })).toBeVisible();
}

function bodiesOf(api, key) {
  return api.requests.filter((entry) => entry.key === key).map((entry) => entry.body);
}

test("a person signing up types the emailed code on one plain screen and is signed in, asked for no password", options, async ({ openApp }) => {
  const api = await openApp({ session: CODE_SIGNED_OUT });
  Object.assign(api.routes, {
    "POST /api/register": WAITING,
    "POST /api/register/confirmation/status": PENDING,
    "POST /api/register/confirm": (body) => {
      if (body.code !== "7KQ2M9XD") return wrongCode();
      api.session = SAM_SIGNED_IN;
      return { json: { ok: true, email: "sam@example.com", username: "Sam", message: "Your email is confirmed." } };
    }
  });
  const { page } = api;
  await registerSam(page);
  await expect(page.getByText("We sent a code and a link to sam@example.com.")).toBeVisible();
  // One field, one main button, two quiet ways out: no password, no pasted link, no competing Sign in.
  await expect(page.locator(".auth-card input:visible")).toHaveCount(1);
  await expect(page.getByLabel("Code from the email", { exact: true })).toHaveAttribute("inputmode", "text");
  await expect(page.getByLabel("Code from the email", { exact: true })).toHaveAttribute("autocomplete", "one-time-code");
  const buttons = await page.locator(".auth-card .v-btn:visible").allInnerTexts();
  assert.deepEqual(buttons.map((text) => text.trim()), ["Confirm", "Send a new code", "Use a different email"]);
  // The eighth character confirms, in any case, spaces and all.
  await page.getByLabel("Code from the email", { exact: true }).fill("7kq2 m9xd");
  await waitForHome(page);
  assert.deepEqual(bodiesOf(api, "POST /api/register/confirm"), [
    { email: "sam@example.com", pendingRegistration: "handle-1", code: "7KQ2M9XD" }
  ]);
  await finish(api);
});

test("a wrong code is refused in plain words, and the fifth says the code expired and offers Send a new code", options, async ({ openApp }) => {
  let tries = 0;
  const api = await openApp({ session: CODE_SIGNED_OUT });
  Object.assign(api.routes, {
    "POST /api/register": WAITING,
    "POST /api/register/confirmation/status": PENDING,
    "POST /api/register/confirm": () => {
      tries += 1;
      if (tries < 5) return wrongCode();
      return { status: 400, json: { error: "That code has expired. Send a new one.", code: "auth.local.register.confirmationCodeExpired" } };
    },
    "POST /api/register/confirmation/resend": { json: { ok: true, message: "If a registration is waiting for that email, a new confirmation link has been sent." } }
  });
  const { page } = api;
  await registerSam(page);
  const code = page.getByLabel("Code from the email", { exact: true });
  await code.fill("11111111");
  await expect(page.getByText("That code isn't right. Check the email and try again.")).toBeVisible();
  for (const [index, typed] of ["22222222", "33333333", "44444444"].entries()) {
    await code.fill(typed);
    await expect.poll(() => tries).toBe(index + 2);
  }
  await code.fill("55555555");
  await expect(page.getByText("That code has expired.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Send a new code" }).click();
  await expect(page.getByText("We sent a new code to sam@example.com.")).toBeVisible();
  assert.deepEqual(bodiesOf(api, "POST /api/register/confirmation/resend"), [{ email: "sam@example.com" }]);
  await expect(page.getByLabel("Code from the email", { exact: true })).toHaveValue("");
  await finish(api);
});

test("the waiting tab moves on by itself once the email is confirmed elsewhere", options, async ({ openApp }) => {
  let status = "pending";
  const api = await openApp({ session: CODE_SIGNED_OUT });
  Object.assign(api.routes, {
    "POST /api/register": WAITING,
    "POST /api/register/confirmation/status": () => ({ json: { ok: true, status } }),
    "POST /api/login": () => {
      api.session = SAM_SIGNED_IN;
      return { json: { ok: true, username: "Sam" } };
    }
  });
  const { page } = api;
  await page.clock.install();
  await registerSam(page);
  await page.clock.runFor(4_000);
  await expect.poll(() => bodiesOf(api, "POST /api/register/confirmation/status").length).toBeGreaterThan(0);
  assert.deepEqual(bodiesOf(api, "POST /api/register/confirmation/status")[0], { email: "sam@example.com", pendingRegistration: "handle-1" });
  status = "confirmed";
  await page.clock.runFor(4_000);
  await waitForHome(page);
  assert.deepEqual(bodiesOf(api, "POST /api/login"), [{ email: "sam@example.com", password: "Correct-horse-1" }]);
  await finish(api);
});

/** The routes of a page a confirmation link opens: `inspect` answers what the link confirms. */
function linkRoutes(api, inspect) {
  return {
    "POST /api/register/confirmation/inspect": { json: { ok: true, ...inspect } },
    "POST /api/register/confirmation/resend": { json: { ok: true, message: "Sent." } },
    "POST /api/register/confirm": (body) => {
      if (body.password !== "Correct-horse-1") {
        return {
          status: 400,
          json: { error: "That is not the password this registration was made with.", code: "auth.local.register.confirmationPasswordInvalid" }
        };
      }
      api.session = SAM_SIGNED_IN;
      return { json: { ok: true, email: "sam@example.com", username: "Sam" } };
    },
    "POST /api/logout": () => {
      api.session = CODE_SIGNED_OUT;
      return { json: { ok: true } };
    }
  };
}

const LINK = "/auth/login?confirmation_token=link-code&returnTo=/home";

test("a link opened while signed in as someone else offers the choice, which focus does not take away", options, async ({ openApp }) => {
  const confirming = await openApp({ session: ADA_SIGNED_IN });
  Object.assign(confirming.routes, linkRoutes(confirming, { status: "pending", email: "sam@example.com" }));
  const { page } = confirming;
  await page.goto(LINK);
  await expect(page.getByText("You're signed in as ada@example.com. This link confirms sam@example.com.")).toBeVisible();
  // Coming back to the tab checks again; a confirmation in progress is not carried off into the app.
  const reads = confirming.sessionReads;
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.getByRole("button", { name: "Confirm sam@example.com" })).toBeVisible();
  assert.equal(confirming.sessionReads, reads);
  assert.equal(new URL(page.url()).pathname, "/auth/login");

  await page.getByRole("button", { name: "Confirm sam@example.com" }).click();
  await expect(page.getByText("For your security, enter the password you just chose.")).toBeVisible();
  assert.equal(bodiesOf(confirming, "POST /api/logout").length, 1);
  await page.getByLabel("Password", { exact: true }).fill("Correct-horse-1");
  await page.getByLabel("Password", { exact: true }).press("Enter");
  await waitForHome(page);
  assert.deepEqual(bodiesOf(confirming, "POST /api/register/confirm"), [{ token: "link-code", password: "Correct-horse-1" }]);
  await finish(confirming);

  const staying = await openApp({ session: ADA_SIGNED_IN });
  Object.assign(staying.routes, linkRoutes(staying, { status: "pending", email: "sam@example.com" }));
  await staying.page.goto(LINK);
  await staying.page.getByRole("button", { name: "Stay as ada@example.com" }).click();
  await waitForHome(staying.page);
  assert.deepEqual(bodiesOf(staying, "POST /api/logout"), []);
  assert.deepEqual(bodiesOf(staying, "POST /api/register/confirm"), []);
  await finish(staying);
});

test("a link opened in a fresh browser asks once for the password, saying why; in the browser that registered it asks nothing", options, async ({ openApp }) => {
  const fresh = await openApp({ session: CODE_SIGNED_OUT });
  Object.assign(fresh.routes, linkRoutes(fresh, { status: "pending", email: "sam@example.com" }));
  await fresh.page.goto(LINK);
  await expect(fresh.page.getByText("For your security, enter the password you just chose.")).toBeVisible();
  await expect(fresh.page.locator(".auth-card input:visible")).toHaveCount(1);
  await fresh.page.getByLabel("Password", { exact: true }).fill("not it");
  await fresh.page.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(fresh.page.getByText("That isn't the password you chose. Try again.")).toBeVisible();
  await fresh.page.getByLabel("Password", { exact: true }).fill("Correct-horse-1");
  await fresh.page.getByRole("button", { name: "Confirm", exact: true }).click();
  await waitForHome(fresh.page);
  await finish(fresh);

  // The tab that registered holds the password: the link, opened in another tab of that browser, is confirmed there.
  const waiting = await openApp({ session: CODE_SIGNED_OUT });
  Object.assign(waiting.routes, { "POST /api/register": WAITING, "POST /api/register/confirmation/status": PENDING });
  await registerSam(waiting.page);
  const linkTab = await openApp({ session: CODE_SIGNED_OUT, sameBrowserAs: waiting });
  Object.assign(linkTab.routes, linkRoutes(linkTab, { status: "pending", email: "sam@example.com" }));
  Object.assign(waiting.routes, {
    "POST /api/register/confirm": (body) => {
      waiting.session = SAM_SIGNED_IN;
      linkTab.session = SAM_SIGNED_IN;
      return linkRoutes(waiting, {})["POST /api/register/confirm"](body);
    }
  });
  await linkTab.page.goto(LINK);
  await waitForHome(linkTab.page);
  await waitForHome(waiting.page);
  assert.deepEqual(bodiesOf(waiting, "POST /api/register/confirm"), [{ token: "link-code", password: "Correct-horse-1" }]);
  assert.deepEqual(bodiesOf(linkTab, "POST /api/register/confirm"), []);
  await finish(linkTab);
  await finish(waiting);
});

test("a used or expired link says so in one sentence with one button, never Register again", options, async ({ openApp }) => {
  const used = await openApp({ session: CODE_SIGNED_OUT });
  Object.assign(used.routes, linkRoutes(used, { status: "used", email: "sam@example.com" }));
  await used.page.goto(LINK);
  await expect(used.page.getByText("This link has already been used.", { exact: true })).toBeVisible();
  assert.deepEqual((await used.page.locator(".auth-card .v-btn:visible").allInnerTexts()).map((text) => text.trim()), ["Sign in"]);
  await expect(used.page.getByText(/register again/iu)).toHaveCount(0);
  await used.page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(used.page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
  await expect(used.page.getByLabel("Email")).toHaveValue("sam@example.com");
  await finish(used);

  const expired = await openApp({ session: CODE_SIGNED_OUT });
  Object.assign(expired.routes, linkRoutes(expired, { status: "expired", email: "sam@example.com" }));
  await expired.page.goto(LINK);
  await expect(expired.page.getByText("This link has expired.", { exact: true })).toBeVisible();
  assert.deepEqual((await expired.page.locator(".auth-card .v-btn:visible").allInnerTexts()).map((text) => text.trim()), ["Send a new one"]);
  await expect(expired.page.getByText(/register again/iu)).toHaveCount(0);
  await expired.page.getByRole("button", { name: "Send a new one" }).click();
  await expect(expired.page.getByText("We sent a new email to sam@example.com.")).toBeVisible();
  assert.deepEqual(bodiesOf(expired, "POST /api/register/confirmation/resend"), [{ email: "sam@example.com" }]);
  await finish(expired);
});

// Material 3 reflows actions that do not fit: on a phone, the waiting screen's quiet actions stay inside the card.
test("on a phone, the waiting screen's quiet actions stay inside the card, none clipped", options, async ({ openApp }) => {
  const api = await openApp({
    session: CODE_SIGNED_OUT,
    viewport: { width: 390, height: 844 },
    routes: { "POST /api/register": WAITING, "POST /api/register/confirmation/status": PENDING }
  });
  const { page } = api;
  await registerSam(page);
  const layout = await page.locator(".switch-row").evaluate((element) => ({
    row: element.getBoundingClientRect().toJSON(),
    overflows: element.scrollWidth > element.clientWidth,
    buttons: [...element.querySelectorAll(".v-btn")].map((button) => ({
      text: button.textContent.trim(),
      ...button.getBoundingClientRect().toJSON()
    }))
  }));
  assert.deepEqual(layout.buttons.map(({ text }) => text), ["Send a new code", "Use a different email"]);
  assert.equal(layout.overflows, false, "the row does not overflow");
  for (const button of layout.buttons) {
    assert.ok(button.left >= layout.row.left - 0.5 && button.right <= layout.row.right + 0.5, `${button.text} lies inside the row`);
    assert.ok(button.right <= 390, `${button.text} lies inside the screen`);
  }
  await finish(api);
});

test("where the server only logs its emails, forgot password and the waiting screen say no email is sent and to look in the server log", options, async ({ openApp }) => {
  const session = {
    ...SIGNED_OUT,
    authCapabilities: {
      ...CAPABILITIES,
      features: {
        ...CAPABILITIES.features,
        passwordRecovery: { request: true, complete: true, delivery: "email" },
        emailConfirmationCode: true,
        emailDelivery: "log"
      }
    }
  };
  const api = await openApp({ session });
  Object.assign(api.routes, {
    "POST /api/password/forgot": {
      json: { ok: true, message: "If an account exists for that email, password reset instructions have been sent." }
    },
    "POST /api/login": {
      status: 403,
      json: {
        error: "Confirm your email address before signing in: open the link we emailed you, or ask for a new one.",
        code: "auth.login.emailUnconfirmed"
      }
    }
  });
  const { page } = api;
  const resetLogged = "This server sends no email: the password reset link is written to the app's server log.";
  await page.goto("/auth/login?mode=forgot&returnTo=/home");
  await expect(page.getByText("Enter your email address to get a password reset link.")).toBeVisible();
  await expect(page.getByTestId("auth-email-delivery-notice")).toHaveText(resetLogged);
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByTestId("auth-submit").click();
  await expect.poll(async () => (await reports(page)).at(-1)?.message).toBe(
    "Reset requested. If an account exists for that email, its reset link is in the app's server log: this server sends no email."
  );
  // The notice stays once the request is sent.
  await expect(page.getByTestId("auth-email-delivery-notice")).toHaveText(resetLogged);

  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await signIn(page, "ada@example.com", "Correct-horse-1");
  // A sign-in to a registration this tab did not make: no code to type here, and the sentence says where the email is.
  await expect(page.getByRole("heading", { level: 1, name: "Check your email" })).toBeVisible();
  await expect(page.getByText("This server sends no email: look in the app's server log.", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Code from the email", { exact: true })).toHaveCount(0);
  await expect(page.getByTestId("auth-email-delivery-notice")).toHaveCount(0);
  await finish(api);
});

test("on staging, the waiting screen says the email is a test copy in the test inbox, not at the address typed", options, async ({ openApp }) => {
  const session = {
    ...CODE_SIGNED_OUT,
    authCapabilities: { ...CODE_CAPABILITIES, features: { ...CODE_CAPABILITIES.features, emailDelivery: "staging-redirect" } }
  };
  const api = await openApp({
    session,
    routes: {
      "POST /api/register": WAITING,
      "POST /api/register/confirmation/status": PENDING,
      "POST /api/register/confirmation/resend": {
        json: { ok: true, message: "If a registration is waiting for that email, a new confirmation link has been sent." }
      }
    }
  });
  const { page } = api;
  const testCopy = "This is a test copy: the email went to the test inbox, not to sam@example.com.";
  await registerSam(page);
  await expect(page.getByText(testCopy, { exact: true })).toBeVisible();
  await expect(page.getByText("We sent a code and a link to sam@example.com.")).toHaveCount(0);
  await expect(page.getByText("Check your email to confirm the account before logging in.")).toHaveCount(0);
  await page.getByRole("button", { name: "Send a new code" }).click();
  await expect.poll(() => bodiesOf(api, "POST /api/register/confirmation/resend")).toEqual([{ email: "sam@example.com" }]);
  await expect(page.getByText(testCopy, { exact: true })).toBeVisible();
  await finish(api);
});

test("while the app has no account, registering asks for the setup code and sends it", options, async ({ openApp }) => {
  const api = await openApp({
    session: {
      ...SIGNED_OUT,
      authCapabilities: { ...CAPABILITIES, features: { ...CAPABILITIES.features, firstAccountSetupCode: true } }
    },
    routes: {
      "POST /api/register": () => {
        api.session = SIGNED_IN;
        return { status: 201, json: { ok: true, requiresEmailConfirmation: false, username: "Ada" } };
      }
    }
  });
  const { page } = api;
  await page.goto("/auth/login?mode=register&returnTo=/home");
  await expect(page.getByTestId("auth-first-account-setup")).toContainText("This app has no account yet.");
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password", { exact: true }).fill("Correct-horse-1");
  await page.getByLabel("Confirm password", { exact: true }).fill("Correct-horse-1");
  await expect(page.getByTestId("auth-submit")).toBeDisabled();
  await page.getByLabel("Setup code").fill("ABCDE-FGHJK-MNPQR-STVWX");
  await page.getByTestId("auth-submit").click();
  await waitForHome(page);
  assert.deepEqual(api.requests.at(-1).body, {
    email: "ada@example.com",
    password: "Correct-horse-1",
    setupCode: "ABCDE-FGHJK-MNPQR-STVWX"
  });
  await finish(api);
});

test("OAuth starts at the provider and a callback finishes on the requested page or reports why it failed", options, async ({ openApp }) => {
  const start = await openApp({
    routes: { "GET /api/oauth/google/start": { contentType: "text/html", body: "<p>Provider</p>" } }
  });
  await start.page.goto("/auth/login?returnTo=/home");
  await start.page.getByRole("button", { name: "Continue with Google" }).click();
  await start.page.getByText("Provider").waitFor();
  assert.equal(start.requests.at(-1).search, "?returnTo=%2Fhome");
  await finish(start);

  const api = await openApp({
    routes: {
      "POST /api/oauth/complete": (body) => {
        api.session = SIGNED_IN;
        return { json: { ok: true, email: "ada@example.com", username: "Ada" } };
      }
    }
  });
  await api.page.goto("/auth/login?code=code-1&state=state-1&oauthProvider=google&oauthReturnTo=/home");
  await waitForHome(api.page);
  await expect(api.page.getByTestId("home")).toHaveText("Signed in: true");
  assert.deepEqual(api.requests.at(-1).body, { provider: "google", code: "code-1", state: "state-1" });
  await finish(api);

  const landed = await openApp({
    routes: {
      "POST /api/oauth/complete": () => {
        landed.session = SIGNED_IN;
        return { json: { ok: true, email: "ada@example.com" } };
      }
    }
  });
  await landed.page.goto("/home?code=code-2&oauthProvider=google");
  // The guard sends the callback to sign-in, which completes it and replaces the page with /home again.
  await landed.page.waitForURL((url) => url.pathname === "/home" && !url.searchParams.has("code"));
  await expect(landed.page.getByTestId("home")).toHaveText("Signed in: true");
  assert.equal(new URL(landed.page.url()).searchParams.has("code"), false);
  await finish(landed);

  const failed = await openApp();
  await failed.page.goto("/auth/login?error=access_denied&error_description=Denied%20by%20user&oauthProvider=google");
  await expect.poll(async () => (await reports(failed.page)).at(-1)?.message).toBe("Denied by user");
  assert.equal(new URL(failed.page.url()).search, "");
  await expect(failed.page.getByTestId("auth-submit")).toBeVisible();
  await finish(failed);
});

test("password recovery exchanges the link, clears it from the address, and updates the password", options, async ({ openApp }) => {
  const api = await openApp({
    routes: {
      "POST /api/password/recovery": { json: { ok: true } },
      "POST /api/password/reset": { json: { ok: true } }
    }
  });
  const { page } = api;
  await page.goto("/auth/reset-password#access_token=token-a&refresh_token=token-r&type=recovery");
  await expect(page.getByLabel("New password", { exact: true })).toBeVisible();
  assert.equal(new URL(page.url()).hash, "");
  assert.deepEqual(api.requests[0].body, { accessToken: "token-a", refreshToken: "token-r", type: "recovery" });
  await expect(page.getByRole("heading", { level: 1, name: "Choose a new password" })).toBeVisible();
  await expect(page.getByText("You'll sign in with this password from now on.")).toBeVisible();
  await expect(page.getByText("Use at least 8 characters.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in", exact: true })).toHaveAttribute("href", "/auth/login");

  // Update password is always offered: pressed too early, it says why beside each field and sends nothing.
  const sent = api.requests.length;
  await page.getByRole("button", { name: "Update password" }).click();
  const newPassword = page.locator(".v-input", { has: page.getByLabel("New password", { exact: true }) });
  await expect(newPassword).toHaveClass(/\bv-input--error\b/u);
  await expect(newPassword.getByText("Use at least 8 characters.")).toBeVisible();
  await page.getByLabel("New password", { exact: true }).fill("Correct-horse-1");
  await page.getByLabel("Confirm password", { exact: true }).fill("Different-horse-1");
  await expect(page.getByText("Passwords must match.")).toBeVisible();
  await page.getByRole("button", { name: "Update password" }).click();
  assert.equal(api.requests.length, sent, "a refused reset sends nothing");
  await page.getByLabel("Confirm password", { exact: true }).fill("Correct-horse-1");
  await page.getByRole("button", { name: "Update password" }).click();
  await expect(page.getByText("Password updated. Sign in with your new password.")).toBeVisible();
  assert.deepEqual(api.requests.at(-1).body, { password: "Correct-horse-1" });
  await expect(page.getByRole("link", { name: "Sign in", exact: true })).toHaveAttribute("href", "/auth/login");
  await finish(api);

  // An expired link offers a new one, and sign-in.
  const invalid = await openApp({ routes: { "POST /api/password/recovery": deny(400, "Recovery link expired.") } });
  await invalid.page.goto("/auth/reset-password?token=stale");
  await expect(invalid.page.getByText("Recovery link expired.")).toBeVisible();
  await expect(invalid.page.getByLabel("New password", { exact: true })).toHaveCount(0);
  await expect(invalid.page.getByRole("link", { name: "Send a new link" })).toHaveAttribute("href", "/auth/login?mode=forgot");
  await expect(invalid.page.getByRole("link", { name: "Sign in", exact: true })).toBeVisible();
  await finish(invalid);
});

test("a failed sign-out shows the error and retries, on a phone-sized screen", options, async ({ openApp }) => {
  let failures = 1;
  const api = await openApp({
    session: SIGNED_IN,
    viewport: { width: 390, height: 844 },
    routes: {
      "POST /api/logout": () => {
        if (failures > 0) {
          failures -= 1;
          return deny(503, "Sign-out service down.");
        }
        api.session = SIGNED_OUT;
        return { json: { ok: true } };
      }
    }
  });
  const { page } = api;
  await page.goto("/auth/signout?returnTo=/home");
  // The failure is the page's tonal error banner, with its icon, above Retry: what it means for this device is its
  // title, then the reason and what to do. No line of small text outside it repeats or carries it.
  const failure = page.getByRole("alert");
  await expect(failure.locator(".v-alert-title")).toHaveText("This device may still be signed in");
  // The banner's title is title-medium, a line under the page's headline rather than a second one.
  assert.deepEqual(
    await failure.locator(".v-alert-title").evaluate((title) => [getComputedStyle(title).fontSize, getComputedStyle(title).fontWeight]),
    ["16px", "500"]
  );
  await expect(failure).toContainText("Sign-out service down.");
  await expect(failure).toContainText("Try again before you leave this device.");
  await expect(page.getByRole("heading", { level: 1, name: "Sign-out didn't finish" })).toBeVisible();
  assert.deepEqual(
    await page.locator(".signout-content").evaluate((content) =>
      [...content.querySelectorAll("p")].filter((paragraph) => !paragraph.closest(".v-alert")).map((paragraph) => paragraph.textContent.trim())),
    [],
    "no line outside the banner"
  );
  // The way on names where it goes, with that place's icon: the app, which a device still signed in reaches. Never
  // "Sign in", and never "Back" (Material 3's guide: in-page navigation names its destination).
  const wayOn = page.getByRole("button", { name: "Go to the app" });
  await expect(wayOn).toBeVisible();
  assert.equal(await wayOn.locator(".v-icon path").getAttribute("d"), symbolPath("home"), "the app's home icon");
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /back/iu })).toHaveCount(0);
  // Retry is the page's main action, as wide as the card's content like every auth screen's.
  const widths = await page.evaluate(() => [
    document.querySelector("[data-testid='auth-signout-error']").getBoundingClientRect().width,
    [...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "Retry sign out").getBoundingClientRect().width
  ].map(Math.round));
  assert.equal(widths[1], widths[0], "Retry spans the card's content");
  const look = await failure.evaluate((element) => ({
    tonal: element.classList.contains("v-alert--variant-tonal") && element.classList.contains("text-error"),
    icon: element.querySelectorAll(".v-alert__prepend .v-icon svg").length,
    background: getComputedStyle(element).backgroundColor
  }));
  assert.deepEqual(look, { tonal: true, icon: 1, background: await roleColor(page, "error-container") });
  assert.deepEqual(await reports(page), [], "the shell shows no banner of its own for it");
  await page.getByRole("button", { name: "Retry sign out" }).click();
  await page.waitForURL("**/auth/login?returnTo=%2Fhome");
  await expect(page.locator(".login-screen--mobile")).toHaveCount(1);
  await finish(api);

  // Go to the app keeps its word: a device the failure left signed in reaches the page it came from, as sign-in
  // sends a signed-in session on.
  const stillSignedIn = await openApp({
    session: SIGNED_IN,
    viewport: { width: 390, height: 844 },
    routes: { "POST /api/logout": deny(503, "Sign-out service down.") }
  });
  await stillSignedIn.page.goto("/auth/signout?returnTo=/home");
  await stillSignedIn.page.getByRole("button", { name: "Go to the app" }).click();
  await waitForHome(stillSignedIn.page);
  await finish(stillSignedIn);
});

// Each auth screen's title starts the same distance into its card, so moving between them nothing jumps: a title never
// keeps the browser's own margin above it.
test("every auth screen's title sits at the same place in its card", options, async ({ openApp }) => {
  const api = await openApp({
    viewport: { width: 390, height: 844 },
    routes: {
      "POST /api/password/recovery": deny(400, "Recovery link expired."),
      "POST /api/logout": deny(503, "Sign-out service down.")
    }
  });
  const { page } = api;
  const offsets = {};
  for (const [path, title] of [
    ["/auth/login", "Sign in"],
    ["/auth/login?mode=forgot", "Reset your password"],
    ["/auth/reset-password?token=stale", "Choose a new password"],
    ["/auth/signout", "Sign-out didn't finish"],
    ["/auth/email-change", "Confirm your new email"]
  ]) {
    await page.goto(path);
    const heading = page.getByRole("heading", { level: 1, name: title });
    await expect(heading, path).toBeVisible();
    offsets[path] = await heading.evaluate((h1) =>
      Math.round(h1.getBoundingClientRect().top - h1.closest(".v-card").getBoundingClientRect().top)
    );
  }
  assert.equal(new Set(Object.values(offsets)).size, 1, `one offset: ${JSON.stringify(offsets)}`);
  await finish(api);
});

// On a phone every auth screen keeps Material 3's compact window margin, 16px on each side, with the brand row lined
// up with the card's text; and a title's supporting line has one type role and one distance under the title.
test("the auth screens keep the 16px compact margin, and every title's supporting line sits the same under it", options, async ({ openApp }) => {
  const api = await openApp({
    viewport: { width: 390, height: 844 },
    routes: {
      "POST /api/password/recovery": { json: { ok: true } },
      "POST /api/logout": deny(503, "Sign-out service down.")
    }
  });
  const { page } = api;
  for (const path of [
    "/auth/login",
    "/auth/reset-password#access_token=token-a&refresh_token=token-r&type=recovery",
    "/auth/signout",
    "/auth/email-change",
    "/auth/pattern/login"
  ]) {
    await page.goto(path);
    const heading = page.getByRole("heading", { level: 1 });
    await expect(heading, path).toBeVisible();
    const margins = await heading.evaluate((h1) => {
      const content = h1.closest(".v-card-text");
      const style = getComputedStyle(content);
      const box = content.getBoundingClientRect();
      const brand = document.querySelector("[data-testid='auth-brand-row'] .app-brand");
      return {
        start: Math.round(box.left + Number.parseFloat(style.paddingLeft)),
        end: Math.round(window.innerWidth - box.right + Number.parseFloat(style.paddingRight)),
        ...(brand ? { brand: Math.round(brand.getBoundingClientRect().left) } : {})
      };
    });
    assert.deepEqual(margins, path === "/auth/pattern/login" ? { start: 16, end: 16, brand: 16 } : { start: 16, end: 16 }, path);
  }

  const supporting = {};
  for (const [path, line] of [
    ["/auth/login?mode=forgot", "We will send password reset instructions to your email."],
    ["/auth/reset-password#access_token=token-a&refresh_token=token-r&type=recovery", "You'll sign in with this password from now on."]
  ]) {
    await page.goto(path);
    const text = page.getByText(line, { exact: true });
    await expect(text, path).toBeVisible();
    supporting[path] = await text.evaluate((element) => {
      const h1 = document.querySelector("h1");
      const style = getComputedStyle(element);
      return {
        gap: Math.round(element.getBoundingClientRect().top - h1.getBoundingClientRect().bottom),
        fontSize: style.fontSize,
        lineHeight: style.lineHeight
      };
    });
  }
  const [forgot, reset] = Object.values(supporting);
  assert.deepEqual(reset, forgot, JSON.stringify(supporting));
  await finish(api);
});

// A text button's label is in the primary role, as Material 3 draws it: a way back, a recovery path or a way on reads
// as an action beside the words around it, in light and dark.
test("the auth screens' text buttons have their labels in primary, in light and dark", options, async ({ openApp }) => {
  const api = await openApp({
    routes: {
      "POST /api/password/recovery": { json: { ok: true } },
      "POST /api/logout": deny(503, "Sign-out service down.")
    }
  });
  const { page } = api;
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    const colors = {};
    const read = async (key, locator) => {
      await expect(locator, key).toBeVisible();
      colors[key] = await locator.evaluate((element) => getComputedStyle(element).color);
    };
    await page.goto("/auth/login");
    await read("Forgot password?", page.getByRole("button", { name: "Forgot password?" }));
    await page.getByRole("button", { name: "Forgot password?" }).click();
    await read("forgot: Sign in", page.locator(".switch-row").getByRole("button", { name: "Sign in", exact: true }));
    await page.goto("/auth/reset-password#access_token=token-a&refresh_token=token-r&type=recovery");
    await read("reset: Sign in", page.getByRole("link", { name: "Sign in", exact: true }));
    await page.goto("/auth/signout");
    await read("sign-out: Go to the app", page.getByRole("button", { name: "Go to the app" }));
    await page.goto("/auth/email-change");
    await read("email change: Continue", page.getByRole("link", { name: "Continue" }));
    const primary = await roleColor(page, "primary");
    if (colorScheme === "light") {
      // In-page navigation to a named place carries the place's own icon (Material 3's guide): each way back to
      // sign-in has sign-in's, as Go to the app has home's.
      const icons = {};
      await page.goto("/auth/login?mode=forgot");
      icons.forgot = await page.locator(".switch-row").getByRole("button", { name: "Sign in", exact: true }).locator(".v-icon path").getAttribute("d");
      await page.goto("/auth/reset-password#access_token=token-a&refresh_token=token-r&type=recovery");
      icons.reset = await page.getByRole("link", { name: "Sign in", exact: true }).locator(".v-icon path").getAttribute("d");
      assert.deepEqual(icons, { forgot: symbolPath("login"), reset: symbolPath("login") });
    }
    assert.deepEqual(colors, Object.fromEntries(Object.keys(colors).map((key) => [key, primary])), colorScheme);
  }
  await finish(api);
});

// The app bar's account control leaves the bar's title and actions their room: an icon button around the avatar on
// compact and medium windows, and on expanded ones the name beside it, ending in an ellipsis past 12rem.
test("the account control is the avatar alone up to medium width and truncates a long name beside it on wider windows", options, async ({ openApp }) => {
  const name = "Augusta Ada King, Countess of Lovelace and First Programmer";
  const api = await openApp({ session: { ...SIGNED_IN, username: name }, viewport: { width: 768, height: 1024 } });
  const { page } = api;
  await page.goto("/home");
  const control = page.getByRole("button", { name });
  await expect(control).toBeVisible();
  assert.equal(await control.evaluate((element) => element.classList.contains("v-btn--icon")), true, "an icon button at 768");
  await expect(page.locator(".auth-profile-widget__name")).toHaveCount(0);

  await page.setViewportSize({ width: 1280, height: 900 });
  const label = page.locator(".auth-profile-widget__name");
  await expect(label).toHaveText(name);
  const shown = await label.evaluate((element) => ({
    width: element.getBoundingClientRect().width,
    truncated: element.scrollWidth > element.clientWidth,
    rem: Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
  }));
  assert.ok(shown.width <= 12 * shown.rem + 1, `the name takes at most 12rem: ${shown.width}px`);
  assert.equal(shown.truncated, true, "a long name ends in an ellipsis");
  await finish(api);
});

// WCAG 2.5.3 Label in Name: a control's name holds the text it shows, the words a person using speech input says to
// press it. Up to medium width the account control is a round button named by its aria-label, and without a picture
// its avatar shows the initials, "AF" for Ana Ferreira and "A" for the one-word ana.ferreira. axe's
// label-content-name-mismatch counts every word drawn on the screen, aria-hidden or not, so the name begins with the
// initials: "AF Ana Ferreira", "A ana.ferreira". axe judges a shown text of two letters or more; a single letter it
// leaves to a person (incomplete, axe-core's isHumanInterpretable), so for "A" the name itself is the check.
test("the account control's name holds the initials it shows on a phone and a tablet: WCAG 2.5.3 (axe label-content-name-mismatch)", options, async ({ openApp }) => {
  for (const { name, shows, axeJudges } of [
    { name: "Ana Ferreira", shows: "AF", axeJudges: true },
    { name: "ana.ferreira", shows: "A", axeJudges: false }
  ]) {
    for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }]) {
      const at = `${name} at ${viewport.width}px`;
      const api = await openApp({ session: { ...SIGNED_IN, username: name }, viewport });
      const { page } = api;
      await page.goto("/home");
      const control = page.getByRole("button", { name });
      await expect(control, `${at}: it shows the initials`).toHaveText(shows);
      await page.addScriptTag({ path: AXE_PATH });
      const audit = await control.evaluate(async (button) => {
        const results = await window.axe.run(button, { runOnly: { type: "rule", values: ["label-content-name-mismatch"] } });
        const nodes = (outcome) => outcome.flatMap((rule) => rule.nodes.map((node) => node.failureSummary ?? node.html));
        return { violations: nodes(results.violations), incomplete: nodes(results.incomplete), passed: nodes(results.passes).length };
      });
      assert.deepEqual(audit.violations, [], at);
      if (axeJudges) {
        assert.deepEqual(audit.incomplete, [], at);
        assert.equal(audit.passed, 1, `${at}: axe checked the control's name against what it shows`);
      }
      await expect(control, at).toHaveAccessibleName(`${shows} ${name}`);
      await finish(api);
    }
  }
});

// A Gravatar is asked for with d=404, so a person without one gets a 404 rather than a stock silhouette: the account
// control's avatar then shows the initials, and its name begins with them as it does without a picture.
test("the account control shows the initials when the avatar's picture fails to load", options, async ({ openApp }) => {
  const missing = "https://www.gravatar.com/avatar/0123456789abcdef?d=404&s=64";
  for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
    const at = `at ${viewport.width}px`;
    const api = await openApp({ session: SIGNED_IN, viewport });
    const { page } = api;
    await page.route("https://www.gravatar.com/**", (route) => route.fulfill({ status: 404, contentType: "text/plain", body: "" }));
    const refused = page.waitForResponse(missing);
    await page.goto(`/home?avatarUrl=${encodeURIComponent(missing)}`);
    await refused;
    const avatar = page.locator(".auth-profile-widget__activator .v-avatar");
    await expect(avatar, at).toHaveText("AL");
    await expect(avatar.locator("img"), at).toHaveCount(0);
    if (viewport.width < 960) {
      await expect(page.getByRole("button", { name: "Ada Lovelace" }), at).toHaveAccessibleName("AL Ada Lovelace");
    }
    await finish(api);
  }
});

// Material 3's segmented button: one outline, equal segments, the selected one on secondary-container with a check.
// Create account has no "Sign in" link of its own: the Sign in segment is the way back. Both modes say "Create
// account" for it, and neither adds a line under its title, so the segments stay where the pointer left them.
test("Sign in and Create account are a segmented button that stays put between them, and Create account has no way back but its segment", options, async ({ openApp }) => {
  const api = await openApp();
  const { page } = api;
  await page.goto("/auth/login");
  const group = page.getByRole("radiogroup", { name: "Sign in or create an account" });
  await expect(group).toBeVisible();
  const read = () => group.evaluate((element) => {
    const role = (name) => {
      const probe = document.body.appendChild(document.createElement("span"));
      probe.style.color = `rgb(var(--v-theme-${name}))`;
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    };
    const style = getComputedStyle(element);
    return {
      outline: [style.borderTopWidth, style.borderTopColor === role("outline"), style.borderTopLeftRadius],
      height: element.getBoundingClientRect().height,
      segments: [...element.querySelectorAll("[role=radio]")].map((segment) => {
        const segmentStyle = getComputedStyle(segment);
        return {
          name: segment.textContent.trim(),
          checked: segment.getAttribute("aria-checked"),
          width: Math.round(segment.getBoundingClientRect().width),
          check: segment.querySelectorAll(".v-btn__prepend .v-icon").length,
          filled: segmentStyle.backgroundColor === role("secondary-container"),
          type: [segmentStyle.fontSize, segmentStyle.fontWeight]
        };
      })
    };
  });
  const expected = (selected) => {
    const segments = ["Sign in", "Create account"].map((name) => ({
      name,
      checked: String(name === selected),
      check: name === selected ? 1 : 0,
      filled: name === selected,
      type: ["14px", "500"]
    }));
    return { outline: ["1px", true, "9999px"], height: 40, segments };
  };
  const withoutWidths = ({ segments, ...rest }) => ({ ...rest, segments: segments.map(({ width, ...segment }) => segment) });

  const layout = await read();
  assert.deepEqual(withoutWidths(layout), expected("Sign in"));
  assert.equal(layout.segments[0].width, layout.segments[1].width, "the segments are equal");
  const groupTop = () => group.evaluate((element) => Math.round(element.getBoundingClientRect().top));
  const signInTop = await groupTop();

  await page.getByRole("radio", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Create your account" })).toBeVisible();
  // The segments' fill changes through Vuetify's background transition.
  await expect.poll(async () => withoutWidths(await read())).toEqual(expected("Create account"));
  assert.equal(await groupTop(), signInTop, "the segmented button stays where it was");
  await expect(page.getByText("Create an account to get started.")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Create account", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
  await expect(page.getByText("Already have an account?")).toHaveCount(0);

  await page.getByRole("radio", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
  await finish(api);
});

test("every auth screen has its one h1, sign-in's included", options, async ({ openApp }) => {
  const api = await openApp({
    routes: {
      "POST /api/password/recovery": deny(400, "Recovery link expired."),
      "POST /api/logout": deny(503, "Sign-out service down.")
    }
  });
  const { page } = api;
  const heading = async (name) => {
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
    assert.equal(await page.locator("h1").count(), 1, `one h1 for ${name}`);
  };
  await page.goto("/auth/login");
  await heading("Sign in");
  await page.getByTestId("auth-mode-register").click();
  await heading("Create your account");
  await page.getByTestId("auth-mode-sign-in").click();
  await page.getByRole("button", { name: "Forgot password?" }).click();
  await heading("Reset your password");
  await page.goto("/auth/reset-password?token=stale");
  await heading("Choose a new password");
  await page.goto("/auth/signout");
  await heading("Sign-out didn't finish");
  await finish(api);
});

// Every text the page draws that reads under WCAG's contrast minimum against the background behind it (4.5:1, or 3:1
// for text of 24px, or 18.66px bold), as "text ratio:1, foreground on background". Disabled controls are exempt.
function unreadableText(page) {
  return page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    // Any computed colour (rgb(), color-mix(), oklch(), ...) as the sRGB pixel it paints.
    const pixel = (color) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
      return { r, g, b, a: a / 255 };
    };
    const over = (top, alpha, base) => ({
      r: top.r * alpha + base.r * (1 - alpha),
      g: top.g * alpha + base.g * (1 - alpha),
      b: top.b * alpha + base.b * (1 - alpha),
      a: 1
    });
    const luminance = ({ r, g, b }) => {
      const [red, green, blue] = [r, g, b].map((channel) => {
        const value = channel / 255;
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    };
    const hex = ({ r, g, b }) => `#${[r, g, b].map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("")}`;
    const exempt = "[disabled], [aria-disabled='true'], .v-btn--disabled, .v-input--disabled, script, style, template";
    const findings = new Map();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = String(node.textContent || "").replace(/\s+/gu, " ").trim();
      const element = node.parentElement;
      if (!text || !element || element.closest(exempt) || findings.has(text)) continue;
      if (!element.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true })) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const box = range.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) continue;
      // The text's opacity is every ancestor's; its background, the backgrounds behind it down to the first opaque one.
      let opacity = 1;
      let opaque = false;
      const layers = [];
      for (let current = element; current; current = current.parentElement) {
        const style = window.getComputedStyle(current);
        opacity *= Number(style.opacity);
        if (opaque) continue;
        const background = pixel(style.backgroundColor);
        if (background.a > 0) layers.push(background);
        opaque = background.a >= 1;
      }
      if (opacity < 0.01) continue;
      let background = { r: 255, g: 255, b: 255, a: 1 };
      for (const layer of layers.reverse()) background = over(layer, layer.a, background);
      const style = window.getComputedStyle(element);
      const color = pixel(style.color);
      const foreground = over(color, color.a * opacity, background);
      const [lighter, darker] = [luminance(foreground), luminance(background)].sort((left, right) => right - left);
      const ratio = (lighter + 0.05) / (darker + 0.05);
      const size = Number.parseFloat(style.fontSize);
      const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
      if (ratio < (large ? 3 : 4.5)) {
        findings.set(text, `"${text.slice(0, 60)}" ${ratio.toFixed(2)}:1, ${hex(foreground)} on ${hex(background)}`);
      }
    }
    return [...findings.values()];
  });
}

test("every auth screen's text, its field labels and hints included, reads at WCAG contrast in light and dark", options, async ({ openApp }) => {
  const api = await openApp({
    routes: {
      "POST /api/register": { json: { requiresEmailConfirmation: true, username: "Ada" } },
      "POST /api/logout": deny(503, "Sign-out service down.")
    }
  });
  const { page } = api;
  const failures = [];
  const readable = async (where) => {
    // The modes fade and move their labels in, and a button's label fades in over 0.2s: a text that stays under the
    // minimum for the whole wait is a finding. The findings are the wait's own last look; a fresh look once it had
    // settled could land at the start of a fade (a "Register" button label at 0.02 opacity read 1.00:1).
    let findings = [];
    await expect.poll(async () => (findings = await unreadableText(page)), { timeout: 5_000 }).toEqual([]).catch(() => undefined);
    failures.push(...findings.map((finding) => `${where}: ${finding}`));
  };
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    await page.goto("/auth/login");
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    await readable(`${colorScheme} sign in`);
    await page.getByLabel("Email").fill("ada@example.com");
    await readable(`${colorScheme} sign in with an email`);
    await page.getByRole("button", { name: "Forgot password?" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Reset your password" })).toBeVisible();
    await readable(`${colorScheme} reset`);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("button", { name: "Email me a sign-in code" }).click();
    await readable(`${colorScheme} one-time code`);
    await page.goto("/auth/reset-password");
    await expect(page.getByRole("heading", { level: 1, name: "Choose a new password" })).toBeVisible();
    await readable(`${colorScheme} new password`);
    await page.goto("/auth/signout");
    await expect(page.getByRole("heading", { level: 1, name: "Sign-out didn't finish" })).toBeVisible();
    await readable(`${colorScheme} failed sign-out`);
    await page.goto("/auth/login?mode=register");
    await expect(page.getByRole("heading", { level: 1, name: "Create your account" })).toBeVisible();
    await readable(`${colorScheme} register`);
    await page.getByLabel("Email").fill("ada@example.com");
    await page.getByLabel("Password", { exact: true }).fill("Correct-horse-1");
    await page.getByLabel("Confirm password", { exact: true }).fill("Correct-horse-1");
    await page.getByTestId("auth-submit").click();
    await expect(page.getByRole("heading", { level: 1, name: "Check your email" })).toBeVisible();
    await readable(`${colorScheme} confirm email`);
  }
  assert.deepEqual(failures, []);
  await finish(api);
});

test("an app's brand shows in a pane beside the card on wide windows and in a row above it on phones", options, async ({ openApp }) => {
  for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
    const at = `${viewport.width}px`;
    const api = await openApp({
      viewport,
      routes: {
        "POST /api/password/recovery": deny(400, "Recovery link expired."),
        "POST /api/logout": deny(503, "Sign-out service down.")
      }
    });
    const { page } = api;
    for (const [path, title] of [["/auth/branded/login", "Sign in"], ["/auth/branded/reset-password?token=stale", "Choose a new password"], ["/auth/branded/signout", "Sign-out didn't finish"]]) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1, name: title }), `${at} ${path}`).toBeVisible();
      const layout = await page.evaluate(() => {
        const box = (selector) => document.querySelector(selector)?.getBoundingClientRect().toJSON() || null;
        const screen = document.querySelector("[data-testid='auth-screen']");
        return {
          pane: box("[data-testid='auth-brand-pane']"),
          row: box("[data-testid='auth-brand-row']"),
          card: box("[data-testid='auth-screen'] .v-card"),
          treatment: (() => {
            const style = window.getComputedStyle(document.querySelector("[data-testid='auth-screen'] .v-card"));
            return { shadow: style.boxShadow, border: style.borderTopWidth, background: style.backgroundColor };
          })(),
          screenBackground: window.getComputedStyle(screen).backgroundColor,
          paneBackground: (() => {
            const pane = document.querySelector("[data-testid='auth-brand-pane']");
            return pane ? window.getComputedStyle(pane).backgroundColor : null;
          })(),
          h1s: document.querySelectorAll("h1").length,
          overflow: screen.scrollWidth - screen.clientWidth
        };
      });
      assert.equal(layout.h1s, 1, `${at} ${path}: the brand adds no heading`);
      // Vuetify's flat variant computes as zero-size shadow layers: every offset, blur and spread is 0.
      const shadowSizes = layout.treatment.shadow === "none" ? [] : layout.treatment.shadow.replace(/rgba?\([^)]*\)/gu, "").match(/-?[\d.]+px/gu) || [];
      assert.deepEqual(shadowSizes.filter((size) => Number.parseFloat(size) !== 0), [], `${at} ${path}: the card has no shadow (${layout.treatment.shadow})`);
      assert.equal(layout.treatment.border, "0px", `${at} ${path}: the card has no outline`);
      assert.ok(layout.overflow <= 0, `${at} ${path}: no sideways scroll`);
      if (viewport.width >= 960) {
        assert.equal(layout.row, null, `${at} ${path}: no compact row`);
        await expect(page.getByTestId("fixture-brand-pane")).toBeVisible();
        assert.equal(Math.round(layout.pane.left), 0, `${at} ${path}: the pane starts at the window's edge`);
        assert.equal(Math.round(layout.pane.height), viewport.height, `${at} ${path}: the pane fills the height`);
        assert.ok(layout.card.left >= layout.pane.right, `${at} ${path}: the card is beside the pane`);
        // A calm surface tone: the screen's one focal point in colour stays its main action.
        assert.equal(layout.paneBackground, await roleColor(page, "surface-container"), `${at} ${path}: the pane is a surface`);
        assert.notEqual(layout.treatment.background, layout.screenBackground, `${at} ${path}: the card's tone sets it off the screen`);
      } else {
        assert.equal(layout.pane, null, `${at} ${path}: no pane`);
        await expect(page.getByTestId("fixture-brand-row")).toBeVisible();
        assert.ok(layout.row.bottom <= layout.card.top + 1, `${at} ${path}: the row is above the card`);
        assert.equal(Math.round(layout.card.width), viewport.width, `${at} ${path}: the card is full-bleed`);
        assert.ok(Math.round(layout.card.bottom) >= viewport.height, `${at} ${path}: the card fills the rest`);
      }
    }
    // Without a brand there is neither.
    await page.goto("/auth/login");
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    await expect(page.getByTestId("auth-brand-pane")).toHaveCount(0);
    await expect(page.getByTestId("auth-brand-row")).toHaveCount(0);
    await finish(api);
  }
});

// A medium window is not a stretched phone: the card keeps its width, centred under the brand row and lined up with it.
// On every window the card is a container on the screen's surface, lighter than it in dark and darker in light, and it
// keeps its top as the mode changes, so nothing moves under the pointer that changed it.
test("the card keeps its width on a tablet, sits on the surface in light and dark, and keeps its top across modes", options, async ({ openApp }) => {
  const card = (page) => page.evaluate(() => {
    const box = (selector) => document.querySelector(selector)?.getBoundingClientRect().toJSON() || null;
    const screen = document.querySelector("[data-testid='auth-screen']");
    return {
      card: box("[data-testid='auth-screen'] .v-card"),
      row: box("[data-testid='auth-brand-row']"),
      cardBackground: getComputedStyle(document.querySelector("[data-testid='auth-screen'] .v-card")).backgroundColor,
      screenBackground: getComputedStyle(screen).backgroundColor
    };
  });
  const tablet = await openApp({ viewport: { width: 768, height: 1024 } });
  await tablet.page.goto("/auth/branded/login");
  await expect(tablet.page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
  const medium = await card(tablet.page);
  assert.equal(Math.round(medium.card.width), 520, "the card keeps its width");
  assert.ok(Math.abs(medium.card.left - (768 - medium.card.right)) <= 1, "the card is centred");
  assert.ok(medium.row.bottom <= medium.card.top + 1, "the brand row is above the card");
  assert.ok(Math.abs(medium.row.left - medium.card.left) <= 1, "the brand row lines up with the card");
  await finish(tablet);

  const wide = await openApp();
  const { page } = wide;
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    await page.goto("/auth/login");
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    const signIn = await card(page);
    assert.deepEqual(
      [signIn.screenBackground, signIn.cardBackground],
      [await roleColor(page, "surface"), await roleColor(page, "surface-container-low")],
      `${colorScheme}: the card is a container on the surface`
    );
    await page.getByRole("button", { name: "Forgot password?" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Reset your password" })).toBeVisible();
    assert.equal(Math.round((await card(page)).card.top), Math.round(signIn.card.top), `${colorScheme}: the card keeps its top`);
  }
  await finish(wide);
});

// The submit follows the fields it sends; the providers are the other way in, after an "or", each button with its
// provider's own mark as the provider publishes it (Google's in its four colours), not an icon in the label's colour.
test("sign in and create account put their submit right after the fields, then the other ways in after an or, with Google's own mark", options, async ({ openApp }) => {
  const api = await openApp();
  const { page } = api;
  for (const [path, submit, provider] of [
    ["/auth/login", "Sign in", "Continue with Google"],
    ["/auth/login?mode=register", "Create account", "Continue with Google"]
  ]) {
    await page.goto(path);
    const google = page.getByRole("button", { name: provider });
    await expect(google).toBeVisible();
    const order = await page.evaluate(() => {
      const top = (element) => element?.getBoundingClientRect().top ?? null;
      const submit = document.querySelector("[data-testid='auth-submit']");
      const divider = document.querySelector("[data-testid='auth-oauth-divider']");
      const providers = document.querySelector(".oauth-actions");
      return { submit: top(submit), divider: top(divider), providers: top(providers), or: divider?.textContent.trim() };
    });
    assert.equal(order.or, "or", `${path}: an "or" sets the providers apart`);
    assert.ok(order.submit < order.divider && order.divider < order.providers, `${path}: ${submit}, then "or", then the providers`);
    const fills = await google.evaluate((button) => [...button.querySelectorAll("svg path")].map((path) => path.getAttribute("fill")));
    assert.deepEqual(new Set(fills), new Set(["#4285F4", "#34A853", "#FBBC05", "#EA4335"]), `${path}: Google's own mark`);
    await expect(page.getByRole("button", { name: submit, exact: true }), path).toBeVisible();
  }

  // Sign in's emailed code is another way in: after the "or", named by where the code comes from.
  await page.goto("/auth/login");
  await expect(page.getByRole("button", { name: "Email me a sign-in code" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Use one-time code" })).toHaveCount(0);
  const below = await page.evaluate(() => {
    const divider = document.querySelector("[data-testid='auth-oauth-divider']").getBoundingClientRect().bottom;
    const button = [...document.querySelectorAll("button")].find((element) => element.textContent.trim() === "Email me a sign-in code");
    return button.getBoundingClientRect().top >= divider;
  });
  assert.equal(below, true, "the emailed code comes after the or");
  // The remember choice names what it keeps, the account the next visit welcomes back, and no control but the Email
  // field has "Email" in its name: an app's browser test finds that field with Playwright's inexact
  // getByLabel("Email"), as shell-web's environment banner leaves it to the field alone.
  await expect(page.getByRole("checkbox", { name: "Remember me on this device" })).toBeVisible();
  for (const path of ["/auth/login", "/auth/login?mode=register", "/auth/login?mode=forgot"]) {
    await page.goto(path);
    await expect(page.getByLabel("Email"), path).toHaveCount(1);
    await expect(page.getByLabel("Email"), path).toHaveAttribute("type", "email");
  }

  // A new password's rule belongs to its own field: the next field starts clearly after it.
  await page.goto("/auth/login?mode=register");
  await expect(page.getByText("Use at least 8 characters.")).toBeVisible();
  const gap = await page.evaluate(() => {
    const messages = [...document.querySelectorAll(".v-messages__message")];
    const hint = messages.find((element) => element.textContent.trim() === "Use at least 8 characters.");
    const inputs = [...document.querySelectorAll(".v-input")];
    const confirm = inputs.find((input) => input.querySelector("label")?.textContent.trim() === "Confirm password");
    return Math.round(confirm.querySelector(".v-field").getBoundingClientRect().top - hint.getBoundingClientRect().bottom);
  });
  assert.ok(gap >= 8, `the rule sits with Password, ${gap}px above Confirm password`);
  await finish(api);
});

// Material 3's exact sizes: every button 40dp tall (the guide's Exact sizes; a full-width submit too) and every
// outlined text field 56dp. The remember choice has Material 3's 40dp state layer in a row at least 48px tall, and
// says what it keeps and what it doesn't. An outlined button's outline is the outline role, as the fields' and the
// segmented button's, never its label's colour, in light and dark.
test("the auth screens' buttons are 40dp and fields 56dp, the remember choice explains itself, and outlines are the outline role", options, async ({ openApp }) => {
  const api = await openApp({
    routes: {
      "POST /api/password/recovery": { json: { ok: true } },
      "POST /api/logout": deny(503, "Sign-out service down.")
    }
  });
  const { page } = api;
  for (const [path, fields] of [
    ["/auth/login", [56]],
    ["/auth/login?mode=register", [56]],
    ["/auth/login?mode=forgot", [56]],
    ["/auth/reset-password#access_token=token-a&refresh_token=token-r&type=recovery", [56]],
    ["/auth/signout", []]
  ]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 }), path).toBeVisible();
    await expect(page.locator(".v-card .v-btn").first(), path).toBeVisible();
    const sizes = await page.evaluate(() => {
      const heights = (selector) => [...new Set([...document.querySelectorAll(selector)].map((element) => Math.round(element.getBoundingClientRect().height)))];
      // The Sign in and Create account switch is one 40dp segmented button: its segments sit inside its outline.
      return {
        buttons: heights(".v-card .v-btn:not(.v-btn--icon, [role='radio']), .v-card [data-testid='auth-mode-switch']"),
        fields: heights(".v-card .v-field")
      };
    });
    assert.deepEqual(sizes, { buttons: [40], fields }, path);
  }

  await page.goto("/auth/login");
  const remember = page.getByRole("checkbox", { name: "Remember me on this device" });
  await expect(remember).toHaveAccessibleDescription("Shows your account here next time you sign in. It doesn't keep you signed in.");
  // Its hint starts where its label does, as a checkbox's supporting text does, close under it, and Sign in keeps a
// group's distance from it.
  const target = await remember.evaluate((input) => {
    const control = input.closest(".v-selection-control");
    const layer = control.querySelector(".v-selection-control__input").getBoundingClientRect();
    const textBox = (element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect();
    };
    const hint = textBox(input.closest(".v-input").querySelector(".v-messages__message"));
    const submit = document.querySelector("[data-testid='auth-submit']").getBoundingClientRect();
    return {
      layer: [Math.round(layer.width), Math.round(layer.height)],
      row: Math.round(control.getBoundingClientRect().height) >= 48,
      hintLined: Math.round(hint.left) === Math.round(textBox(control.querySelector(".v-label")).left),
      // Nearer its label than Sign in, as a field's message line is to its field; Sign in a group's 24px away.
      nearLabel: (hint.top - textBox(control.querySelector(".v-label")).bottom) * 2 <= submit.top - hint.bottom,
      // Measured box to box, as Material 3 spaces components: a glyph may overhang its line by a pixel.
      submitGap: Math.round(submit.top - input.closest(".v-input").querySelector(".v-messages").getBoundingClientRect().bottom) >= 24
    };
  });
  assert.deepEqual(target, { layer: [40, 40], row: true, hintLined: true, nearLabel: true, submitGap: true });

  for (const colorScheme of ["light", "dark"]) {
    // Loaded in the scheme, as the file's other light and dark checks are, so no read meets the theme mid-switch.
    await page.emulateMedia({ colorScheme });
    await page.goto("/auth/login");
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    const outline = await roleColor(page, "outline");
    const borders = {};
    for (const name of ["Continue with Google", "Email me a sign-in code"]) {
      borders[name] = await page.getByRole("button", { name }).evaluate((button) => getComputedStyle(button).borderTopColor);
    }
    borders.switch = await page.getByTestId("auth-mode-switch").evaluate((element) => getComputedStyle(element).borderTopColor);
    assert.deepEqual(borders, { "Continue with Google": outline, "Email me a sign-in code": outline, switch: outline }, colorScheme);
  }
  await finish(api);
});

// The auth-surface pattern's own pages, as an app copies them: each renders the app's view wrapper, which puts the
// app's name (AppBrand.vue, "Reading Room") in the brand slot, so every screen says which app it signs in to.
test("the auth-surface pattern's sign-in, reset and sign-out pages show the app's name", options, async ({ openApp }) => {
  for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
    const at = `${viewport.width}px`;
    const api = await openApp({
      viewport,
      routes: {
        "POST /api/password/recovery": deny(400, "Recovery link expired."),
        "POST /api/logout": deny(503, "Sign-out service down.")
      }
    });
    const { page } = api;
    for (const [path, title] of [["/auth/pattern/login", "Sign in"], ["/auth/pattern/reset-password?token=stale", "Choose a new password"], ["/auth/pattern/signout", "Sign-out didn't finish"]]) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1, name: title }), `${at} ${path}`).toBeVisible();
      const holder = page.getByTestId(viewport.width >= 960 ? "auth-brand-pane" : "auth-brand-row");
      await expect(holder.getByTestId("app-brand"), `${at} ${path}`).toHaveText("Reading Room");
      await expect(page.getByTestId("app-brand"), `${at} ${path}: one brand`).toHaveCount(1);
      await expect(page.getByRole("heading", { level: 1 }), `${at} ${path}: the brand adds no heading`).toHaveCount(1);
      if (viewport.width >= 960) {
        // The card's top lines up with the app's identity at the top of the pane beside it.
        const tops = await page.evaluate(() => [
          document.querySelector(".v-card").getBoundingClientRect().top,
          document.querySelector(".app-brand__identity").getBoundingClientRect().top
        ].map(Math.round));
        assert.equal(tops[0], tops[1], `${at} ${path}: card and identity tops ${tops.join(", ")}`);
        // The line about the app is a quiet supporting line, well under the card's title, so the screen's message
        // (a failed sign-out's above all) keeps the eye.
        const tagline = await page.locator(".app-brand__tagline").evaluate((line) => {
          const style = getComputedStyle(line);
          return { fontSize: style.fontSize, color: style.color, belowTitle: Number.parseFloat(style.fontSize) < Number.parseFloat(getComputedStyle(document.querySelector("h1")).fontSize) };
        });
        assert.deepEqual(tagline, { fontSize: "16px", color: await roleColor(page, "on-surface-variant"), belowTitle: true }, `${at} ${path}`);
      }
    }
    await finish(api);
  }
});

test("an app whose accounts are by invitation offers Register only to an invited person", options, async ({ openApp }) => {
  const invitationOnly = {
    ...SIGNED_OUT,
    authCapabilities: { ...CAPABILITIES, features: { ...CAPABILITIES.features, password: { login: true, register: true, selfRegister: false } } }
  };
  const api = await openApp({ session: invitationOnly });
  const { page } = api;
  await page.goto("/auth/login");
  await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
  // Sign in alone is no choice: no segmented button.
  await expect(page.getByTestId("auth-mode-switch")).toHaveCount(0);
  await page.goto("/auth/login?invitationToken=invite-for-bea");
  await expect(page.getByTestId("auth-mode-sign-in")).toBeVisible();
  await expect(page.getByTestId("auth-mode-register")).toBeVisible();
  await finish(api);
});

test("on a short window the sign-in card keeps its full height and the screen scrolls to its last button, in both tabs", options, async ({ openApp }) => {
  const api = await openApp({ viewport: { width: 1280, height: 420 } });
  const { page } = api;
  for (const mode of ["login", "register"]) {
    await page.goto(`/auth/login?returnTo=/home&mode=${mode}`);
    const google = page.getByRole("button", { name: "Continue with Google" });
    await expect(google).toBeAttached();
    const card = await page.locator(".auth-card").evaluate((element) => ({ height: element.clientHeight, content: element.scrollHeight }));
    assert.ok(card.content <= card.height + 1, `${mode}: the card is as tall as its content (${card.height}px for ${card.content}px), nothing clipped`);
    await google.scrollIntoViewIfNeeded();
    await expect(google).toBeInViewport();
  }
  await finish(api);
});
