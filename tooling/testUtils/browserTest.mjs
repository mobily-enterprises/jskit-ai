import { test as base } from "@playwright/test";
import { expect, expectMenuClosed } from "./browserExpect.mjs";
import { FIXTURE_OUTPUT_PATH, FIXTURE_SELECT_PATH, FIXTURE_SERVE_TIMEOUT_MS } from "./fixtureHostSettings.mjs";

// JSKIT's own browser tests (`*.browser.test.js`) are Playwright specs, run by the repository's playwright.config.mjs,
// which is an app's `browserTestConfig()` whose server is JSKIT's fixture host (fixtureHost.mjs): one per worker,
// started as an app's servers are, or a managed target's (genesis/stack.md's `test-app`). A spec file names the fixture
// app it tests once, with `test.use({ fixtureApp: { fixtureRoot } })` (its folder, `fixtureRoot`; its Vite config there,
// `configFile`, vite.config.mjs unless named; `env`, set while it is served; `devServer`, to serve it from Vite's dev
// server; and `mode: "production"` for a production build). Before the file's first test, outside every test's time limit, its worker has its
// host serve that app at the host's root, which is the tests' `baseURL`, so `page.goto("/")` opens it, and gives it to
// the tests as `vite` (`baseURL`, `port`, `readOutput()`, the app's build and server output). Each file starts the app's
// server-side state afresh, as its own server did.
//
// A file that tests several fixture apps, one after another, names them with
// `test.use({ fixtureApps: { published: {...}, patched: {...} } })` instead: each is built before the file's first test,
// and a test has the host serve one with `const app = await apps.serve("patched")` (`app.baseURL`,
// `app.readOutput()`), which stops serving the one before.
//
// The browser is Playwright's own: the `page` and `context` fixtures, or `browser.newPage()` and `browser.newContext()`
// for a test that opens several pages or contexts. A context a test opens itself is closed when the test ends, as
// Playwright closes its own `context`; every route handler of each context and page is removed first, so a handler still
// running then (a re-read the app started, a fetched response not yet read) ends quietly instead of failing a later
// test. A test never calls `browser.close()`: the browser is the worker's.
//
// `after(fn)` runs `fn` when the test ends, after its contexts are closed, even when it failed or timed out, as
// node:test's `t.after()` did: a check that every page error was expected, or a gate a held request waits on.
//
// `otherSite(url)` is the same host under its other loopback name (127.0.0.1 for localhost, localhost for 127.0.0.1):
// another site for the browser, for a test of what crosses sites (SameSite cookies, a page of another site posting to
// the app), served by the same fixture app, which a route of its own config can answer as that other site's page.

// A file names at most this many fixture apps: its worker builds each before its first test, within the bound below.
const MAX_FIXTURE_APPS = 6;

const LOOPBACK_NAMES = Object.freeze({ "127.0.0.1": "localhost", localhost: "127.0.0.1" });

/** `url` on the other loopback name of its host, another site for the browser; refuses a host with none. */
function otherSite(url) {
  const other = new URL(url);
  const name = LOOPBACK_NAMES[other.hostname];
  if (!name) throw new Error(`otherSite() needs a host on 127.0.0.1 or localhost, not ${other.hostname}.`);
  other.hostname = name;
  return other.href.replace(/\/$/u, url.endsWith("/") ? "/" : "");
}

/** Removes the route handlers of `context` and of each of its pages, letting the ones still running end quietly. */
async function unrouteEverything(context) {
  await Promise.all([context, ...context.pages()].map((owner) => owner.unrouteAll({ behavior: "ignoreErrors" })));
}

/** This worker's fixture host: the configuration's baseURL, which browserTestConfig() gives each worker. */
function fixtureHostOf(workerInfo) {
  const baseURL = String(workerInfo.project.use.baseURL || "").replace(/\/+$/u, "");
  if (!baseURL) throw new Error("This worker has no fixture host: playwright.config.mjs's browserTestConfig() gives each worker its baseURL.");
  return baseURL;
}

