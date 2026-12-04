import { test as base } from "@playwright/test";
import { expect, expectMenuClosed } from "./browserExpect.mjs";
import { FIXTURE_SERVER_START_TIMEOUT_MS, startViteFixture, stopProcess } from "./fixtureServer.mjs";

// JSKIT's own browser tests (`*.browser.test.js`) are Playwright specs, run by the repository's playwright.config.mjs,
// which is an app's `browserTestConfig()` with `server: null`: an app's specs reach the app its config starts, while a
// JSKIT package's specs each serve the fixture app they test. A spec file names it once, with
// `test.use({ fixtureApp: { fixtureRoot } })` (startViteFixture's options); Playwright starts it once per worker, before
// the file's first test and outside every test's time limit, gives it to the tests as `vite` (`baseURL`, `port`,
// `readOutput()`), makes its URL the tests' `baseURL`, so `page.goto("/")` opens it, and stops it when the worker ends.
// Files with different fixture apps never share a worker, so each worker serves one.
//
// The browser is Playwright's own: the `page` and `context` fixtures, or `browser.newPage()` and `browser.newContext()`
// for a test that opens several pages or contexts. A context a test opens itself is closed when the test ends, as
// Playwright closes its own `context`; every route handler of each context and page is removed first, so a handler still
// running then (a re-read the app started, a fetched response not yet read) ends quietly instead of failing a later
// test. A test never calls `browser.close()`: the browser is the worker's.
//
// `after(fn)` runs `fn` when the test ends, after its contexts are closed, even when it failed or timed out, as
// node:test's `t.after()` did: a check that every page error was expected, or a gate a held request waits on.

/** Removes the route handlers of `context` and of each of its pages, letting the ones still running end quietly. */
async function unrouteEverything(context) {
  await Promise.all([context, ...context.pages()].map((owner) => owner.unrouteAll({ behavior: "ignoreErrors" })));
}

const test = base.extend({
  // The fixture app a spec file serves, as startViteFixture's options; none for a file that starts its own servers.
  fixtureApp: [null, { scope: "worker", option: true }],

  vite: [async ({ fixtureApp }, use) => {
    if (!fixtureApp) {
      await use(null);
      return;
    }
    const vite = await startViteFixture(fixtureApp);
    try {
      await use(vite);
    } finally {
      await stopProcess(vite);
    }
  }, { scope: "worker", timeout: FIXTURE_SERVER_START_TIMEOUT_MS }],

  baseURL: async ({ baseURL, vite }, use) => {
    await use(vite ? vite.baseURL : baseURL);
  },

  // eslint-disable-next-line no-empty-pattern -- Playwright reads a fixture's dependencies from its parameter list: none.
  after: async ({}, use) => {
    const callbacks = [];
    await use((callback) => {
      callbacks.push(callback);
    });
    const errors = [];
    for (const callback of callbacks) {
      try {
        await callback();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `${errors.length} after() callbacks failed.`);
  },

  context: async ({ context }, use) => {
    await use(context);
    await unrouteEverything(context);
  },

  // Set up before the test's own fixtures, so its teardown runs after Playwright has closed its `context`, and before
  // `after`'s callbacks: it closes the contexts the test opened itself.
  closeTestContexts: [async ({ browser, after: _after }, use) => {
    const before = new Set(browser.contexts());
    await use();
    await Promise.all(browser.contexts().filter((context) => !before.has(context)).map(async (context) => {
      await unrouteEverything(context);
      await context.close({ reason: "Test ended." });
    }));
  }, { auto: true }]
});

export { expect, expectMenuClosed, test };
