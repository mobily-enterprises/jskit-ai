import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { expect, otherSite, test as base } from "../../../tooling/testUtils/browserTest.mjs";

// The real sign-in page, with the real auth routes, auth policy and local auth behind its /api, all with
// AUTH_COOKIE_SAME_SITE=strict: fixtures/sign-in/vite.strict.config.mjs. The Google stand-in and the webmail page are on
// the other site (the host's other loopback name), and the way back from either starts on its own page (the stand-in's
// Continue button, the webmail's link), so it is a cross-site navigation, on which a browser sends no SameSite=Strict
// cookie. (Chromium still sends them when the provider only redirects the app's own navigation back, without a page of
// its own.)
const options = { tag: "@auth-web-browser-integration" };
const STRICT = Object.freeze({ AUTH_COOKIE_SAME_SITE: "strict" });
const PASSWORD = "correct horse battery staple";
const SESSION_COOKIES = ["_csrf", "jskit_local_access_token", "jskit_local_refresh_token"];

async function call(url, init) {
  const response = await fetch(url, init);
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

// The stack, started once per worker on the app's address, before the file's first test and outside every test's time
// limit, and stopped with the fixture app. The browser is Playwright's: each test opens its own contexts, which close
// when it ends.
const test = base.extend({
  stack: [async ({ vite }, use) => {
    const appUrl = vite.baseURL;
    const issuerUrl = otherSite(appUrl);
    const json = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    await call(`${appUrl}/__auth-stack`, json({ appUrl, otherSiteUrl: issuerUrl, env: STRICT }));
    await use(Object.freeze({
      appUrl,
      issuerUrl,
      /** What reached the app's server since the last forgetApiRequests(): each request with the names of its cookies. */
      apiRequests: () => call(`${appUrl}/__auth-stack/requests`),
      forgetApiRequests: () => call(`${appUrl}/__auth-stack/requests`, { method: "DELETE" }),
      register: (account) => call(`${appUrl}/__auth-stack/register`, json(account)),
      /** A webmail page on the other site, with one link into the app. */
      webmail: (link) => `${issuerUrl}/__auth-stack/webmail?link=${encodeURIComponent(link)}`
    }));
  }, { scope: "worker" }]
});
test.use({ fixtureApp: { fixtureRoot: fileURLToPath(new URL("../fixtures/sign-in/", import.meta.url)), configFile: "vite.strict.config.mjs" } });
test.describe.configure({ timeout: 120_000 });

// The app's /home after the page load that brought the browser there: a sign-in, the provider's redirect back or
// another site's link replaces the page, and a page load waits under the navigation timeout, not expect's 5 s, which
// is too short for a whole page load while many browser test files run at once.
function waitForHome(stack, page) {
  return page.waitForURL((url) => url.origin === new URL(stack.appUrl).origin && url.pathname === "/home");
}

function cookieNames(header) {
  return String(header || "").split(";").map((pair) => pair.split("=")[0].trim()).filter(Boolean).sort();
}

/** A browser of its own, which records every page it loads with the headers it sent. */
async function openBrowser({ browser }) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.setDefaultNavigationTimeout(60_000);
  const documents = [];
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (request.resourceType() === "document") {
      documents.push({ url: new URL(request.url()), headers: request.allHeaders() });
    }
  });
  return { context, page, documents, errors };
}

/** The headers of the one page load of the app that `matches` its address. */
async function appDocument(stack, documents, matches) {
  const loads = documents.filter(({ url }) => url.origin === new URL(stack.appUrl).origin && matches(url));
  assert.equal(loads.length, 1, `page loads: ${documents.map(({ url }) => url.href).join(", ")}`);
  return loads[0].headers;
}

async function apiRequest(stack, key) {
  const apiRequests = await stack.apiRequests();
  const requests = apiRequests.filter((request) => request.key === key);
  assert.equal(requests.length > 0, true, `no ${key} among ${apiRequests.map((request) => request.key).join(", ")}`);
  return requests;
}

