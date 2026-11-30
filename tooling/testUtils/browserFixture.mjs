import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { after, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import { freePort } from "./ports.mjs";

const VITE_FIXTURE_SERVER = fileURLToPath(new URL("./viteFixtureServer.mjs", import.meta.url));

function startCapturedProcess(command, args, { cwd, env = {} } = {}) {
  const child = spawn(command, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      ...env
    }
  });
  let output = "";
  let processError = null;
  const listeners = new Set();

  function append(chunk) {
    output += chunk.toString("utf8");
    for (const listener of listeners) {
      listener();
    }
  }

  child.stdout.on("data", append);
  child.stderr.on("data", append);
  child.on("error", (error) => {
    processError = error;
    for (const listener of listeners) {
      listener();
    }
  });

  function waitFor(pattern, timeout = 30_000) {
    if (!(pattern instanceof RegExp)) {
      throw new TypeError("startCapturedProcess().waitFor() requires a RegExp.");
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const check = () => {
        if (processError) {
          finish(
            reject,
            new Error(`${command} could not start: ${processError.message}`, {
              cause: processError
            })
          );
          return;
        }
        pattern.lastIndex = 0;
        if (pattern.test(output)) {
          finish(resolve);
        }
      };
      const onExit = (code, signal) => {
        finish(
          reject,
          new Error(
            `${command} exited before ${pattern} (code=${code}, signal=${signal || "none"}).\n${output}`
          )
        );
      };
      const timer = setTimeout(() => {
        finish(reject, new Error(`Timed out waiting for ${pattern}.\n${output}`));
      }, timeout);

      function finish(complete, value) {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        listeners.delete(check);
        child.off("exit", onExit);
        complete(value);
      }

      listeners.add(check);
      child.on("exit", onExit);
      if (child.exitCode !== null || child.signalCode !== null) {
        onExit(child.exitCode, child.signalCode);
        return;
      }
      check();
    });
  }

  return Object.freeze({
    child,
    readOutput: () => output,
    waitFor
  });
}

async function stopProcess(runtime) {
  const child = runtime?.child;
  if (child && child.exitCode === null && child.signalCode === null) {
    await stopChild(child);
  }
  await runtime?.cleanup?.();
}

async function stopChild(child) {
  await new Promise((resolve) => {
    let settled = false;
    let forceTimer = null;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      if (forceTimer) {
        clearTimeout(forceTimer);
      }
      child.off("exit", finish);
      resolve();
    };
    child.once("exit", finish);
    forceTimer = setTimeout(() => {
      if (!child.kill("SIGKILL")) {
        finish();
      }
    }, 5_000);
    if (child.exitCode !== null || child.signalCode !== null) {
      finish();
      return;
    }
    if (!child.kill("SIGTERM")) {
      finish();
    }
  });
}

// A port for a server the fixture or its test starts in another process (ports.mjs says why not listen(0)'s).
const reservePort = () => freePort();

// A fixture's server builds the fixture into its cache directory (a dev server optimizes its dependencies there), and
// Vite replaces a shared one under servers still reading it, so no two running servers share one. A fixture's server
// reuses a directory that a stopped server of the same fixture left in this test process, which keeps a dev server's
// later starts warm; the directories are removed when the process exits.
const idleCacheDirs = new Map();
const processCacheDirs = [];

function takeCacheDir(configPath) {
  const idle = idleCacheDirs.get(configPath);
  if (idle?.length) {
    return idle.pop();
  }
  if (processCacheDirs.length === 0) {
    process.once("exit", () => {
      for (const cacheDir of processCacheDirs) {
        rmSync(cacheDir, { recursive: true, force: true });
      }
    });
  }
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), "jskit-vite-fixture-"));
  processCacheDirs.push(cacheDir);
  return cacheDir;
}

function returnCacheDir(configPath, cacheDir) {
  const idle = idleCacheDirs.get(configPath) ?? [];
  idle.push(cacheDir);
  idleCacheDirs.set(configPath, idle);
}

// A fixture server builds the app (a dev server compiles its modules) before it says it is warm (viteFixtureServer.mjs):
// about a second on an idle machine, far more while many browser test files run at once. It does so under this limit of
// its own, so the tests' own page loads run against a ready server within their limits.
const WARM_UP_TIMEOUT_MS = 180_000;

/**
 * Serves a browser fixture's build on 127.0.0.1 (viteFixtureServer.mjs), or, with `devServer`, serves it from Vite's dev
 * server, for a test of the dev server itself.
 */
async function startViteFixture({
  fixtureRoot,
  configFile = "vite.config.mjs",
  env = {},
  port: requestedPort,
  cacheDir: requestedCacheDir,
  devServer = false
} = {}) {
  const resolvedFixtureRoot = String(fixtureRoot || "").trim();
  if (!resolvedFixtureRoot) {
    throw new TypeError("startViteFixture requires fixtureRoot.");
  }

  const normalizedRequestedPort = Number(requestedPort);
  if (requestedPort != null && (!Number.isInteger(normalizedRequestedPort) || normalizedRequestedPort <= 0)) {
    throw new TypeError("startViteFixture port must be a positive integer.");
  }
  const port = requestedPort == null ? await reservePort() : normalizedRequestedPort;
  const configPath = path.join(resolvedFixtureRoot, configFile);
  let ownCacheDir = requestedCacheDir ? null : takeCacheDir(configPath);
  const runtime = Object.freeze({
    ...startCapturedProcess(process.execPath, [
      VITE_FIXTURE_SERVER,
      configPath,
      String(port),
      requestedCacheDir || ownCacheDir,
      devServer ? "dev" : "build"
    ], {
      cwd: resolvedFixtureRoot,
      env
    }),
    cleanup: () => {
      if (ownCacheDir) {
        returnCacheDir(configPath, ownCacheDir);
        ownCacheDir = null;
      }
    },
    port,
    baseURL: `http://127.0.0.1:${port}`
  });

  try {
    await runtime.waitFor(new RegExp(`http://127\\.0\\.0\\.1:${port}/`, "u"));
    await runtime.waitFor(/jskit fixture server warm/u, WARM_UP_TIMEOUT_MS);
  } catch (error) {
    await stopProcess(runtime);
    throw error;
  }

  return runtime;
}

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
