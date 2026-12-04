import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { expect, otherSite, test as base } from "../../../tooling/testUtils/browserTest.mjs";

// The real sign-in page and app, with the real auth routes, auth policy and local auth behind its /api, trusting a pass
// issuer whose page is on the other site (the host's other loopback name): fixtures/sign-in/vite.pass.config.mjs. The
// issuer's page posts a pass to the app's pass sign-in route as a form, as an issuer opening the app for its person does.
// Cookies are SameSite=Strict, the setting under which a cross-site arrival carries the fewest.
const options = { tag: "@auth-web-browser-integration" };
const STRICT = Object.freeze({ AUTH_COOKIE_SAME_SITE: "strict" });
const SESSION_COOKIES = ["jskit_local_access_token", "jskit_local_refresh_token"];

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
    await call(`${appUrl}/__auth-stack`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appUrl, otherSiteUrl: issuerUrl, env: STRICT })
    });
    await use(Object.freeze({
      appUrl,
      /** A pass the issuer signs for `subject`, with `overrides` such as `{ now }`. */
      async pass(subject, overrides = {}) {
        const { pass } = await call(`${appUrl}/__auth-stack/pass`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ subject, ...overrides })
        });
        return pass;
      },
      /** The issuer's page on the other site, which posts `pass` to the app as soon as it loads. */
      issuerPage: (pass) => `${issuerUrl}/__auth-stack/issuer?pass=${encodeURIComponent(pass)}`
    }));
  }, { scope: "worker" }]
});
test.use({ fixtureApp: { fixtureRoot: fileURLToPath(new URL("../fixtures/sign-in/", import.meta.url)), configFile: "vite.pass.config.mjs" } });
test.describe.configure({ timeout: 120_000 });

function cookieNames(header) {
  return String(header || "").split(";").map((pair) => pair.split("=")[0].trim()).filter(Boolean).sort();
}

/** A browser of its own, which records every page it loads with the method and headers it sent. */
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
      documents.push({ url: new URL(request.url()), method: request.method(), headers: request.allHeaders() });
    }
  });
  return { context, page, documents, errors };
}

test("a pass the issuer's page posts from another site signs its person in on the app, with no password", options, async ({ browser, stack }) => {
  const pass = await stack.pass("ada@example.com");
  const issuerPage = stack.issuerPage(pass);
  const { context, page, documents, errors } = await openBrowser({ browser });

  await page.goto(issuerPage);
  await expect(page.getByTestId("home")).toHaveText("Signed in: true");
  assert.equal(new URL(page.url()).pathname, "/home");

  // The pass arrived as a cross-site form post, carrying none of the app's cookies, and set the session's.
  const posts = documents.filter(({ url, method }) => method === "POST" && url.pathname === "/api/login/pass");
  assert.equal(posts.length, 1);
  const postHeaders = await posts[0].headers;
  assert.equal(postHeaders["sec-fetch-site"], "cross-site");
  assert.deepEqual(cookieNames(postHeaders.cookie), []);
  const kept = (await context.cookies(stack.appUrl)).filter(({ name }) => SESSION_COOKIES.includes(name));
  assert.deepEqual(kept.map(({ name, sameSite, httpOnly }) => [name, sameSite, httpOnly]).sort(),
    SESSION_COOKIES.map((name) => [name, "Strict", true]));
  assert.deepEqual(errors, []);
});

test("the same pass posted again, from another browser, and an expired pass land on the sign-in page saying why", options, async ({ browser, stack }) => {
  const pass = await stack.pass("ada@example.com");
  const first = await openBrowser({ browser });
  await first.page.goto(stack.issuerPage(pass));
  await expect(first.page.getByTestId("home")).toHaveText("Signed in: true");

  // The sign-in page reports why to the shell, whose banner shows it (the fixture's shell keeps the reports).
  const { context, page, errors } = await openBrowser({ browser });
  const lastReport = () => page.evaluate(() => window.authFixture.reports.at(-1)?.message);
  await page.goto(stack.issuerPage(pass));
  await page.waitForURL((url) => url.pathname === "/auth/login");
  await expect.poll(lastReport).toBe("This sign-in pass was already used. Open the app again from where you came.");

  await page.goto(stack.issuerPage(await stack.pass("ada@example.com", { now: Date.now() - 91_000 })));
  await page.waitForURL((url) => url.pathname === "/auth/login");
  await expect.poll(lastReport).toBe("This sign-in pass has expired. Open the app again from where you came.");

  const signedIn = (await context.cookies(stack.appUrl)).filter(({ name }) => SESSION_COOKIES.includes(name));
  assert.deepEqual(signedIn, []);
  assert.deepEqual(errors, []);
});