test("with strict cookies, Google sign-in comes back from the provider's site and completes on the login page", options, async ({ browser, stack }) => {
  const { context, page, documents, errors } = await openBrowser({ browser });
  const attemptSetCookies = [];
  page.on("response", (response) => {
    if (new URL(response.url()).pathname === "/api/oauth/google/start") {
      attemptSetCookies.push(response.headersArray());
    }
  });
  await stack.forgetApiRequests();
  await page.goto(`${stack.appUrl}/auth/login?returnTo=/home`);
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await page.waitForURL((url) => url.href.startsWith(stack.issuerUrl));
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await waitForHome(stack, page);
  await expect(page.getByTestId("home")).toHaveText("Signed in: true");
  assert.equal(new URL(page.url()).pathname, "/home");

  // The start set the attempt cookie Strict, before the browser left for the provider.
  const [startHeaders] = await Promise.all(attemptSetCookies);
  const attemptCookie = startHeaders.find(({ name, value }) => name.toLowerCase() === "set-cookie" &&
    value.startsWith("jskit_local_oauth_attempt="));
  assert.match(attemptCookie.value, /; SameSite=Strict(;|$)/u);

  // The way back to the login page started on the provider's page, a cross-site navigation, so it carried none of the
  // app's cookies: neither the attempt nor the CSRF secret the login page had been given.
  const back = await appDocument(stack, documents, (url) => url.pathname === "/auth/login" && url.searchParams.has("code"));
  assert.equal(back["sec-fetch-site"], "cross-site");
  assert.deepEqual(cookieNames(back.cookie), []);
  // The page's own same-origin POST carried the attempt, which completed the sign-in.
  assert.deepEqual((await apiRequest(stack, "POST /api/oauth/complete")).map(({ cookies }) => cookies), [
    ["_csrf", "jskit_local_oauth_attempt"]
  ]);
  assert.deepEqual((await apiRequest(stack, "GET /api/session")).at(-1).cookies, SESSION_COOKIES);

  const kept = (await context.cookies(stack.appUrl)).map(({ name, sameSite }) => [name, sameSite]);
  assert.deepEqual(kept.sort(), SESSION_COOKIES.map((name) => [name, "Strict"]));
  assert.deepEqual(errors, []);
});

test("with strict cookies, a link from another site opens the app signed in by the page's own requests", options, async ({ browser, stack }) => {
  await stack.register({ email: "grace@example.com", password: PASSWORD });
  const webmail = stack.webmail(`${stack.appUrl}/home`);
  const { page, documents, errors } = await openBrowser({ browser });
  await page.goto(`${stack.appUrl}/auth/login?returnTo=/home`);
  await page.getByLabel("Email").fill("grace@example.com");
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByTestId("auth-submit").click();
  await waitForHome(stack, page);
  await expect(page.getByTestId("home")).toHaveText("Signed in: true");

  await stack.forgetApiRequests();
  documents.length = 0;
  await page.goto(webmail);
  await page.getByRole("link", { name: "Open your account" }).click();
  await waitForHome(stack, page);
  await expect(page.getByTestId("home")).toHaveText("Signed in: true");
  // The link's page load came from another site and carried no Strict cookie ...
  const landing = await appDocument(stack, documents, (url) => url.pathname === "/home");
  assert.equal(landing["sec-fetch-site"], "cross-site");
  assert.deepEqual(cookieNames(landing.cookie), []);
  // ... and the page's own requests carried them all, so the person is signed in.
  for (const { cookies } of await apiRequest(stack, "GET /api/session")) {
    assert.deepEqual(cookies, SESSION_COOKIES);
  }

  // A page load the person starts in the app carries them, so the empty Cookie header above is SameSite at work.
  documents.length = 0;
  await page.goto(`${stack.appUrl}/home`);
  await expect(page.getByTestId("home")).toHaveText("Signed in: true");
  const typed = await appDocument(stack, documents, (url) => url.pathname === "/home");
  assert.equal(typed["sec-fetch-site"], "none");
  assert.deepEqual(cookieNames(typed.cookie), SESSION_COOKIES);
  assert.deepEqual(errors, []);
});