/**
 * Has the fixture host at `baseURL` serve the fixture app `options` names, and follows its output. Answers the app as the
 * tests see it, and what stops following its output, and with `release`, stops the host serving it.
 */
async function serveFixtureApp(baseURL, options) {
  const response = await fetch(`${baseURL}${FIXTURE_SELECT_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(options)
  });
  if (!response.ok) {
    const { error = `HTTP ${response.status}`, output = "" } = await response.json().catch(() => ({}));
    throw new Error(`The fixture host (${baseURL}) could not serve ${options.fixtureRoot}: ${error}${output ? `\n${output}` : ""}`);
  }
  let output = "";
  const following = new AbortController();
  const followed = fetch(`${baseURL}${FIXTURE_OUTPUT_PATH}`, { signal: following.signal }).then(async (stream) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream.body) output += decoder.decode(chunk, { stream: true });
  }).catch(() => {});
  const app = Object.freeze({
    baseURL,
    port: Number(new URL(baseURL).port) || (new URL(baseURL).protocol === "https:" ? 443 : 80),
    readOutput: () => output
  });
  async function stop({ release = false } = {}) {
    following.abort();
    await followed;
    if (release) await fetch(`${baseURL}${FIXTURE_SELECT_PATH}`, { method: "DELETE" }).catch(() => {});
  }
  return { app, stop };
}

// `vite` and `apps` are automatic: a file whose tests use only Playwright's `page` (and relative URLs) has its app served
// before its first test too, never a host that serves nothing.
const test = base.extend({
  // The fixture app a spec file tests (fixtureRoot, configFile, env, devServer, mode); none for a file that serves none.
  fixtureApp: [null, { scope: "worker", option: true }],
  // The fixture apps a spec file tests one after another, by name; none for a file with one or none.
  fixtureApps: [null, { scope: "worker", option: true }],

  vite: [async ({ fixtureApp, fixtureApps }, use, workerInfo) => {
    if (!fixtureApp) {
      await use(null);
      return;
    }
    if (fixtureApps) throw new Error("A spec file names its fixture app with fixtureApp or its apps with fixtureApps, not both.");
    const served = await serveFixtureApp(fixtureHostOf(workerInfo), fixtureApp);
    try {
      await use(served.app);
    } finally {
      await served.stop({ release: true });
    }
  }, { scope: "worker", auto: true, timeout: FIXTURE_SERVE_TIMEOUT_MS }],

  apps: [async ({ fixtureApps: named }, use, workerInfo) => {
    if (!named) {
      await use(null);
      return;
    }
    const names = Object.keys(named);
    if (names.length < 1 || names.length > MAX_FIXTURE_APPS) {
      throw new Error(`A spec file names 1 to ${MAX_FIXTURE_APPS} fixture apps in fixtureApps, not ${names.length}.`);
    }
    const host = fixtureHostOf(workerInfo);
    // Each app's build is made now, outside every test's time limit; serve() then reuses it.
    for (const name of names) await (await serveFixtureApp(host, named[name])).stop();
    let served = null;
    try {
      await use(Object.freeze({
        names,
        async serve(name) {
          if (!Object.hasOwn(named, name)) throw new Error(`No fixture app ${name}: this file names ${names.join(", ")}.`);
          await served?.stop();
          served = null;
          served = await serveFixtureApp(host, named[name]);
          return served.app;
        }
      }));
    } finally {
      await served?.stop();
      await fetch(`${host}${FIXTURE_SELECT_PATH}`, { method: "DELETE" }).catch(() => {});
    }
  }, { scope: "worker", auto: true, timeout: MAX_FIXTURE_APPS * FIXTURE_SERVE_TIMEOUT_MS }],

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

export { expect, expectMenuClosed, otherSite, test };
