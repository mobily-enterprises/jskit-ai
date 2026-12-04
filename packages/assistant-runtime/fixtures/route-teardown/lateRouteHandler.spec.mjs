// Run by test/browserFixtureTeardown.browser.test.js as a Playwright run of its own (playwright.config.mjs beside it),
// outside test/ so no run takes it as a spec of its own: each test ends while its route handler still holds a response
// it fetched, as a re-read the app starts just before a test ends does, so the test's teardown meets a handler in
// flight: on a page of Playwright's own `page` fixture, and on one the test opened itself.
import { fileURLToPath } from "node:url";
import { test } from "../../../../tooling/testUtils/browserTest.mjs";

test.use({ fixtureApp: { fixtureRoot: fileURLToPath(new URL("../settings/", import.meta.url)) } });

/** Holds a route on `page` until its context closes, then answers it: the test ends while the handler still runs. */
async function holdRouteAtTestEnd(page) {
  const closed = new Promise((resolve) => page.context().once("close", resolve));
  let fetched;
  const inFlight = new Promise((resolve) => { fetched = resolve; });
  await page.route("**/index.html", async (route) => {
    const response = await route.fetch();
    fetched();
    // Holds the handler until the test's context closes (its close event); the 2 s timer racing it only ends a
    // teardown that waits for running handlers, so it is no fixed wait.
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
    await route.fulfill({ response, body: await response.text() });
  });
  page.goto("/index.html").catch(() => {});
  await inFlight;
}

test("a route handler of the page fixture still holding its fetched response when the test ends", async ({ page }) => {
  await holdRouteAtTestEnd(page);
});

test("a route handler of a page the test opened still holding its fetched response when the test ends", async ({ browser, baseURL }) => {
  await holdRouteAtTestEnd(await browser.newPage({ baseURL }));
});
