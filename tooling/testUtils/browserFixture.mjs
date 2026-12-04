import process from "node:process";
import { after, beforeEach } from "node:test";
import { reservePort, startCapturedProcess, startViteFixture, stopProcess } from "./fixtureServer.mjs";

// The node:test files not yet converted to Playwright specs (browserTest.mjs) use this module; a converted file
// imports nothing from it.

function createChromiumLaunchOptions({ env = process.env } = {}) {
  const executablePath = String(env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || "").trim();
  return Object.freeze({
    headless: true,
    ...(executablePath ? { executablePath } : {})
  });
}

/**
 * One Vite fixture server and one Chromium for all the tests of a file, instead of a new pair for every test. Call it
 * at the top level of the test file; each test calls the function it returns with its own context, `open(t)`, which
 * returns `{ vite, browser }`. Starting the pair readies the server (startViteFixture), so it builds the app then:
 * a `beforeEach` hook the fixture adds starts it before the file's first test that runs, outside every test's time
 * limit (node:test starts a test's clock after its hooks). node:test runs no `beforeEach` for a skipped test, so a run
 * without the file's browser flag starts nothing; a `before` hook would run even then. That browser opens pages and
 * contexts on the shared Chromium (`newPage`, `newContext`); the test's own end closes them, and the file's end stops
 * Chromium and the server. node:test runs those `t.after` and `after` hooks even when a test times out, so a stuck test
 * can't leave a server or browser that keeps the file, and the whole run, alive.
 * @param {Parameters<typeof startViteFixture>[0]} viteOptions
 */
function sharedBrowserFixture(viteOptions) {
  let started = null;
  after(async () => {
    const shared = await started?.catch(() => null);
    await shared?.browser.close();
    await stopProcess(shared?.vite);
  });

  async function start() {
    const { chromium } = await import("@playwright/test");
    const vite = await startViteFixture(viteOptions);
    try {
      return { vite, browser: await chromium.launch(createChromiumLaunchOptions()) };
    } catch (error) {
      await stopProcess(vite);
      throw error;
    }
  }

  /** Starts the pair and warms the server, once for the file. */
  function prepare() {
    started ??= start();
    return started;
  }
  beforeEach(prepare);

  async function open(t) {
    const { vite, browser } = await prepare();
    const contexts = new Set();
    // A route handler still running when the test ends (a re-read the app started, a fetched response not yet read)
    // would meet the context closed under it and throw after the test, failing the file with no test to own the error:
    // unroute every page's and the context's handlers first, so those still running end without an error, then close.
    // Errors a handler throws during the test still fail it.
    const close = () => Promise.all([...contexts].map(async (context) => {
      await Promise.all([context, ...context.pages()].map((owner) => owner.unrouteAll({ behavior: "ignoreErrors" })));
      await context.close();
    }));
    t.after(close);
    const track = (context) => {
      contexts.add(context);
      // A context the test closed itself has nothing left to unroute or close.
      context.once("close", () => contexts.delete(context));
      return context;
    };
    return Object.freeze({
      vite,
      browser: Object.freeze({
        newContext: async (options) => track(await browser.newContext(options)),
        newPage: async (options) => {
          const page = await browser.newPage(options);
          track(page.context());
          return page;
        },
        close
      })
    });
  }

  return open;
}

export {
  createChromiumLaunchOptions,
  reservePort,
  sharedBrowserFixture,
  startCapturedProcess,
  startViteFixture,
  stopProcess
};
