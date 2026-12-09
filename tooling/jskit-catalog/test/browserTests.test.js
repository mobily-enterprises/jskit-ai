import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as viteBuild } from "vite";
import { createJskitClientBootstrapPlugin } from "../../../packages/kernel/client/vite/clientBootstrapPlugin.js";
import { buildFrontend } from "../scripts/browser-test-build.mjs";
import { SETTINGS_VARIABLE, browserTestConfig, browserTestServerPeakBytes, browserTestWorkers } from "../scripts/browser-tests.mjs";
import { discoverProjectManifests } from "../scripts/project-manifests.mjs";
import { checkTestRuns } from "../scripts/testing/runs.mjs";
import { freeConsecutivePorts } from "../../testUtils/ports.mjs";

const SERVERS = fileURLToPath(new URL("../scripts/browser-test-servers.mjs", import.meta.url));
const TIMES_REPORTER = fileURLToPath(new URL("../scripts/browser-test-times.mjs", import.meta.url));
const JSKIT = fileURLToPath(new URL("../scripts/jskit.mjs", import.meta.url));

// What a browser run records about its last frontend build lives in the user's cache folder (XDG_CACHE_HOME), outside
// the app; this file's runs, and the launchers they start, keep theirs in a folder of its own.
process.env.XDG_CACHE_HOME = await mkdtemp(path.join(os.tmpdir(), "jskit-browser-tests-cache-"));
after(() => rm(process.env.XDG_CACHE_HOME, { recursive: true, force: true }));

/** What `work` printed with console.log, and its result. */
async function printed(work) {
  const lines = [];
  const log = console.log;
  console.log = (...values) => lines.push(values.join(" "));
  try {
    const result = await work();
    return { result, output: lines.join("\n") };
  } finally {
    console.log = log;
  }
}

async function withProject(files, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-browser-tests-"));
  try {
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("each local worker reaches its own server's port, and the run is bounded and reports its slowest tests", () => {
  const environment = { V64_TEST_CONCURRENCY: "4" };
  const config = browserTestConfig({ environment });
  // Half the budget: each worker drives a browser and its own server.
  assert.equal(config.workers, 2);
  assert.equal(config.testDir, "./tests/e2e");
  // 80 worker-minutes on 2 workers.
  assert.equal(config.globalTimeout, 40 * 60_000);
  assert.equal(config.timeout, 30_000);
  assert.deepEqual(config.reporter, [["list"], [TIMES_REPORTER]]);
  // Its global teardown says when a --reporter on the command line left that reporter out.
  assert.equal(config.globalTeardown.length, 1);
  assert.match(config.globalTeardown[0], /browser-test-teardown\.mjs$/u);
  assert.match(config.webServer.command, /browser-test-servers\.mjs"$/u);
  assert.equal(config.webServer.timeout, 180_000);
  assert.match("jskit browser tests: 4 server(s) ready in 3.1s; logs in test-results/browser-test-servers.", config.webServer.wait.stdout);
  // The run took free ports of its own and hands them to its workers in PLAYWRIGHT_PORT.
  const basePort = Number(environment.PLAYWRIGHT_PORT);
  assert.ok(basePort >= 20000 && basePort < 32000, String(environment.PLAYWRIGHT_PORT));
  assert.deepEqual(JSON.parse(config.webServer.env[SETTINGS_VARIABLE]), {
    workers: 2,
    host: "127.0.0.1",
    basePort,
    server: "node ./bin/server.js",
    build: "npm run build",
    prepare: "",
    env: {},
    health: "/api/health",
    workerEnvironments: path.resolve("node_modules", ".cache", "jskit-browser-tests", `workers-${basePort}.json`),
    // Its files are no inputs of the frontend build.
    testDir: "./tests/e2e"
  });

  const baseURLs = ["0", "1", "2", "3"].map((index) =>
    browserTestConfig({ environment: { ...environment, TEST_PARALLEL_INDEX: index } }).use.baseURL);
  assert.deepEqual(baseURLs, [0, 1, 2, 3].map((offset) => `http://127.0.0.1:${basePort + offset}`));
  assert.equal(new Set(baseURLs).size, 4);
  assert.equal(browserTestConfig({ environment: { PLAYWRIGHT_PORT: "4183", TEST_PARALLEL_INDEX: "1" } }).use.baseURL,
    "http://127.0.0.1:4184");
  assert.equal(browserTestConfig({ port: 4300, environment: {} }).use.baseURL, "http://127.0.0.1:4300");
  // The host's login reaches every context unchanged, on a local run as on a managed target.
  assert.equal(config.use.storageState, undefined);
  assert.equal(browserTestConfig({ environment: { ...environment, PLAYWRIGHT_STORAGE_STATE: "/tmp/state.json" } }).use.storageState,
    "/tmp/state.json");
  // With a signIn module, each worker starts from its own server's signed-in state, and a host's login still wins.
  const signIn = "tests/e2e/sign-in.mjs";
  const signedInStates = path.resolve("node_modules", ".cache", "jskit-browser-tests", `signed-in-${basePort}`);
  assert.deepEqual(JSON.parse(browserTestConfig({ signIn, environment }).webServer.env[SETTINGS_VARIABLE]).signedInStates, signedInStates);
  const signedInWorker = { ...environment, TEST_PARALLEL_INDEX: "1" };
  assert.equal(browserTestConfig({ signIn, environment: signedInWorker }).use.storageState, `${signedInStates}-1.json`);
  assert.equal(signedInWorker.PLAYWRIGHT_STORAGE_STATE, `${signedInStates}-1.json`);
  // A worker of a project that depends on a setup project inherits the state the setup project's worker 0 was given
  // (Playwright passes on the environment a dependency's workers changed); it still starts from its own server's.
  const dependentWorker = { ...environment, TEST_PARALLEL_INDEX: "1", PLAYWRIGHT_STORAGE_STATE: `${signedInStates}-0.json` };
  assert.equal(browserTestConfig({ signIn, environment: dependentWorker }).use.storageState, `${signedInStates}-1.json`);
  assert.equal(dependentWorker.PLAYWRIGHT_STORAGE_STATE, `${signedInStates}-1.json`);
  const hosted = browserTestConfig({ signIn, environment: { ...environment, PLAYWRIGHT_STORAGE_STATE: "/tmp/state.json" } });
  assert.equal(hosted.use.storageState, "/tmp/state.json");
  assert.equal(JSON.parse(hosted.webServer.env[SETTINGS_VARIABLE]).signIn, undefined);
  // A failed test keeps a trace without a screencast; a suite measured to need longer sets its own bound, never none.
  assert.deepEqual(config.use.trace, { mode: "retain-on-failure", screenshots: false, snapshots: true, sources: true });
  assert.equal(browserTestConfig({ globalTimeout: 45 * 60_000, environment }).globalTimeout, 45 * 60_000);
  for (const globalTimeout of [0, -1, 1.5, "600000"]) {
    assert.throws(() => browserTestConfig({ globalTimeout, environment }), /globalTimeout of at least 1 ms/u, String(globalTimeout));
  }
  // A stale locator or a page that never loads fails in seconds, not at the test's 60 s; an app's measured need sets
  // its own bound, never none.
  assert.equal(config.use.actionTimeout, 15_000);
  assert.equal(config.use.navigationTimeout, 30_000);
  const slower = browserTestConfig({ actionTimeout: 25_000, navigationTimeout: 45_000, environment });
  assert.deepEqual([slower.use.actionTimeout, slower.use.navigationTimeout], [25_000, 45_000]);
  for (const name of ["actionTimeout", "navigationTimeout"]) {
    for (const value of [0, -1, 1.5, "15000"]) {
      assert.throws(() => browserTestConfig({ [name]: value, environment }), new RegExp(`an ${name} of at least 1 ms`, "u"),
        `${name} ${String(value)}`);
    }
  }
});

test("a managed target starts no server and runs one worker unless the runner sets PLAYWRIGHT_WORKERS", () => {
  const environment = { PLAYWRIGHT_BASE_URL: "https://preview.example.test/", V64_TEST_CONCURRENCY: "4", TEST_PARALLEL_INDEX: "2" };
  const config = browserTestConfig({ environment });
  assert.equal(config.webServer, undefined);
  assert.equal(config.workers, 1);
  assert.equal(config.use.baseURL, "https://preview.example.test");
  assert.equal(config.globalTimeout, 80 * 60_000);
  assert.equal(browserTestConfig({ environment: { ...environment, PLAYWRIGHT_WORKERS: "3" } }).workers, 3);
  assert.equal(browserTestConfig({ environment: { ...environment, PLAYWRIGHT_STORAGE_STATE: "/tmp/state.json" } }).use.storageState,
    "/tmp/state.json");
});

test("with build: null the servers build what they serve: the run starts them with no build of its own", () => {
  const environment = { V64_TEST_CONCURRENCY: "4" };
  const config = browserTestConfig({ server: "node ./fixture-host.mjs", build: null, health: "/__jskit/health", environment });
  const settings = JSON.parse(config.webServer.env[SETTINGS_VARIABLE]);
  assert.equal(settings.build, null);
  assert.equal(settings.server, "node ./fixture-host.mjs");
  assert.equal(settings.health, "/__jskit/health");
  // Everything else is an app's: a server per worker on the run's own ports, bounded and reported as an app's run is.
  assert.equal(config.workers, 2);
  assert.equal(config.use.baseURL, `http://127.0.0.1:${environment.PLAYWRIGHT_PORT}`);
  assert.deepEqual([config.timeout, config.use.actionTimeout, config.use.navigationTimeout], [30_000, 15_000, 30_000]);
});

// What a local run's largest app server peaked at, which the launcher records as its servers stop (Linux).
const SERVER_MEMORY = path.join("node_modules", ".cache", "jskit-browser-tests", "server-memory.json");
const GIB = 1024 ** 3;

test("a local run starts no more workers than the memory available holds at its servers' peak in the last run, and says why", async () => {
  await withProject({ "package.json": { name: "app", type: "module" } }, async (root) => {
    const env = { V64_TEST_CONCURRENCY: "8" };
    const workers = (gib, more = {}) => browserTestWorkers({ env: { ...env, ...more }, argv: [], cwd: root,
      availableMemory: () => gib * GIB });
    // No run has measured its servers yet: half the budget.
    assert.equal(workers(5), 4);
    assert.equal(browserTestServerPeakBytes({ cwd: root }), 0);
    await mkdir(path.dirname(path.join(root, SERVER_MEMORY)), { recursive: true });
    await writeFile(path.join(root, SERVER_MEMORY), JSON.stringify({ serverPeakBytes: 2 * GIB }));
    // A host sizing a managed run reads the same peak.
    assert.equal(browserTestServerPeakBytes({ cwd: root }), 2 * GIB);
    assert.equal(workers(5), 2);
    assert.equal(workers(1), 1, "never fewer than one");
    assert.equal(workers(64), 4, "memory for more than the budget: the budget");
    assert.equal(workers(5, { PLAYWRIGHT_WORKERS: "4" }), 4, "a count asked for is that count");
    // The launcher gets the reason, and prints it before it starts its servers.
    const config = browserTestConfig({ environment: { ...env }, cwd: root, availableMemory: () => 5 * GIB });
    assert.equal(config.workers, 2);
    assert.equal(JSON.parse(config.webServer.env[SETTINGS_VARIABLE]).memory, "2 workers, not the 4 the test budget allows: " +
      "5.0 GiB of memory is available, and the largest app server peaked at 2.0 GiB in the last run (only the app servers are " +
      "measured, not the browsers or Playwright's own processes)");
    assert.equal(JSON.parse(browserTestConfig({ environment: { ...env }, cwd: root, availableMemory: () => 64 * GIB })
      .webServer.env[SETTINGS_VARIABLE]).memory, undefined);
  });
});

test("a managed target serving several app servers gives each Playwright worker its own from PLAYWRIGHT_WORKER_TARGETS, and refuses another count", () => {
  const targets = [0, 1, 2].map((index) => ({ baseURL: `http://127.0.0.1:${4100 + index}`, storageState: `/run/state-${index}.json` }));
  // As Vibe64 gives a suite on a target with three servers: worker 0's are also the single-server variables.
  const environment = (more = {}) => ({
    PLAYWRIGHT_BASE_URL: targets[0].baseURL, PLAYWRIGHT_STORAGE_STATE: targets[0].storageState,
    PLAYWRIGHT_WORKER_TARGETS: JSON.stringify(targets), V64_TEST_CONCURRENCY: "16", ...more
  });
  const run = browserTestConfig({ environment: environment() });
  assert.equal(run.workers, 3, "one worker per server, whatever the budget");
  assert.equal(run.webServer, undefined, "the host serves the app");
  assert.equal(run.use.baseURL, targets[0].baseURL);
  assert.equal(run.use.storageState, targets[0].storageState);
  assert.equal(run.globalTimeout, Math.ceil((80 * 60_000) / 3));
  assert.equal(browserTestWorkers({ env: environment(), argv: [] }), 3);
  // Playwright loads the config again in each worker, with its index: that worker's server and signed-in state.
  for (const index of [1, 2]) {
    const worker = browserTestConfig({ environment: environment({ TEST_PARALLEL_INDEX: String(index) }) });
    assert.equal(worker.use.baseURL, targets[index].baseURL);
    assert.equal(worker.use.storageState, targets[index].storageState);
  }
  const signedOut = targets.map(({ baseURL }) => ({ baseURL }));
  const signedOutWorker = browserTestConfig({ environment: environment({
    PLAYWRIGHT_STORAGE_STATE: "", PLAYWRIGHT_WORKER_TARGETS: JSON.stringify(signedOut), TEST_PARALLEL_INDEX: "2"
  }) });
  assert.equal(signedOutWorker.use.baseURL, targets[2].baseURL);
  assert.equal(signedOutWorker.use.storageState, undefined);
  // The same count asked again is no conflict; another would leave a worker without a server, or a server unused.
  assert.equal(browserTestWorkers({ env: environment({ PLAYWRIGHT_WORKERS: "3" }), argv: ["test", "-j", "3"] }), 3);
  assert.throws(() => browserTestConfig({ environment: environment({ PLAYWRIGHT_WORKERS: "2" }) }),
    /PLAYWRIGHT_WORKER_TARGETS lists 3 app servers, one per Playwright worker, so this run cannot use 2 workers/u);
  assert.throws(() => browserTestWorkers({ env: environment(), argv: ["test", "--workers=4"] }),
    /PLAYWRIGHT_WORKER_TARGETS lists 3 app servers, one per Playwright worker, so this run cannot use 4 workers/u);
  assert.throws(() => browserTestConfig({ environment: environment({ TEST_PARALLEL_INDEX: "3" }) }),
    /PLAYWRIGHT_WORKER_TARGETS has no app server for Playwright worker 3/u);
  for (const text of ["[", "{}", "[]", JSON.stringify([{ baseURL: "ftp://127.0.0.1/" }]), JSON.stringify([{}]),
    JSON.stringify([{ baseURL: "http://127.0.0.1:4100", storageState: 1 }])]) {
    assert.throws(() => browserTestConfig({ environment: environment({ PLAYWRIGHT_WORKER_TARGETS: text }) }),
      /PLAYWRIGHT_WORKER_TARGETS is a JSON list of \{ baseURL, storageState\? \}/u, text);
  }
});

test("a local run takes free ports of its own, so a second run on the machine never meets the first's servers", async () => {
  const first = { V64_TEST_CONCURRENCY: "6" };
  browserTestConfig({ environment: first });
  const firstPort = Number(first.PLAYWRIGHT_PORT);
  // The first run's three servers hold its ports while a second run on the same machine sets up.
  const held = await Promise.all([0, 1, 2].map((offset) => listenOn(firstPort + offset)));
  try {
    assert.ok(held.every(Boolean), `ports from ${firstPort}`);
    const second = { V64_TEST_CONCURRENCY: "6" };
    assert.equal(browserTestConfig({ environment: second }).use.baseURL, `http://127.0.0.1:${second.PLAYWRIGHT_PORT}`);
    const secondPort = Number(second.PLAYWRIGHT_PORT);
    for (const offset of [0, 1, 2]) {
      const server = await listenOn(secondPort + offset);
      assert.ok(server, `the second run's port ${secondPort + offset} is free`);
      held.push(server);
    }
  } finally {
    await Promise.all(held.filter(Boolean).map((server) => new Promise((resolve) => server.close(resolve))));
  }
  // The runner's ports win, and a worker only ever takes the run's.
  assert.equal(browserTestConfig({ environment: { PLAYWRIGHT_PORT: "4183" } }).use.baseURL, "http://127.0.0.1:4183");
  assert.throws(() => browserTestConfig({ environment: { TEST_PARALLEL_INDEX: "1" } }),
    /A Playwright worker found no PLAYWRIGHT_PORT: the run's own configuration sets it before its workers start\./u);
});

test("a run's default bound is 80 worker-minutes, never under 20 minutes, and a measured suite's own bound wins", () => {
  const bound = (environment) => browserTestConfig({ environment: { PLAYWRIGHT_PORT: "4183", ...environment } }).globalTimeout;
  assert.equal(bound({ PLAYWRIGHT_WORKERS: "1" }), 80 * 60_000);
  assert.equal(bound({ PLAYWRIGHT_WORKERS: "2" }), 40 * 60_000);
  assert.equal(bound({ PLAYWRIGHT_WORKERS: "3" }), 80 * 60_000 / 3);
  assert.equal(bound({ PLAYWRIGHT_WORKERS: "4" }), 20 * 60_000);
  assert.equal(bound({ PLAYWRIGHT_WORKERS: "8" }), 20 * 60_000);
  assert.equal(bound({ PLAYWRIGHT_BASE_URL: "https://preview.example.test" }), 80 * 60_000);
  assert.equal(browserTestConfig({ globalTimeout: 45 * 60_000, environment: { PLAYWRIGHT_WORKERS: "1", PLAYWRIGHT_PORT: "4183" } }).globalTimeout,
    45 * 60_000);
});

test("the command line's --workers starts that many servers, and a percentage is refused", () => {
  assert.equal(browserTestWorkers({ env: { V64_TEST_CONCURRENCY: "4" }, argv: ["node", "playwright", "test", "--workers=2"] }), 2);
  assert.equal(browserTestWorkers({ env: {}, argv: ["node", "playwright", "test", "-j", "3"] }), 3);
  assert.equal(browserTestWorkers({ env: { PLAYWRIGHT_WORKERS: "5" }, argv: [] }), 5);
  assert.equal(browserTestWorkers({ env: { V64_TEST_CONCURRENCY: "6" }, argv: [] }), 3);
  assert.equal(browserTestWorkers({ env: { V64_TEST_CONCURRENCY: "1" }, argv: [] }), 1);
  assert.throws(() => browserTestWorkers({ env: {}, argv: ["--workers=50%"] }), /whole number of workers/u);
});

test("the frontend is built once, and rebuilt only when an input's contents change or its served build is gone", async () => {
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n" }, async (root) => {
    let builds = 0;
    const run = async () => {
      builds += 1;
      // As vue-router's plugin does, the build rewrites a file it generates among its inputs, with the same contents.
      await writeFile(path.join(root, "src", "typed-router.d.ts"), "export {};\n");
      await mkdir(path.join(root, "dist"), { recursive: true });
      await writeFile(path.join(root, "dist", "index.html"), `<!-- build ${builds} -->`);
    };
    assert.deepEqual(await buildFrontend({ appRoot: root, run }), { built: true });
    // The first build added typed-router.d.ts, which holds types alone: no change to what it built.
    assert.deepEqual(await buildFrontend({ appRoot: root, run }), { built: false });
    assert.deepEqual(await buildFrontend({ appRoot: root, run }), { built: false });
    assert.equal(builds, 1);
    // Between runs, it counts like any other file.
    await writeFile(path.join(root, "src", "typed-router.d.ts"), "export type Routes = {};\n");
    assert.deepEqual(await buildFrontend({ appRoot: root, run }), { built: true });
    assert.deepEqual(await buildFrontend({ appRoot: root, run }), { built: false });
    assert.equal(builds, 2);

    await writeFile(path.join(root, "src", "main.js"), "export const changed = true;\n");
    assert.deepEqual(await buildFrontend({ appRoot: root, run }), { built: true });
    // A touched file whose contents are unchanged builds the same frontend.
    const later = new Date(Date.now() + 5_000);
    await utimes(path.join(root, "src", "main.js"), later, later);
    assert.deepEqual(await buildFrontend({ appRoot: root, run }), { built: false });
    // Another build (a plain `npm run build` after a source edit and revert) replaced the served one.
    await writeFile(path.join(root, "dist", "index.html"), "<!-- someone else's build -->");
    assert.deepEqual(await buildFrontend({ appRoot: root, run }), { built: true });
    assert.deepEqual(await buildFrontend({ appRoot: root, run, build: "npm run build:all" }), { built: true });
    assert.equal(builds, 5);

    await assert.rejects(buildFrontend({ appRoot: root, run: async () => rm(path.join(root, "dist"), { recursive: true }) }),
      /made no dist\/index\.html/u);
  });
});

test("a test-only edit reuses the frontend build; an edit to server code, a client edit, a new client file or an edit " +
  "made while it builds rebuilds it",
  async () => {
    await withProject({
      "package.json": { name: "app", private: true, type: "module" },
      "index.html": '<!doctype html><html><body><script type="module" src="/src/main.js"></script></body></html>',
      "src/main.js": 'import { badge } from "../packages/billing/src/client/badge.js";\n' +
        'const pages = import.meta.glob("./pages/*.js", { eager: true });\n' +
        'document.body.textContent = [badge, ...Object.values(pages).map((page) => page.default)].join(" ");\n',
      "src/pages/home.js": 'export default "home";\n',
      "packages/billing/package.json": { name: "@local/billing", private: true, type: "module" },
      "packages/billing/src/client/badge.js": 'export const badge = "paid";\n',
      "packages/billing/src/server/charge.js": "export const charge = () => 1;\n",
      "tests/e2e/billing.spec.js": "// the billing page\n",
      "packages/billing/test/charge.test.js": "// charges\n"
    }, async (root) => {
      let builds = 0;
      let duringBuild = null;
      // The app's `vite build`, in this process, with the JSKIT plugin every app's Vite config has.
      const run = async (command, appRoot, environment) => {
        builds += 1;
        const [previousDirectory, nodeEnv] = [process.cwd(), process.env.NODE_ENV];
        Object.assign(process.env, environment);
        process.chdir(appRoot);
        try {
          await viteBuild({ root: appRoot, configFile: false, logLevel: "silent", plugins: [createJskitClientBootstrapPlugin()] });
          await duringBuild?.();
        } finally {
          duringBuild = null;
          process.chdir(previousDirectory);
          for (const name of Object.keys(environment)) delete process.env[name];
          if (nodeEnv === undefined) delete process.env.NODE_ENV;
          else process.env.NODE_ENV = nodeEnv;
        }
      };
      const rebuilds = async () => {
        // File times come from a coarse clock, a tick of a few milliseconds: an edit in the tick a build starts in counts
        // as made while it ran.
        // jskit-test: fixed-wait - a tick of the file system's coarse clock, so an edit falls before or after a build
        await new Promise((resolve) => setTimeout(resolve, 20));
        return (await buildFrontend({ appRoot: root, run })).built;
      };
      assert.equal(await rebuilds(), true);
      assert.equal(await rebuilds(), false);
      for (const [file, content] of [
        ["tests/e2e/billing.spec.js", "// the billing page, paid\n"],
        ["tests/e2e/refund.spec.js", "// refunds\n"],
        ["packages/billing/test/charge.test.js", "// charges, twice\n"]
      ]) {
        await writeFile(path.join(root, file), content);
        assert.equal(await rebuilds(), false, `${file} is a test`);
      }
      for (const [file, content] of [
        ["packages/billing/src/server/charge.js", "export const charge = () => 2;\n"],
        ["packages/billing/src/server/refund.js", "export const refund = () => 1;\n"],
        ["packages/billing/src/client/badge.js", 'export const badge = "due";\n'],
        ["src/pages/about.js", 'export default "about";\n'],
        ["packages/billing/src/client/receipt.js", 'export const receipt = "sent";\n'],
        ["packages/billing/package.json", '{ "name": "@local/billing", "private": true, "type": "module", "sideEffects": false }\n']
      ]) {
        await writeFile(path.join(root, file), content);
        assert.equal(await rebuilds(), true, `${file} is a file of the app outside its tests`);
      }
      const assets = path.join(root, "dist", "assets");
      const bundle = async () => (await Promise.all((await readdir(assets)).filter((name) => name.endsWith(".js"))
        .map((name) => readFile(path.join(assets, name), "utf8")))).join("\n");
      assert.match(await bundle(), /about/u, "the new page is in the build");

      // An edit that lands while the build runs, after it read the file: that build holds the old code, so the next run
      // builds again, with the edit.
      const badge = path.join(root, "packages/billing/src/client/badge.js");
      await writeFile(badge, 'export const badge = "overdue";\n');
      duringBuild = () => writeFile(badge, 'export const badge = "refunded";\n');
      assert.equal(await rebuilds(), true);
      assert.match(await bundle(), /overdue/u);
      assert.equal(await rebuilds(), true, "a build an edit landed in is not reused");
      assert.match(await bundle(), /refunded/u);
      assert.equal(await rebuilds(), false);
      assert.equal(builds, 9);
    });
  });

test("every file of the app is a build input, root notes and dotfiles included, and two runs in one tree build once", async () => {
  await withProject({ "package.json": { name: "app" }, "index.html": "<link rel=icon href=/favicon.svg>", "favicon.svg": "<svg/>" }, async (root) => {
    let builds = 0;
    const run = async () => {
      builds += 1;
      // jskit-test: fixed-wait - the window in which the other run must find the build lock held, which it shows no sign of
      await new Promise((resolve) => setTimeout(resolve, 300));
      await mkdir(path.join(root, "dist"), { recursive: true });
      await writeFile(path.join(root, "dist", "index.html"), `<!-- build ${builds} -->`);
    };
    // Two runs at once: the second waits for the first one's build and reuses it.
    const both = await Promise.all([buildFrontend({ appRoot: root, run }), buildFrontend({ appRoot: root, run })]);
    assert.deepEqual(both.map(({ built }) => built).sort(), [false, true]);
    assert.equal(builds, 1);

    for (const [file, content, rebuilt] of [
      ["favicon.svg", "<svg viewBox='0 0 1 1'/>", true],
      [".env", "VITE_TITLE=changed\n", true],
      [".env.production.local", "VITE_TITLE=local\n", true],
      [".eslintcache", "[]", true],
      ["NOTES.md", "# notes\n", true]
    ]) {
      await writeFile(path.join(root, file), content);
      assert.equal((await buildFrontend({ appRoot: root, run })).built, rebuilt, file);
    }
    assert.equal(builds, 6);
  });
});

/**
 * The app's `vite build`, in this process, with the JSKIT plugin every app's Vite config has, and the app's own Vite
 * config when `configFile` is set. A build in this process records what the plugin records, not what node:fs reads.
 */
function inProcessViteBuild({ configFile = false } = {}) {
  return async (command, appRoot, environment) => {
    const [previousDirectory, nodeEnv] = [process.cwd(), process.env.NODE_ENV];
    Object.assign(process.env, environment);
    process.chdir(appRoot);
    try {
      await viteBuild({
        root: appRoot,
        configFile: configFile ? path.join(appRoot, "vite.config.mjs") : false,
        logLevel: "silent",
        plugins: [createJskitClientBootstrapPlugin()]
      });
    } finally {
      process.chdir(previousDirectory);
      for (const name of Object.keys(environment)) delete process.env[name];
      if (nodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = nodeEnv;
    }
  };
}

// The app's `vite build` as a browser run starts it, in a process of its own, where node:fs's reads are noted too: the
// repository's Vite, with the JSKIT plugin and a plugin that loads a locale file through node:fs without declaring it.
const CHILD_VITE_BUILD = `import { readFileSync } from "node:fs";
import { build } from ${JSON.stringify(import.meta.resolve("vite"))};
import { createJskitClientBootstrapPlugin } from ${JSON.stringify(new URL("../../../packages/kernel/client/vite/clientBootstrapPlugin.js", import.meta.url).href)};
const locale = {
  name: "locale",
  resolveId: (id) => (id === "virtual:locale" ? "\\0locale" : null),
  load: (id) => (id === "\\0locale" ? \`export default \${readFileSync("locales/en.json", "utf8")};\` : null)
};
await build({ root: process.cwd(), configFile: false, logLevel: "silent", plugins: [createJskitClientBootstrapPlugin(), locale] });
`;

/** Every file under `folder`, relative to it. */
async function filesIn(folder, base = folder) {
  const files = [];
  for (const entry of (await readdir(folder, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name))) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) files.push(...await filesIn(full, base));
    else files.push(path.relative(base, full));
  }
  return files;
}

/** Makes `root` a Git checkout of its files. */
async function gitCheckout(root) {
  const git = (...args) => new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", root, ...args], { stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`git ${args.join(" ")}: exit ${code}`))));
  });
  await git("init", "-q");
  await git("add", "-A");
  await git("-c", "user.email=test@example.com", "-c", "user.name=test", "commit", "-qm", "app");
}

/**
 * A build that records the modules it bundled as the JSKIT plugin does (JSKIT_BUILD_MODULES_FILE), without Vite: it reads
 * `reads` (or what the function gives, as the build starts) and writes their contents to dist/index.html, with what
 * `unrecorded(appRoot)` gives, work it records nothing of (a file it checks, lists or copies into dist/); it copies
 * public/ there with `publicDir`; `during` runs while it builds. Its record also says what it wrote, as the plugin of
 * earlier releases did.
 */
function recordingBuild(root, { reads = ["src/main.js"], unrecorded = null, during = null, publicDir = false } = {}) {
  let builds = 0;
  const run = async (command, appRoot, environment) => {
    builds += 1;
    const real = await realpath(appRoot);
    const files = typeof reads === "function" ? await reads() : reads;
    const contents = await Promise.all(files.map(async (file) => `${file}=${await readFile(path.join(appRoot, file), "utf8")}`));
    await rm(path.join(appRoot, "dist"), { recursive: true, force: true });
    await mkdir(path.join(appRoot, "dist"), { recursive: true });
    if (publicDir) await cp(path.join(appRoot, "public"), path.join(appRoot, "dist"), { recursive: true });
    const also = unrecorded ? await unrecorded(appRoot) : "";
    await writeFile(path.join(appRoot, "dist", "index.html"), [...contents, also].join("\n"));
    await during?.();
    await writeFile(environment.JSKIT_BUILD_MODULES_FILE, [...files.map((file) => path.resolve(real, file)),
      `wrote:${path.join(real, "dist", "index.html")}`, `outDir:${path.join(real, "dist")}`,
      `publicDir:${publicDir ? path.join(real, "public") : ""}`].map((line) => `${line}\n`).join(""), { flag: "a" });
  };
  const rebuilds = async (options = {}) => (await buildFrontend({ appRoot: root, run, ...options })).built;
  return { run, builds: () => builds, rebuilds };
}

test("a rerun after `npm ci`, which empties node_modules, reuses the frontend build and says when it was built; a " +
  "changed client file builds it again", async () => {
  const lockfile = { name: "app", lockfileVersion: 3, packages: { "node_modules/vue": { version: "3.5.0" } } };
  await withProject({
    "package.json": { name: "app" },
    "index.html": "<div id=app></div>",
    "src/main.js": "export {};\n",
    "tests/e2e/home.spec.js": "// the home page\n",
    "node_modules/.package-lock.json": lockfile
  }, async (root) => {
    let builds = 0;
    // A build that records the modules it bundled, as the JSKIT plugin of every app's Vite config does.
    const run = async (command, appRoot, environment) => {
      builds += 1;
      await mkdir(path.join(root, "dist"), { recursive: true });
      await writeFile(path.join(root, "dist", "index.html"), `<!-- build ${builds} -->`);
      await writeFile(environment.JSKIT_BUILD_MODULES_FILE, `${path.join(await realpath(root), "src", "main.js")}\n`);
    };
    assert.equal((await buildFrontend({ appRoot: root, run })).built, true);
    // A test-only edit, then a reinstall of the same packages: node_modules goes, and comes back as it was.
    await writeFile(path.join(root, "tests", "e2e", "home.spec.js"), "// the home page, signed in\n");
    await rm(path.join(root, "node_modules"), { recursive: true });
    await mkdir(path.join(root, "node_modules"));
    await writeFile(path.join(root, "node_modules", ".package-lock.json"), `${JSON.stringify(lockfile, null, 2)}\n`);
    // The record is named after the app folder's real path.
    const records = path.join(process.env.XDG_CACHE_HOME, "jskit", "browser-test-builds");
    const record = `${createHash("sha256").update(await realpath(root)).digest("hex").slice(0, 32)}.json`;
    // Only its user may read it.
    assert.equal((await stat(records)).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(records, record))).mode & 0o777, 0o600);
    const longAgo = new Date(Date.now() - 20 * 24 * 60 * 60_000);
    await utimes(path.join(records, record), longAgo, longAgo);
    const reused = await printed(() => buildFrontend({ appRoot: root, run }));
    assert.equal(reused.result.built, false, reused.output);
    // A reuse keeps it from being removed as unused.
    assert.ok((await stat(path.join(records, record))).mtimeMs > longAgo.getTime() + 60_000);
    assert.match(reused.output,
      /^\[browser-tests\] Frontend unchanged since its last build: reused \(built \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\)\.$/mu);
    assert.equal(builds, 1);

    await writeFile(path.join(root, "src", "main.js"), "export const changed = true;\n");
    const rebuilt = await printed(() => buildFrontend({ appRoot: root, run }));
    assert.equal(rebuilt.result.built, true);
    // It says why it built.
    assert.match(rebuilt.output, /^\[browser-tests\] Frontend built in \d+\.\ds, as src\/main\.js changed since its last build[;.]/mu);
    assert.equal(builds, 2);
  });
});

test("the frontend build is keyed on the Vite config's own imports, the environment, the assets it emits, the packages " +
  "linked into node_modules, and every file it left in dist",
  async () => {
    await withProject({
      "package.json": { name: "app", private: true, type: "module" },
      "index.html": '<!doctype html><html><body><script type="module" src="/src/main.js"></script></body></html>',
      "vite.config.mjs": 'import { base } from "./config/vite-base.mjs";\n' +
        "export default { base: process.env.APP_BASE_PATH || base };\n",
      "config/vite-base.mjs": 'export const base = "/";\n',
      "src/main.js": 'import { badge } from "../packages/billing/src/client/badge.js";\n' +
        'import "../packages/billing/src/client/styles/badge.css";\ndocument.body.textContent = badge;\n',
      "packages/billing/package.json": { name: "@local/billing", private: true, type: "module" },
      "packages/billing/src/client/badge.js": 'export const badge = "paid";\n',
      "packages/billing/src/client/styles/badge.css": '@import "../partials/colors.css";\n' +
        "body { background: url(../../../assets/dot.svg); }\n.hero { background: url(../../../../../assets/hero.png); }\n",
      // Over Vite's 4 KiB inline limit, so the build emits it as a file of its own, from a folder that holds no module.
      "assets/hero.png": "a".repeat(5000),
      "packages/billing/src/client/partials/colors.css": "body { color: rgb(0, 0, 1); }\n",
      "packages/billing/assets/dot.svg": '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>\n',
      "packages/billing/src/server/charge.js": "export const charge = () => 1;\n",
      // A linked package none of whose code the client bundles yet.
      "packages/notes/package.json": { name: "@local/notes", private: true, type: "module" },
      "tests/e2e/home.spec.js": "// the home page\n"
    }, async (root) => {
      // npm links each workspace package into node_modules.
      await mkdir(path.join(root, "node_modules", "@local"), { recursive: true });
      for (const name of ["billing", "notes"]) {
        await symlink(path.join("..", "..", "packages", name), path.join(root, "node_modules", "@local", name));
      }
      let builds = 0;
      // The app's `vite build`, in this process, with its own Vite config and the JSKIT plugin every app's config has.
      const run = async (command, appRoot, environment) => {
        builds += 1;
        const [previousDirectory, nodeEnv] = [process.cwd(), process.env.NODE_ENV];
        Object.assign(process.env, environment);
        process.chdir(appRoot);
        try {
          await viteBuild({
            root: appRoot,
            configFile: path.join(appRoot, "vite.config.mjs"),
            logLevel: "silent",
            plugins: [createJskitClientBootstrapPlugin()]
          });
        } finally {
          process.chdir(previousDirectory);
          for (const name of Object.keys(environment)) delete process.env[name];
          if (nodeEnv === undefined) delete process.env.NODE_ENV;
          else process.env.NODE_ENV = nodeEnv;
        }
      };
      const rebuilds = async () => {
        // jskit-test: fixed-wait - a tick of the file system's coarse clock, so an edit falls before or after a build
        await new Promise((resolve) => setTimeout(resolve, 20));
        return (await buildFrontend({ appRoot: root, run })).built;
      };
      try {
        assert.equal(await rebuilds(), true);
        assert.equal(await rebuilds(), false);
        await writeFile(path.join(root, "tests", "e2e", "home.spec.js"), "// the home page, signed in\n");
        assert.equal(await rebuilds(), false, "a test is not read by the build");
        for (const [file, content] of [
          ["packages/billing/src/server/charge.js", "export const charge = () => 2;\n"],
          ["config/vite-base.mjs", 'export const base = "/app/";\n'],
          ["assets/hero.png", "b".repeat(5000)],
          ["packages/notes/package.json", '{ "name": "@local/notes", "private": true, "type": "module", "jskit": {} }\n']
        ]) {
          await writeFile(path.join(root, file), content);
          assert.equal(await rebuilds(), true, `${file} is a file of the app`);
        }
        process.env.APP_BASE_PATH = "/billing/";
        assert.equal(await rebuilds(), true, "an environment variable changed");
        assert.equal(await rebuilds(), false);

        // A file of the build it serves changed after it was made: the build is not the one recorded.
        const assets = path.join(root, "dist", "assets");
        const script = (await readdir(assets)).find((name) => name.endsWith(".js"));
        await writeFile(path.join(assets, script), "// not this build\n");
        assert.equal(await rebuilds(), true, "dist/ is not the build recorded");
        assert.equal(await rebuilds(), false);
        assert.equal(builds, 7);
      } finally {
        delete process.env.APP_BASE_PATH;
      }
    });
  });

test("a real build in a process of its own: a test-only edit reuses it; a style sheet's @import, a small asset it inlines " +
  "from url() and a locale file a plugin loads, each in a folder that holds no module, rebuild it", async () => {
  await withProject({
    "package.json": { name: "app", private: true, type: "module" },
    "index.html": '<!doctype html><html><body><script type="module" src="/src/main.js"></script></body></html>',
    "vite-build.mjs": CHILD_VITE_BUILD,
    "src/main.js": 'import "./main.css";\nimport messages from "virtual:locale";\ndocument.title = messages.title;\n',
    "src/main.css": '@import "../styles/partials/colors.css";\nbody { background: url(../brand/dot.svg); }\n',
    "styles/partials/colors.css": "body { color: rgb(0, 0, 1); }\n",
    "brand/dot.svg": '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>\n',
    "locales/en.json": '{ "title": "Shop" }\n',
    "tests/e2e/home.spec.js": "// the home page\n"
  }, async (root) => {
    const build = `${process.execPath} vite-build.mjs`;
    const rebuilds = () => printed(() => buildFrontend({ appRoot: root, build }));
    assert.equal((await rebuilds()).result.built, true);
    const css = async () => {
      const assets = path.join(root, "dist", "assets");
      return readFile(path.join(assets, (await readdir(assets)).find((name) => name.endsWith(".css"))), "utf8");
    };
    assert.match(await css(), /data:image\/svg\+xml/u, "the asset is inlined");
    assert.equal((await rebuilds()).result.built, false);
    await writeFile(path.join(root, "tests", "e2e", "home.spec.js"), "// the home page, signed in\n");
    assert.equal((await rebuilds()).result.built, false, "a test is no input");
    await writeFile(path.join(root, "styles", "partials", "colors.css"), "body { color: rgb(0, 0, 2); }\n");
    const partial = await rebuilds();
    assert.match(partial.output, /Frontend built in \d+\.\ds, as styles\/partials\/colors\.css changed since its last build\./u);
    assert.match(await css(), /rgb\(0,\s*0,\s*2\)|#000002/u);
    await writeFile(path.join(root, "brand", "dot.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="2"/></svg>\n');
    const asset = await rebuilds();
    assert.match(asset.output, /Frontend built in \d+\.\ds, as brand\/dot\.svg changed since its last build\./u);
    await writeFile(path.join(root, "locales", "en.json"), '{ "title": "Store" }\n');
    const locale = await rebuilds();
    assert.match(locale.output, /Frontend built in \d+\.\ds, as locales\/en\.json changed since its last build\./u);
    assert.equal((await rebuilds()).result.built, false);
  });
});

test("code the Vite config imports from a package linked into node_modules from outside the app is an input, and so " +
  "are the app's patch-package patches", async () => {
  const helpers = await mkdtemp(path.join(os.tmpdir(), "jskit-browser-tests-linked-"));
  try {
    await writeFile(path.join(helpers, "package.json"), JSON.stringify({ name: "vite-helpers", type: "module", exports: "./index.mjs" }));
    await writeFile(path.join(helpers, "index.mjs"), 'export const base = "/";\n');
    await withProject({
      "package.json": { name: "app", private: true, type: "module" },
      "index.html": '<!doctype html><html><body><script type="module" src="/src/main.js"></script></body></html>',
      // Vite leaves a bare import out of the config's own bundle, so it is not among the files the config imported.
      "vite.config.mjs": 'import { base } from "vite-helpers";\nexport default { base };\n',
      "src/main.js": 'document.body.textContent = "home";\n'
    }, async (root) => {
      await mkdir(path.join(root, "node_modules"), { recursive: true });
      await symlink(helpers, path.join(root, "node_modules", "vite-helpers"));
      const run = inProcessViteBuild({ configFile: true });
      const rebuilds = async () => (await buildFrontend({ appRoot: root, run })).built;
      assert.equal(await rebuilds(), true);
      assert.equal(await rebuilds(), false);
      await writeFile(path.join(helpers, "index.mjs"), 'export const base = "/app/";\n');
      assert.equal(await rebuilds(), true, "the linked package's code changed, and its package-lock.json entry did not");
      assert.equal(await rebuilds(), false);
      await mkdir(path.join(root, "patches"));
      await writeFile(path.join(root, "patches", "vite-plugin-vuetify+2.1.3.patch"), "--- a/index.js\n+++ b/index.js\n");
      assert.equal(await rebuilds(), true, "a patch changes an installed package");
    });
  } finally {
    await rm(helpers, { recursive: true, force: true });
  }
});

test("an edit made while the frontend builds is caught by its contents, even when it keeps an earlier modification time",
  async () => {
    await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export const v = 1;\n" },
      async (root) => {
        const longAgo = new Date(Date.now() - 60 * 60_000);
        let edit = true;
        // As `rsync -a` or a checkout of an older commit writes a file: new contents, an old time.
        const during = async () => {
          if (!edit) return;
          edit = false;
          await writeFile(path.join(root, "src", "main.js"), "export const v = 2;\n");
          await utimes(path.join(root, "src", "main.js"), longAgo, longAgo);
        };
        const build = recordingBuild(root, { during });
        assert.equal(await build.rebuilds(), true);
        assert.equal(await build.rebuilds(), true, "the build an edit landed in is not reused");
        assert.equal(await build.rebuilds(), false);
        assert.equal(build.builds(), 2);
      });
  });

test("a file a plugin copies into dist/ when the bundle closes, which the build records nothing of, is an input", async () => {
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    "static/robots.txt": "User-agent: *\n" }, async (root) => {
    const build = recordingBuild(root, {
      unrecorded: async (appRoot) => {
        await copyFile(path.join(appRoot, "static", "robots.txt"), path.join(appRoot, "dist", "robots.txt"));
        return "";
      }
    });
    assert.equal(await build.rebuilds(), true);
    assert.equal(await build.rebuilds(), false);
    await writeFile(path.join(root, "static", "robots.txt"), "User-agent: *\nDisallow: /admin\n");
    assert.equal(await build.rebuilds(), true);
    assert.match(await readFile(path.join(root, "dist", "robots.txt"), "utf8"), /Disallow/u);
  });
});

test("a cache folder the run may not write to costs the reuse, not the run", async () => {
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    "not-a-folder": "a file\n" }, async (root) => {
    let builds = 0;
    const run = async () => {
      builds += 1;
      await mkdir(path.join(root, "dist"), { recursive: true });
      await writeFile(path.join(root, "dist", "index.html"), `<!-- build ${builds} -->`);
    };
    const cacheRoot = path.join(root, "not-a-folder");
    const first = await printed(() => buildFrontend({ appRoot: root, run, cacheRoot }));
    assert.equal(first.result.built, true);
    assert.match(first.output, /^\[browser-tests\] The frontend build's record could not be written \(.+\); the next run builds it again\.$/mu);
    assert.equal((await buildFrontend({ appRoot: root, run, cacheRoot })).built, true);
    assert.equal(builds, 2);

    // A relative XDG_CACHE_HOME is ignored, as the XDG specification says: the record goes to ~/.cache.
    const [xdg, home] = [process.env.XDG_CACHE_HOME, process.env.HOME];
    const relative = `jskit-relative-cache-${process.pid}`;
    Object.assign(process.env, { XDG_CACHE_HOME: relative, HOME: path.join(root, "home") });
    try {
      assert.equal((await buildFrontend({ appRoot: root, run })).built, true);
      assert.equal((await buildFrontend({ appRoot: root, run })).built, false);
      assert.equal((await readdir(path.join(root, "home", ".cache", "jskit", "browser-test-builds"))).length, 1);
    } finally {
      Object.assign(process.env, { XDG_CACHE_HOME: xdg, HOME: home });
      await rm(relative, { recursive: true, force: true });
    }
  });
});

test("in a Git checkout every file counts, Git-ignored ones too: a generated style sheet, a file a glob finds in an " +
  "ignored folder, an ignored public file and env file, an upload; a test-only edit reuses the build", async () => {
  const ignored = ["src/styles/generated.css", "src/generated/a.js", "public/config.json", "config/local.env", ".env"];
  await withProject({
    "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    ".gitignore": "node_modules/\ndist/\nstorage/\n.env\nsrc/styles/generated.css\nsrc/generated/\npublic/config.json\n" +
      "config/local.env\n",
    "src/styles/generated.css": "body { color: red; }\n", "src/generated/a.js": "export const a = 1;\n",
    "public/config.json": "{}\n", "config/local.env": "APP_TITLE=Shop\n", ".env": "VITE_TITLE=Shop\n",
    "storage/uploads/.keep": "", "tests/e2e/home.spec.js": "// the home page\n"
  }, async (root) => {
    await gitCheckout(root);
    // What a plugin, a glob, the public folder's copy and the config read, recording none of it.
    const build = recordingBuild(root, {
      unrecorded: async (appRoot) => (await Promise.all([...ignored, ...(await filesIn(path.join(appRoot, "src", "generated")))
        .map((file) => path.join("src", "generated", file))].map((file) => readFile(path.join(appRoot, file), "utf8")))).join("")
    });
    assert.equal(await build.rebuilds(), true);
    assert.equal(await build.rebuilds(), false);
    await writeFile(path.join(root, "tests", "e2e", "home.spec.js"), "// the home page, signed in\n");
    assert.equal(await build.rebuilds(), false, "a test script is no input");
    for (const file of [...ignored, "src/generated/b.js", "src/draft.js"]) {
      await writeFile(path.join(root, file), `// ${file}, changed\n`);
      assert.equal(await build.rebuilds(), true, file);
    }
    await writeFile(path.join(root, "storage", "uploads", "photo.png"), "a photo");
    assert.equal(await build.rebuilds(), true, "a file in an ignored folder counts, whatever it holds");
    assert.equal(await build.rebuilds(), false);
  });
});

test("a lock whose holder ended is taken over at once, by one of two runs", { timeout: 8_000 }, async () => {
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n" }, async (root) => {
    const build = recordingBuild(root);
    const locks = path.join(root, "node_modules", ".cache", "jskit-browser-test-build-lock");
    await mkdir(locks, { recursive: true });
    const ended = spawn(process.execPath, ["-e", ""]);
    await once(ended, "exit");
    await writeFile(path.join(locks, "4"), String(ended.pid));
    assert.deepEqual((await Promise.all([build.rebuilds(), build.rebuilds()])).sort(), [false, true]);
    assert.equal(build.builds(), 1);
    // Each run gave its own generation back, and the last removed the lower ones: the ended run's among them.
    assert.deepEqual(await readdir(locks), ["6-released"]);
  });
});

test("three runs in three processes that find the lock's holder ended build once between them", async () => {
  await withProject({
    "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    // It notes each start where no build input lies.
    "build.mjs": 'import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";\n' +
      'appendFileSync("node_modules/.cache/builds.log", `start ${Date.now()}\\n`);\n' +
      "await new Promise((resolve) => setTimeout(resolve, 300));\n" +
      'mkdirSync("dist", { recursive: true });\nwriteFileSync("dist/index.html", "built");\n',
    "run.mjs": `import { buildFrontend } from ${JSON.stringify(new URL("../scripts/browser-test-build.mjs", import.meta.url).href)};\n` +
      `await buildFrontend({ appRoot: process.cwd(), build: ${JSON.stringify(`${process.execPath} build.mjs`)} });\n`
  }, async (root) => {
    const locks = path.join(root, "node_modules", ".cache", "jskit-browser-test-build-lock");
    await mkdir(locks, { recursive: true });
    const ended = spawn(process.execPath, ["-e", ""]);
    await once(ended, "exit");
    await writeFile(path.join(locks, "0"), String(ended.pid));
    const runs = [0, 1, 2].map(() => {
      const child = spawn(process.execPath, ["run.mjs"], { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      return once(child, "exit").then(([code]) => ({ code, output }));
    });
    const results = await Promise.all(runs);
    assert.deepEqual(results.map(({ code }) => code), [0, 0, 0]);
    assert.equal((await readFile(path.join(root, "node_modules", ".cache", "builds.log"), "utf8")).match(/^start /gmu).length, 1,
      results.map(({ output }) => output).join("\n"));
    assert.equal(results.filter(({ output }) => /Frontend built in/u.test(output)).length, 1);
  });
});

// The second review's probes (A to I): each a way the whole-tree sweep this file's keying replaced was wrong.
test("a folder the run may not read, Git-ignored or among the sources, never stops it", async () => {
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    ".gitignore": "node_modules/\ndist/\npgdata/\n", "pgdata/PG_VERSION": "16\n", "src/fixtures-db/PG_VERSION": "16\n" }, async (root) => {
    await gitCheckout(root);
    // A Docker database's volume, owned by another user.
    await chmod(path.join(root, "pgdata"), 0o000);
    await chmod(path.join(root, "src", "fixtures-db"), 0o000);
    try {
      const build = recordingBuild(root);
      assert.equal(await build.rebuilds(), true);
      assert.equal(await build.rebuilds(), false);
    } finally {
      await chmod(path.join(root, "pgdata"), 0o755);
      await chmod(path.join(root, "src", "fixtures-db"), 0o755);
    }
  });
});

test("a page added under a folder named tests, coverage or e2e among the pages rebuilds the frontend", async () => {
  for (const folder of ["tests", "coverage", "e2e"]) {
    await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
      "src/pages/index.vue": "<template>home</template>\n", [`src/pages/${folder}/index.vue`]: "<template>a</template>\n" }, async (root) => {
      const pages = path.join(root, "src", "pages");
      const build = recordingBuild(root, { reads: async () => ["src/main.js", ...(await filesIn(pages)).map((file) => path.join("src", "pages", file))] });
      assert.equal(await build.rebuilds(), true);
      assert.equal(await build.rebuilds(), false);
      await writeFile(path.join(pages, folder, "results.vue"), "<template>results</template>\n");
      assert.equal(await build.rebuilds(), true, `src/pages/${folder}/results.vue`);
    });
  }
});

test("an edit to a file of the public folder rebuilds the frontend, whatever folder of it holds the file", async () => {
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    "public/tests/quiz.json": '{ "q": 1 }\n', "public/robots.txt": "User-agent: *\n" }, async (root) => {
    const build = recordingBuild(root, { publicDir: true });
    assert.equal(await build.rebuilds(), true);
    assert.equal(await build.rebuilds(), false);
    await writeFile(path.join(root, "public", "tests", "quiz.json"), '{ "q": 2 }\n');
    assert.equal(await build.rebuilds(), true);
    assert.equal(await readFile(path.join(root, "dist", "tests", "quiz.json"), "utf8"), '{ "q": 2 }\n');
  });
});

test("every file of a package linked into node_modules from outside it is an input, whatever folders its path passes", async () => {
  const holder = await mkdtemp(path.join(os.tmpdir(), "jskit-browser-tests-linked-"));
  try {
    const helpers = path.join(holder, "test", "vite-helpers");
    await mkdir(helpers, { recursive: true });
    await writeFile(path.join(helpers, "package.json"), JSON.stringify({ name: "vite-helpers", type: "module" }));
    await writeFile(path.join(helpers, "index.mjs"), 'export const base = "/";\n');
    await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n" }, async (root) => {
      await mkdir(path.join(root, "node_modules"), { recursive: true });
      await symlink(helpers, path.join(root, "node_modules", "vite-helpers"));
      const build = recordingBuild(root);
      assert.equal(await build.rebuilds(), true);
      assert.equal(await build.rebuilds(), false);
      await writeFile(path.join(helpers, "index.mjs"), 'export const base = "/app/";\n');
      assert.equal(await build.rebuilds(), true);
    });
  } finally {
    await rm(holder, { recursive: true, force: true });
  }
});

test("a Git-ignored module the build read, rewritten while it builds with its old time kept, keeps that build from reuse",
  async () => {
    await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
      ".gitignore": "node_modules/\ndist/\nsrc/generated/\n", "src/generated/api.js": "export const v = 1;\n" }, async (root) => {
      await gitCheckout(root);
      let edit = false;
      // As rsync -a writes it: new contents, the old time.
      const during = async () => {
        if (!edit) return;
        edit = false;
        const file = path.join(root, "src", "generated", "api.js");
        const { mtime } = await stat(file);
        await writeFile(file, "export const v = 2;\n");
        await utimes(file, mtime, mtime);
      };
      const build = recordingBuild(root, { reads: ["src/main.js", "src/generated/api.js"], during });
      assert.equal(await build.rebuilds(), true);
      await writeFile(path.join(root, "src", "main.js"), "export const x = 1;\n");
      edit = true;
      assert.equal(await build.rebuilds(), true);
      assert.equal(await build.rebuilds(), true, "the build the edit landed in holds v = 1");
      assert.match(await readFile(path.join(root, "dist", "index.html"), "utf8"), /v = 2/u);
      assert.equal(await build.rebuilds(), false);
    });
  });

test("a variable the Vite config takes from loadEnv() by destructuring, or names in any form, is an input", async () => {
  await withProject({
    "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    "vite.config.mjs": 'import { loadEnv } from "vite";\nexport default ({ mode }) => {\n' +
      '  const { APP_BASE } = loadEnv(mode, process.cwd(), "");\n  const viteEnv = loadEnv(mode, process.cwd(), "");\n' +
      '  return { base: APP_BASE, define: { title: JSON.stringify(viteEnv.APP_TITLE), seed: viteEnv["APP_SEED"] } };\n};\n'
  }, async (root) => {
    const build = recordingBuild(root);
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { APP_BASE: "/one/", APP_TITLE: "Shop", APP_SEED: "1" });
      assert.equal(await build.rebuilds(), true);
      assert.equal(await build.rebuilds(), false);
      for (const [name, value] of [["APP_BASE", "/two/"], ["APP_TITLE", "Store"], ["APP_SEED", "2"]]) {
        process.env[name] = value;
        assert.equal(await build.rebuilds(), true, name);
      }
    } finally {
      for (const name of ["APP_BASE", "APP_TITLE", "APP_SEED"]) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    }
  });
});

test("with the specs beside the code (Playwright's testDir is src), a spec edit reuses the frontend build and a page " +
  "added beside them rebuilds it", async () => {
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    "src/pages/index.vue": "<template>home</template>\n", "src/pages/index.spec.js": "// the home page\n" }, async (root) => {
    const pages = path.join(root, "src", "pages");
    const reads = async () => ["src/main.js", ...(await filesIn(pages)).filter((file) => file.endsWith(".vue"))
      .map((file) => path.join("src", "pages", file))];
    const build = recordingBuild(root, { reads });
    const rebuilds = () => build.rebuilds({ testDirs: [path.join(root, "src")] });
    assert.equal(await rebuilds(), true);
    assert.equal(await rebuilds(), false);
    await writeFile(path.join(pages, "index.spec.js"), "// the home page, signed in\n");
    assert.equal(await rebuilds(), false, "a spec is no input");
    await writeFile(path.join(pages, "about.vue"), "<template>about</template>\n");
    assert.equal(await rebuilds(), true);
  });
});

// The third review's cases: each a way a build can read a file it records nothing of, which reused a stale build when
// the build was keyed on what it recorded reading.
test("a file a native glob finds in a folder that was empty rebuilds the frontend", async () => {
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n" }, async (root) => {
    await mkdir(path.join(root, "src", "locales"));
    const build = recordingBuild(root, { reads: async () => ["src/main.js", ...(await filesIn(path.join(root, "src", "locales")))
      .map((file) => path.join("src", "locales", file))] });
    assert.equal(await build.rebuilds(), true);
    assert.equal(await build.rebuilds(), false);
    await writeFile(path.join(root, "src", "locales", "en.json"), '{ "title": "Shop" }\n');
    assert.equal(await build.rebuilds(), true);
  });
});

test("a file the build checks for, absent at its last build, rebuilds the frontend when it appears", async () => {
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n" }, async (root) => {
    const build = recordingBuild(root, {
      unrecorded: async (appRoot) => (existsSync(path.join(appRoot, "theme", "override.css")) ? "overridden" : "plain")
    });
    assert.equal(await build.rebuilds(), true);
    assert.equal(await build.rebuilds(), false);
    await mkdir(path.join(root, "theme"));
    await writeFile(path.join(root, "theme", "override.css"), "body { color: red; }\n");
    assert.equal(await build.rebuilds(), true);
    assert.match(await readFile(path.join(root, "dist", "index.html"), "utf8"), /overridden/u);
  });
});

test("a dotfile at the app's root that a tool of the build reads, such as .browserslistrc, rebuilds the frontend", async () => {
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    ".browserslistrc": "defaults\n" }, async (root) => {
    const build = recordingBuild(root, { unrecorded: (appRoot) => readFile(path.join(appRoot, ".browserslistrc"), "utf8") });
    assert.equal(await build.rebuilds(), true);
    assert.equal(await build.rebuilds(), false);
    await writeFile(path.join(root, ".browserslistrc"), "last 1 chrome version\n");
    assert.equal(await build.rebuilds(), true);
  });
});

test("a locale file in a folder a plugin lists recursively rebuilds the frontend, added or edited", async () => {
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    "src/locales/en/app.json": '{ "title": "Shop" }\n' }, async (root) => {
    const build = recordingBuild(root, {
      unrecorded: async (appRoot) => {
        const locales = path.join(appRoot, "src", "locales");
        const files = (await readdir(locales, { recursive: true })).filter((file) => file.endsWith(".json")).sort();
        return (await Promise.all(files.map((file) => readFile(path.join(locales, file), "utf8")))).join("");
      }
    });
    assert.equal(await build.rebuilds(), true);
    assert.equal(await build.rebuilds(), false);
    await mkdir(path.join(root, "src", "locales", "fr"));
    await writeFile(path.join(root, "src", "locales", "fr", "app.json"), '{ "title": "Boutique" }\n');
    assert.equal(await build.rebuilds(), true, "a locale added");
    await writeFile(path.join(root, "src", "locales", "en", "app.json"), '{ "title": "Store" }\n');
    assert.equal(await build.rebuilds(), true, "a locale edited");
  });
});

test("a variable the Vite config takes through loadEnv() with a prefix of its own rebuilds the frontend", async () => {
  await withProject({
    "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    "vite.config.mjs": 'import { loadEnv } from "vite";\nexport default ({ mode }) => {\n' +
      '  const env = loadEnv(mode, process.cwd(), "APP_");\n' +
      "  return { define: Object.fromEntries(Object.entries(env).map(([name, value]) => [`import.meta.env.${name}`, JSON.stringify(value)])) };\n};\n"
  }, async (root) => {
    const build = recordingBuild(root);
    const saved = process.env.APP_TITLE;
    try {
      process.env.APP_TITLE = "Shop";
      assert.equal(await build.rebuilds(), true);
      assert.equal(await build.rebuilds(), false);
      process.env.APP_TITLE = "Store";
      assert.equal(await build.rebuilds(), true);
    } finally {
      if (saved === undefined) delete process.env.APP_TITLE;
      else process.env.APP_TITLE = saved;
    }
  });
});

/** Sets environment variables for `work`, then puts back what was there. */
async function withVariables(names, work) {
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    return await work();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("a variable the build is not seen to read, such as a host's id for each run, reuses the frontend build", async () => {
  await withProject({
    "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    "vite.config.mjs": 'export default { define: { title: JSON.stringify(process.env.APP_TITLE ?? "") } };\n'
  }, async (root) => withVariables(["SOME_HOST_RUN_ID", "APP_TITLE"], async () => {
    const build = recordingBuild(root);
    process.env.SOME_HOST_RUN_ID = "run-1";
    assert.equal(await build.rebuilds(), true);
    for (const run of ["run-2", "run-3"]) {
      process.env.SOME_HOST_RUN_ID = run;
      assert.equal(await build.rebuilds(), false, run);
    }
    process.env.APP_TITLE = "Shop";
    assert.equal(await build.rebuilds(), true, "the Vite config reads APP_TITLE");
  }));
});

test("a Vite config that reads the environment by a computed name makes every variable an input, and the build says " +
  "which file does", async () => {
  await withProject({
    "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    "vite.config.mjs": 'const key = "TITLE";\nexport default { define: { title: JSON.stringify(process.env[key] ?? "") } };\n'
  }, async (root) => withVariables(["SOME_HOST_RUN_ID"], async () => {
    const build = recordingBuild(root);
    process.env.SOME_HOST_RUN_ID = "run-1";
    assert.equal(await build.rebuilds(), true);
    assert.equal(await build.rebuilds(), false);
    process.env.SOME_HOST_RUN_ID = "run-2";
    const rebuilt = await printed(() => build.rebuilds());
    assert.equal(rebuilt.result, true);
    assert.match(rebuilt.output, /Frontend built in \d+\.\ds, as the environment variable SOME_HOST_RUN_ID changed since its last build; every environment variable is an input, as vite\.config\.mjs reads the environment by a computed name\./u);
  }));
});

test("an upgrade of a package npm hoisted to the workspace's root rebuilds the frontend of an app in the workspace", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "jskit-browser-tests-workspace-"));
  try {
    const lockfile = (version) => `${JSON.stringify({ name: "workspace", lockfileVersion: 3, packages: { "node_modules/vue": { version } } })}\n`;
    await writeFile(path.join(workspace, "package.json"), JSON.stringify({ name: "workspace", private: true, workspaces: ["app"] }));
    await mkdir(path.join(workspace, "node_modules"));
    await writeFile(path.join(workspace, "node_modules", ".package-lock.json"), lockfile("3.5.0"));
    const root = path.join(workspace, "app");
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "app" }));
    await writeFile(path.join(root, "index.html"), "<div id=app></div>");
    await writeFile(path.join(root, "src", "main.js"), "export {};\n");
    const build = recordingBuild(root);
    assert.equal(await build.rebuilds(), true);
    assert.equal(await build.rebuilds(), false);
    await writeFile(path.join(workspace, "node_modules", ".package-lock.json"), lockfile("3.5.1"));
    assert.equal(await build.rebuilds(), true);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("a build step that clears NODE_OPTIONS for the tool it runs reads files that still count", async () => {
  await withProject({
    "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    "styles/colors.css": "body { color: rgb(0, 0, 1); }\n",
    // As a script that sets NODE_OPTIONS of its own, or an .npmrc's node-options, does.
    "build.mjs": 'import { spawnSync } from "node:child_process";\n' +
      'const result = spawnSync(process.execPath, ["reader.mjs"], { stdio: "inherit", env: { ...process.env, NODE_OPTIONS: "" } });\n' +
      "process.exit(result.status ?? 1);\n",
    "reader.mjs": 'import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";\n' +
      'import path from "node:path";\nmkdirSync("dist", { recursive: true });\n' +
      'writeFileSync("dist/index.html", readFileSync("styles/colors.css", "utf8"));\n' +
      'appendFileSync(process.env.JSKIT_BUILD_MODULES_FILE, `${path.join(realpathSync("."), "src", "main.js")}\\n`);\n'
  }, async (root) => {
    const rebuilds = async () => (await buildFrontend({ appRoot: root, build: `${process.execPath} build.mjs` })).built;
    assert.equal(await rebuilds(), true);
    assert.equal(await rebuilds(), false);
    await writeFile(path.join(root, "styles", "colors.css"), "body { color: rgb(0, 0, 2); }\n");
    assert.equal(await rebuilds(), true);
    assert.match(await readFile(path.join(root, "dist", "index.html"), "utf8"), /0, 0, 2/u);
  });
});

// The fourth review's probes: each a build that read what its key left out, which reused a stale build.
test("a file of the repository outside the app's folder rebuilds the frontend: design tokens two folders up, a shared " +
  "style sheet, the env file of an envDir above the app", async () => {
  const outside = ["design-tokens.json", "shared/tokens.css", ".env"];
  await withProject({
    "package.json": { name: "monorepo", private: true }, ".gitignore": "node_modules/\ndist/\n.env\n",
    "design-tokens.json": '{ "brand": "red" }\n', "shared/tokens.css": ":root { --brand: red; }\n", ".env": "VITE_TITLE=Shop\n",
    "apps/web/package.json": { name: "web" }, "apps/web/index.html": "<div id=app></div>", "apps/web/src/main.js": "export {};\n"
  }, async (repository) => {
    await gitCheckout(repository);
    const root = path.join(repository, "apps", "web");
    const build = recordingBuild(root, {
      unrecorded: async (appRoot) => (await Promise.all(outside.map((file) => readFile(path.join(appRoot, "..", "..", file), "utf8")))).join("")
    });
    assert.equal(await build.rebuilds(), true);
    assert.equal(await build.rebuilds(), false);
    for (const file of outside) {
      await writeFile(path.join(repository, file), `/* ${file}, changed */\n`);
      assert.equal(await build.rebuilds(), true, file);
    }
    assert.equal(await build.rebuilds(), false);
  });
});

test("a build that records no modules has no test scripts: with the specs beside the code, a script or a spec of the " +
  "test folder rebuilds the frontend", async () => {
  const pages = ["src/pages/about.js", "src/pages/about.spec.js"];
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    "src/pages/about.js": 'export default "about";\n', "src/pages/about.spec.js": "// the about page\n" }, async (root) => {
    let builds = 0;
    // A build without the JSKIT plugin, which records nothing of what it bundles.
    const run = async () => {
      builds += 1;
      await mkdir(path.join(root, "dist"), { recursive: true });
      const contents = await Promise.all(pages.map((file) => readFile(path.join(root, file), "utf8")));
      await writeFile(path.join(root, "dist", "index.html"), contents.join(""));
    };
    const rebuilds = async () => (await buildFrontend({ appRoot: root, run, testDirs: [path.join(root, "src")] })).built;
    assert.equal(await rebuilds(), true);
    assert.equal(await rebuilds(), false);
    for (const file of pages) {
      await writeFile(path.join(root, file), `// ${file}, changed\n`);
      assert.equal(await rebuilds(), true, file);
    }
    assert.equal(builds, 3);
  });
});

test("a config that reads the environment by a name made with ${}, through the env of `const { env } = process`, or " +
  "through node:process imported makes every variable an input, and one it names, npm's included, still counts", async () => {
  for (const [config, name] of [
    ['export default ({ mode }) => ({ define: { url: JSON.stringify(process.env[`APP_${mode.toUpperCase()}_URL`] ?? "") } });\n',
      "APP_PRODUCTION_URL"],
    ['const { env } = process;\nexport default { define: { title: JSON.stringify(env.APP_TITLE ?? "") } };\n', "APP_TITLE"],
    ['import { env } from "node:process";\nexport default { define: { title: JSON.stringify(env.APP_TITLE ?? "") } };\n', "APP_TITLE"],
    ['import * as node from "node:process";\nexport default { define: { title: JSON.stringify(node.env.APP_TITLE ?? "") } };\n',
      "APP_TITLE"],
    ['const key = "TITLE";\nexport default { define: { title: JSON.stringify(process.env[key] ?? ""), ' +
      "registry: JSON.stringify(process.env.npm_config_registry) } };\n", "npm_config_registry"]
  ]) {
    await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
      "vite.config.mjs": config }, async (root) => withVariables([name], async () => {
      const build = recordingBuild(root);
      assert.equal(await build.rebuilds(), true);
      assert.equal(await build.rebuilds(), false);
      process.env[name] = "changed";
      const rebuilt = await printed(() => build.rebuilds());
      assert.equal(rebuilt.result, true, config);
      assert.match(rebuilt.output, new RegExp(`as the environment variable ${name} changed since its last build; every environment ` +
        "variable is an input, as vite\\.config\\.mjs reads the environment by a computed name\\.", "u"));
    }));
  }
});

test("a variable read by the config file the build command names with --config, or by postcss.config, rebuilds the " +
  "frontend", async () => {
  for (const [files, name] of [
    [{ "package.json": { name: "app", scripts: { build: "vite build --config vite.production.config.mjs" } },
      "vite.production.config.mjs": 'export default { define: { title: JSON.stringify(process.env.APP_TITLE ?? "") } };\n' }, "APP_TITLE"],
    [{ "package.json": { name: "app" }, "postcss.config.cjs": 'module.exports = { plugins: [], map: process.env.APP_CSS_MAPS === "1" };\n' },
      "APP_CSS_MAPS"]
  ]) {
    await withProject({ "index.html": "<div id=app></div>", "src/main.js": "export {};\n", ...files }, async (root) => withVariables([name], async () => {
      const build = recordingBuild(root);
      assert.equal(await build.rebuilds(), true);
      assert.equal(await build.rebuilds(), false);
      process.env[name] = "1";
      assert.equal(await build.rebuilds(), true, name);
      assert.equal(await build.rebuilds(), false);
    }));
  }
});

test("an edit while the first build runs, to a file of the test folder that build bundles, keeps that build from reuse", async () => {
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    "tests/e2e/fixtures/user.js": 'export const user = "ada";\n' }, async (root) => {
    const fixture = path.join(root, "tests", "e2e", "fixtures", "user.js");
    let edit = true;
    const during = async () => {
      if (!edit) return;
      edit = false;
      await writeFile(fixture, 'export const user = "grace";\n');
    };
    const build = recordingBuild(root, { reads: ["src/main.js", "tests/e2e/fixtures/user.js"], during });
    const rebuilds = () => build.rebuilds({ testDirs: [path.join(root, "tests", "e2e")] });
    assert.equal(await rebuilds(), true);
    assert.match(await readFile(path.join(root, "dist", "index.html"), "utf8"), /ada/u);
    assert.equal(await rebuilds(), true, "the first build holds ada");
    assert.match(await readFile(path.join(root, "dist", "index.html"), "utf8"), /grace/u);
    assert.equal(await rebuilds(), false);
  });
});

test("an installed file edited in place rebuilds the frontend: one the build bundled, one a plugin the Vite config " +
  "imports imports in turn, and a host's record of a package it swapped in place", async () => {
  await withProject({
    "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": 'import "tiny-lib";\n',
    "vite.config.mjs": 'import plugin from "fake-plugin";\nexport default { plugins: [plugin()] };\n',
    "node_modules/.package-lock.json": { name: "app", lockfileVersion: 3, packages: {} },
    "node_modules/tiny-lib/package.json": { name: "tiny-lib", main: "index.js" },
    "node_modules/tiny-lib/index.js": "export const tiny = 1;\n",
    "node_modules/fake-plugin/package.json": { name: "fake-plugin", type: "module", exports: "./index.js" },
    "node_modules/fake-plugin/index.js": 'import { transform } from "./lib/transform.js";\nexport default () => ({ name: "fake", transform });\n',
    "node_modules/fake-plugin/lib/transform.js": "export const transform = (code) => code;\n",
    "node_modules/.host-swaps/swaps.json": "{}\n"
  }, async (root) => {
    const build = recordingBuild(root, { reads: ["src/main.js", "node_modules/tiny-lib/index.js"] });
    assert.equal(await build.rebuilds(), true);
    assert.equal(await build.rebuilds(), false);
    for (const file of ["tiny-lib/index.js", "fake-plugin/lib/transform.js", ".host-swaps/swaps.json"]) {
      await writeFile(path.join(root, "node_modules", file), `/* ${file}, changed */\n`);
      assert.equal(await build.rebuilds(), true, file);
    }
    assert.equal(await build.rebuilds(), false);
  });
});

test("an edit made and reverted while the frontend builds, which the build read, keeps that build from reuse", async () => {
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": 'export const v = "kept";\n' },
    async (root) => {
      const main = path.join(root, "src", "main.js");
      let editing = false;
      // The edit lands before the build reads the file, the revert after: the build holds the edit, the file is as it was.
      const reads = async () => {
        if (editing) await writeFile(main, 'export const v = "draft";\n');
        return ["src/main.js"];
      };
      const during = async () => {
        if (!editing) return;
        editing = false;
        await writeFile(main, 'export const v = "kept";\n');
      };
      const build = recordingBuild(root, { reads, during });
      assert.equal(await build.rebuilds(), true);
      await writeFile(path.join(root, "src", "other.js"), "export {};\n");
      editing = true;
      const edited = await printed(() => build.rebuilds());
      assert.equal(edited.result, true);
      assert.match(edited.output, /not kept for reuse, as src\/main\.js was written while it ran\./u);
      assert.match(await readFile(path.join(root, "dist", "index.html"), "utf8"), /draft/u);
      assert.equal(await build.rebuilds(), true, "the build the edit landed in is not reused");
      assert.match(await readFile(path.join(root, "dist", "index.html"), "utf8"), /kept/u);
      assert.equal(await build.rebuilds(), false);
    });
});

test("a file of the test folder that is no script, such as a fixture's JSON, and an openapi.spec.json are inputs", async () => {
  const read = ["tests/e2e/fixtures/users.json", "openapi.spec.json"];
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    "tests/e2e/fixtures/users.json": '[{ "name": "ada" }]\n', "openapi.spec.json": '{ "openapi": "3.1.0" }\n',
    "tests/e2e/home.spec.js": "// the home page\n" }, async (root) => {
    const build = recordingBuild(root, {
      unrecorded: async (appRoot) => (await Promise.all(read.map((file) => readFile(path.join(appRoot, file), "utf8")))).join("")
    });
    const rebuilds = () => build.rebuilds({ testDirs: [path.join(root, "tests", "e2e")] });
    assert.equal(await rebuilds(), true);
    assert.equal(await rebuilds(), false);
    await writeFile(path.join(root, "tests", "e2e", "home.spec.js"), "// the home page, signed in\n");
    assert.equal(await rebuilds(), false, "a test script is no input");
    for (const file of read) {
      await writeFile(path.join(root, file), `{ "changed": ${JSON.stringify(file)} }\n`);
      assert.equal(await rebuilds(), true, file);
    }
  });
});

test("a run that takes the lock over from a launcher killed outright ends the build that launcher left running", async () => {
  await withProject({
    "package.json": { name: "app" }, "index.html": "<div id=app></div>", "src/main.js": "export {};\n",
    // A build that says its process id, then takes a minute to write dist/.
    "slow-build.mjs": 'import { mkdirSync, writeFileSync } from "node:fs";\nprocess.stderr.write(`slow build ${process.pid}\\n`);\n' +
      "await new Promise((resolve) => setTimeout(resolve, 60_000));\n" +
      'mkdirSync("dist", { recursive: true });\nwriteFileSync("dist/index.html", "the killed launcher\'s build");\n',
    "launch.mjs": `import { buildFrontend } from ${JSON.stringify(new URL("../scripts/browser-test-build.mjs", import.meta.url).href)};\n` +
      `await buildFrontend({ appRoot: process.cwd(), build: ${JSON.stringify(`${process.execPath} slow-build.mjs`)} });\n`
  }, async (root) => {
    const launcher = spawn(process.execPath, ["launch.mjs"], { cwd: root, stdio: ["ignore", "ignore", "pipe"] });
    let errors = "";
    const orphan = await new Promise((resolve, reject) => {
      launcher.stderr.on("data", (chunk) => {
        errors += chunk;
        const found = /slow build (\d+)/u.exec(errors);
        if (found) resolve(Number(found[1]));
      });
      launcher.once("exit", (code) => reject(new Error(`the launcher stopped (${code}): ${errors}`)));
    });
    const runs = () => {
      try {
        process.kill(orphan, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      launcher.kill("SIGKILL");
      await once(launcher, "exit");
      assert.equal(runs(), true, "the build outlived its launcher");
      const build = recordingBuild(root);
      assert.equal(await build.rebuilds(), true);
      assert.equal(runs(), false, "the build the killed launcher left running still runs");
      assert.match(await readFile(path.join(root, "dist", "index.html"), "utf8"), /src\/main\.js=/u);
    } finally {
      if (runs()) process.kill(orphan, "SIGKILL");
    }
  });
});

const APP_SERVER = `import http from "node:http";
http.createServer((request, response) => {
  response.setHeader("content-type", "application/json");
  const signedInAs = new URL(request.url, "http://app").searchParams.get("database");
  if (request.method === "POST") response.setHeader("set-cookie", \`session=\${process.env.PORT}.\${signedInAs}; Path=/; HttpOnly\`);
  response.end(JSON.stringify({ port: process.env.PORT, database: process.env.DB_NAME, index: process.env.TEST_PARALLEL_INDEX,
    publicUrl: process.env.PUBLIC_APP_URL, driver: process.env.EMAIL_DRIVER, appEnv: process.env.APP_ENV,
    browserTestServer: process.env.JSKIT_BROWSER_TEST_SERVER }));
}).listen(Number(process.env.PORT), process.env.HOST);
`;
const PREPARE = "export default async ({ workers, baseUrls }) => Array.from({ length: workers }, (_, index) => " +
  "({ DB_NAME: `app_browser_${index}`, PUBLIC_APP_URL: baseUrls[index] }));\n";
// Signs the worker's server in through its own request context, with that server's environment.
const SIGN_IN = "export default async ({ request, workerIndex, env }) => {\n" +
  "  if (env.TEST_PARALLEL_INDEX !== String(workerIndex)) throw new Error(\"another worker's environment\");\n" +
  "  const response = await request.post(`/api/sign-in?database=${env.DB_NAME}`);\n" +
  "  if (!response.ok()) throw new Error(`sign-in: ${response.status()}`);\n" +
  "};\n";
const PLAYWRIGHT = path.dirname(createRequire(import.meta.url).resolve("@playwright/test/package.json"));
const BUILD = "import { mkdirSync, writeFileSync } from \"node:fs\";\nmkdirSync(\"dist\", { recursive: true });\nwriteFileSync(\"dist/index.html\", \"built\");\n";

function waitForReady(child) {
  return new Promise((resolve, reject) => {
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (/^jskit browser tests: \d+ server\(s\) ready/mu.test(output)) resolve(output);
    });
    child.stderr.on("data", (chunk) => { errors += chunk; });
    child.once("exit", (code) => reject(new Error(`the launcher stopped (${code}): ${errors}`)));
  });
}

function listenOn(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(null));
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

test("a local run starts one server per worker, each on its own port and with its own database, and signs each in once", async () => {
  await withProject({
    "package.json": { name: "app", type: "module" },
    "server.mjs": APP_SERVER,
    "build.mjs": BUILD,
    "tests/e2e/databases.mjs": PREPARE,
    "tests/e2e/sign-in.mjs": SIGN_IN
  }, async (root) => {
    // The app's own Playwright.
    await mkdir(path.join(root, "node_modules", "@playwright"), { recursive: true });
    await symlink(PLAYWRIGHT, path.join(root, "node_modules", "@playwright", "test"));
    // Ports nothing else is using, so no other run's server can take one.
    const basePort = await freeConsecutivePorts(3);
    const cache = path.join(root, "node_modules", ".cache", "jskit-browser-tests");
    const settings = {
      workers: 3, host: "127.0.0.1", basePort, server: "node ./server.mjs", build: "node ./build.mjs",
      // An app's own APP_ENV gives way: browser test servers are APP_ENV=test.
      prepare: "tests/e2e/databases.mjs", env: { EMAIL_DRIVER: "simulate", APP_ENV: "development" }, health: "/api/health",
      workerEnvironments: path.join(cache, `workers-${basePort}.json`),
      signIn: "tests/e2e/sign-in.mjs", signedInStates: path.join(cache, `signed-in-${basePort}`)
    };
    const child = spawn(process.execPath, [SERVERS], {
      cwd: root,
      env: { ...process.env, [SETTINGS_VARIABLE]: JSON.stringify(settings) },
      stdio: ["ignore", "pipe", "pipe"]
    });
    try {
      const output = await waitForReady(child);
      assert.match(output, /Frontend built in/u);
      // Where the start's time went: the frontend and the workers' preparation side by side, then the servers' start,
      // the check of how they send the build, and the sign-ins.
      assert.match(output, /^\[browser-tests\] tests\/e2e\/databases\.mjs prepared 3 worker environment\(s\) in \d+\.\ds\.$/mu);
      assert.match(output, new RegExp("^jskit browser tests: 3 server\\(s\\) ready in \\d+\\.\\ds \\(frontend \\d+\\.\\ds beside " +
        "preparation \\d+\\.\\ds, servers \\d+\\.\\ds, served build check \\d+\\.\\ds, sign-in \\d+\\.\\ds\\); logs in " +
        "test-results/browser-test-servers\\.$", "mu"));
      assert.equal(await readFile(path.join(root, "dist", "index.html"), "utf8"), "built");
      const servers = await Promise.all([0, 1, 2].map(async (index) =>
        (await fetch(`http://127.0.0.1:${basePort + index}/api/health`)).json()));
      assert.deepEqual(servers, [0, 1, 2].map((index) => ({
        port: String(basePort + index),
        database: `app_browser_${index}`,
        index: String(index),
        publicUrl: `http://127.0.0.1:${basePort + index}`,
        driver: "simulate",
        appEnv: "test",
        browserTestServer: "1"
      })));
      // A worker's own process gets its server's prepared environment, so a test that opens the database itself
      // reaches its server's copy; only this user may read it.
      assert.equal((await stat(settings.workerEnvironments)).mode & 0o777, 0o600);
      const worker = { PLAYWRIGHT_PORT: String(basePort), TEST_PARALLEL_INDEX: "1", DB_NAME: "app_development" };
      assert.equal(browserTestConfig({ environment: worker, cwd: root }).use.baseURL, `http://127.0.0.1:${basePort + 1}`);
      assert.equal(worker.DB_NAME, "app_browser_1");
      assert.equal(worker.PUBLIC_APP_URL, `http://127.0.0.1:${basePort + 1}`);
      // And opens no other database (database-runtime's testDatabaseGuard.js).
      assert.deepEqual(JSON.parse(worker.JSKIT_TEST_DATABASE_GUARD).databases, ["app_browser_1"]);
      const runner = { PLAYWRIGHT_PORT: String(basePort), DB_NAME: "app_development" };
      browserTestConfig({ environment: runner, cwd: root });
      assert.equal(runner.DB_NAME, "app_development");

      // Each worker's state holds its own server's session, signed in with that server's database; only this user
      // may read it, and a worker's contexts start from it.
      assert.match(output, /3 worker\(s\) signed in in/u);
      for (const index of [0, 1, 2]) {
        const state = `${settings.signedInStates}-${index}.json`;
        const { cookies } = JSON.parse(await readFile(state, "utf8"));
        assert.deepEqual(cookies.map(({ name, value }) => `${name}=${value}`), [`session=${basePort + index}.app_browser_${index}`]);
        assert.equal((await stat(state)).mode & 0o777, 0o600);
      }
      const signedInWorker = { PLAYWRIGHT_PORT: String(basePort), TEST_PARALLEL_INDEX: "2" };
      assert.equal(browserTestConfig({ signIn: settings.signIn, environment: signedInWorker, cwd: root }).use.storageState,
        `${settings.signedInStates}-2.json`);
      // Stopped, the run removes the files it left for its workers: each run's ports, and so its file names, are its own.
      // It keeps only its servers' peak memory, which the next run's worker count reads (on Linux).
      child.kill("SIGTERM");
      assert.equal(await exitOf(child), 143);
      assert.deepEqual(await readdir(cache), process.platform === "linux" ? ["server-memory.json"] : []);
    } finally {
      child.kill("SIGTERM");
    }
  });
});

const LAUNCHER_APP = {
  "package.json": { name: "app", type: "module" },
  "server.mjs": APP_SERVER,
  "build.mjs": BUILD,
  "tests/e2e/databases.mjs": PREPARE
};

/** The launcher: `workers` servers from `basePort`, `more` settings, in its own process group, its stderr kept. */
function launchServers(root, basePort, workers, stdin = "ignore", more = {}) {
  const cache = path.join(root, "node_modules", ".cache", "jskit-browser-tests");
  const settings = {
    workers, host: "127.0.0.1", basePort, server: "node ./server.mjs", build: "node ./build.mjs",
    prepare: "tests/e2e/databases.mjs", env: {}, health: "/api/health",
    workerEnvironments: path.join(cache, `workers-${basePort}.json`), ...more
  };
  const child = spawn(process.execPath, [SERVERS], {
    cwd: root,
    env: { ...process.env, [SETTINGS_VARIABLE]: JSON.stringify(settings) },
    stdio: [stdin, "pipe", "pipe"],
    detached: true
  });
  const launcher = { child, errors: "" };
  child.stderr.on("data", (chunk) => { launcher.errors += chunk; });
  return launcher;
}

/** The launcher's exit code; one still running after `ms` is killed with its servers, and that is the answer. */
async function exitOf(child, ms = 15_000) {
  const timer = setTimeout(() => process.kill(-child.pid, "SIGKILL"), ms);
  const [code, signal] = await once(child, "exit");
  clearTimeout(timer);
  return code ?? signal;
}

function answers(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  });
}

// An app server that sends its web build as most apps did before the kernel's web build responses: its page with no
// Cache-Control, its content-hashed script revalidated on every load and never compressed.
const REVALIDATING_SERVER = `import http from "node:http";
const script = "export const rows = [" + Array.from({ length: 200 }, (_, index) => \`"row \${index}"\`).join(", ") + "];";
http.createServer((request, response) => {
  if (request.url === "/api/health") return response.end("{}");
  if (request.url === "/assets/index-AbCd12_-.js") {
    response.setHeader("content-type", "text/javascript; charset=utf-8");
    response.setHeader("cache-control", "public, max-age=0");
    return response.end(script);
  }
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end('<!doctype html><script type="module" src="/assets/index-AbCd12_-.js"></script>');
}).listen(Number(process.env.PORT), process.env.HOST);
`;

test("a local run stops before its tests when the app server sends its web build for browsers to fetch again, naming the fix", async () => {
  await withProject({ ...LAUNCHER_APP, "server.mjs": REVALIDATING_SERVER }, async (root) => {
    const basePort = await freeConsecutivePorts(1);
    const launcher = launchServers(root, basePort, 1);
    assert.equal(await exitOf(launcher.child), 1);
    assert.doesNotMatch(launcher.errors, /warning:|warns in this JSKIT release/u);
    assert.match(launcher.errors, /The app server does not send its web build as browsers should keep it:/u);
    assert.match(launcher.errors, /^\/: Cache-Control is missing/mu);
    assert.match(launcher.errors, /^\/assets\/index-AbCd12_-\.js: Cache-Control is "public, max-age=0"/mu);
    assert.match(launcher.errors, /^\/assets\/index-AbCd12_-\.js: sent uncompressed/mu);
    assert.match(launcher.errors, /createWebBuildResponses\(\{ distRoot \}\)/u);
    assert.match(launcher.errors, /guide\/framework\/speed-pass#serving-the-build/u);
    assert.equal(await answers(basePort), false);
  });
});

test("a local run refuses a port that already answers before it builds, prepares or starts anything", async () => {
  await withProject(LAUNCHER_APP, async (root) => {
    const basePort = await freeConsecutivePorts(2);
    // A server an earlier run left on worker 1's port, answering as the app's server would.
    const occupant = http.createServer((request, response) => response.end("{}"));
    await new Promise((resolve) => occupant.listen(basePort + 1, "127.0.0.1", resolve));
    try {
      const launcher = launchServers(root, basePort, 2);
      assert.equal(await exitOf(launcher.child), 1);
      assert.match(launcher.errors, new RegExp(`Port ${basePort + 1} on 127\\.0\\.0\\.1 already answers`, "u"));
      await assert.rejects(readFile(path.join(root, "dist", "index.html")), { code: "ENOENT" });
      assert.equal(await answers(basePort), false);
    } finally {
      occupant.closeAllConnections();
      await new Promise((resolve) => occupant.close(resolve));
    }
  });
});

test("a local run's servers have stopped when the launcher exits, whether Playwright stops it or its stdin pipe ends", async () => {
  await withProject(LAUNCHER_APP, async (root) => {
    // A Playwright that ends without stopping its webServer leaves only the end of that stdin pipe.
    for (const [stop, exitCode] of [["stdin", 1], ["SIGTERM", 143]]) {
      const basePort = await freeConsecutivePorts(2);
      const { child } = launchServers(root, basePort, 2, "pipe");
      await waitForReady(child);
      assert.deepEqual(await Promise.all([answers(basePort), answers(basePort + 1)]), [true, true], stop);
      if (stop === "stdin") child.stdin.end();
      else child.kill("SIGTERM");
      assert.equal(await exitOf(child), exitCode, stop);
      assert.deepEqual(await Promise.all([answers(basePort), answers(basePort + 1)]), [false, false], stop);
    }
  });
});

test("a launcher stopped while it builds the frontend stops that build before it gives the build lock back", async () => {
  await withProject({
    ...LAUNCHER_APP,
    "slow-build.mjs": 'process.stderr.write(`slow build ${process.pid}\\n`);\nsetTimeout(() => {}, 60_000);\n'
  }, async (root) => {
    const launcher = launchServers(root, await freeConsecutivePorts(1), 1, "ignore", { build: "node ./slow-build.mjs" });
    const pid = await new Promise((resolve) => {
      const look = () => {
        const found = /slow build (\d+)/u.exec(launcher.errors);
        if (found) resolve(Number(found[1]));
      };
      launcher.child.stderr.on("data", look);
      look();
    });
    const runs = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      launcher.child.kill("SIGTERM");
      assert.equal(await exitOf(launcher.child), 143);
      assert.equal(runs(), false, "the build still runs");
      const locks = path.join(root, "node_modules", ".cache", "jskit-browser-test-build-lock");
      assert.deepEqual((await readdir(locks)).filter((name) => /^\d+$/u.test(name)), [], "no generation of the lock is held");
    } finally {
      if (runs()) process.kill(pid, "SIGKILL");
    }
  });
});

test("a launcher stopped while `npm run build` runs the second command of its script stops that command too", async () => {
  await withProject({
    ...LAUNCHER_APP,
    "package.json": { name: "app", type: "module", scripts: { build: "node first.mjs && node slow.mjs" } },
    "first.mjs": 'import { mkdirSync } from "node:fs";\nmkdirSync("dist", { recursive: true });\n',
    // It keeps writing dist/ until it is stopped.
    "slow.mjs": 'import { writeFileSync } from "node:fs";\nprocess.stderr.write(`slow build ${process.pid}\\n`);\n' +
      'setInterval(() => writeFileSync("dist/tick", String(Date.now())), 100);\n'
  }, async (root) => {
    const launcher = launchServers(root, await freeConsecutivePorts(1), 1, "ignore", { build: "npm run build" });
    const pid = await new Promise((resolve) => {
      const look = () => {
        const found = /slow build (\d+)/u.exec(launcher.errors);
        if (found) resolve(Number(found[1]));
      };
      launcher.child.stderr.on("data", look);
      look();
    });
    const runs = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      launcher.child.kill("SIGTERM");
      assert.equal(await exitOf(launcher.child), 143);
      assert.equal(runs(), false, "the build's second command still runs");
      const locks = path.join(root, "node_modules", ".cache", "jskit-browser-test-build-lock");
      assert.deepEqual((await readdir(locks)).filter((name) => /^\d+$/u.test(name)), [], "no generation of the lock is held");
    } finally {
      if (runs()) process.kill(pid, "SIGKILL");
    }
  });
});

test("the launcher records the peak memory of its largest app server as its servers stop, and prints the reason for fewer workers", {
  skip: process.platform !== "linux" && "a server's peak memory is read from /proc"
}, async () => {
  // Each server holds 96 MiB more than an idle one.
  const hungry = APP_SERVER.replace("import http from \"node:http\";",
    "import http from \"node:http\";\nglobalThis.held = Buffer.alloc(96 * 1024 * 1024, 1);");
  assert.notEqual(hungry, APP_SERVER);
  await withProject({ ...LAUNCHER_APP, "server.mjs": hungry }, async (root) => {
    const basePort = await freeConsecutivePorts(2);
    const memory = "2 workers, not the 4 the test budget allows: 5.0 GiB of memory is available, and the largest app server " +
      "peaked at 2.0 GiB in the last run (only the app servers are measured, not the browsers or Playwright's own processes)";
    const { child } = launchServers(root, basePort, 2, "pipe", { memory });
    try {
      const output = await waitForReady(child);
      assert.ok(output.split("\n").includes(`[browser-tests] ${memory}.`), output);
      child.kill("SIGTERM");
      assert.equal(await exitOf(child), 143);
    } finally {
      // A failed check leaves the launcher and its servers running: they stop with the test.
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
    }
    const { serverPeakBytes } = JSON.parse(await readFile(path.join(root, SERVER_MEMORY), "utf8"));
    assert.ok(serverPeakBytes >= 96 * 1024 * 1024 && serverPeakBytes < GIB, String(serverPeakBytes));
  });
});

// An app's Playwright config as the foundations write it, with the fixture's own server, build, database and sign-in.
const TARGET_CONFIG = `import { browserTestConfig } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../scripts/browser-tests.mjs",
  import.meta.url))).href)};
export default browserTestConfig({ server: "node ./server.mjs", build: "node ./build.mjs", prepare: "tests/e2e/databases.mjs",
  env: { EMAIL_DRIVER: "simulate" }, signIn: "tests/e2e/sign-in.mjs" });
`;

/** `jskit browser-test-server` with these arguments and environment in `root`, in its own process group. */
function serveTarget(root, args, env = {}) {
  const child = spawn(process.execPath, [JSKIT, "browser-test-server", ...args], {
    cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], detached: true
  });
  const target = { child, output: "", errors: "" };
  child.stdout.on("data", (chunk) => { target.output += chunk; });
  child.stderr.on("data", (chunk) => { target.errors += chunk; });
  return target;
}

/** Waits until the target's output matches each pattern, or fails with what it said. */
async function outputMatches(target, patterns, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (!patterns.every((pattern) => pattern.test(target.output))) {
    if (Date.now() > deadline || target.child.exitCode !== null) {
      throw new Error(`the target said: ${target.output}${target.errors}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("jskit browser-test-server serves the app on a host's address as one worker of a local run: built, on its own prepared database, APP_ENV=test", async () => {
  await withProject({
    ...LAUNCHER_APP,
    "server.mjs": `${APP_SERVER}console.log("the app server says hello");\n`,
    "tests/e2e/sign-in.mjs": SIGN_IN,
    "playwright.config.mjs": TARGET_CONFIG
  }, async (root) => {
    const port = await freeConsecutivePorts(2);
    // A host's target environment: the development app's settings and a suite runner's leftovers, which give way.
    const target = serveTarget(root, ["127.0.0.1", String(port)], {
      APP_ENV: "development", DB_NAME: "app_development", EMAIL_DRIVER: "smtp",
      PLAYWRIGHT_BASE_URL: "http://127.0.0.1:9", PLAYWRIGHT_WORKERS: "4", TEST_PARALLEL_INDEX: "3"
    });
    try {
      await outputMatches(target, [/Frontend built in/u, /^jskit browser tests: 1 server\(s\) ready/mu, /the app server says hello/u]);
      // Its start says when the server first answered and, on Linux, the CPU its start used: a start that computes
      // reads near its time, one that waits on something shared far below it.
      const cpu = process.platform === "linux" ? ", \\d+\\.\\ds of CPU" : "";
      assert.match(target.output, new RegExp("The browser test server of worker 0 \\(http://127\\.0\\.0\\.1:\\d+\\) started in " +
        `\\d+\\.\\ds \\(first answer at \\d+\\.\\ds${cpu}\\)\\.`, "u"));
      assert.equal(await readFile(path.join(root, "dist", "index.html"), "utf8"), "built");
      assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/api/health`)).json(), {
        port: String(port), database: "app_browser_0", index: "0", publicUrl: `http://127.0.0.1:${port}`,
        driver: "simulate", appEnv: "test", browserTestServer: "1"
      });
      assert.equal(await answers(port + 1), false);
      // The host's suite signs in with the login state its host supplies: the target makes none.
      const cache = await readdir(path.join(root, "node_modules", ".cache", "jskit-browser-tests"));
      assert.deepEqual(cache, [`workers-${port}.json`]);
      target.child.kill("SIGTERM");
      assert.equal(await exitOf(target.child), 143);
      assert.equal(await answers(port), false);
    } finally {
      if (target.child.exitCode === null) process.kill(-target.child.pid, "SIGKILL");
    }
  });
});

// A host stops a target as a terminal does: Vibe64 closes its pseudo-terminal with SIGHUP (node-pty's kill()), then
// signals the process group with SIGTERM. Either way the servers stop before the target exits.
test("jskit browser-test-server stops its servers on a host's SIGTERM or a terminal's SIGHUP", async () => {
  await withProject({
    ...LAUNCHER_APP,
    "tests/e2e/sign-in.mjs": SIGN_IN,
    "playwright.config.mjs": TARGET_CONFIG
  }, async (root) => {
    for (const [signal, exitCode] of [["SIGTERM", 143], ["SIGHUP", 129]]) {
      const port = await freeConsecutivePorts(3);
      const target = serveTarget(root, ["127.0.0.1", String(port), "3"]);
      try {
        await outputMatches(target, [/^jskit browser tests: 3 server\(s\) ready/mu]);
        target.child.kill(signal);
        assert.equal(await exitOf(target.child), exitCode, `${signal}: ${target.output}${target.errors}`);
        for (const index of [0, 1, 2]) assert.equal(await answers(port + index), false, signal);
      } finally {
        if (target.child.exitCode === null) process.kill(-target.child.pid, "SIGKILL");
      }
    }
  });
});

// A host's stop signals a target more than once: Vibe64's wrapper sends the launch SIGTERM when its terminal hangs up,
// the hang-up itself sends SIGHUP, and the host's stop sends the whole process group SIGTERM. A launcher that handled
// each signal once was killed by the second SIGTERM in the middle of its stop, before its servers had stopped.
test("jskit browser-test-server stopped by a host's repeated signals still stops its servers, and exits as the first one asks", async () => {
  await withProject({
    ...LAUNCHER_APP,
    "tests/e2e/sign-in.mjs": SIGN_IN,
    "playwright.config.mjs": TARGET_CONFIG
  }, async (root) => {
    const port = await freeConsecutivePorts(3);
    const target = serveTarget(root, ["127.0.0.1", String(port), "3"]);
    try {
      await outputMatches(target, [/^jskit browser tests: 3 server\(s\) ready/mu]);
      const exited = exitOf(target.child);
      for (const signal of ["SIGTERM", "SIGHUP", "SIGTERM", "SIGINT"]) {
        if (target.child.exitCode === null && target.child.signalCode === null) target.child.kill(signal);
        // jskit-test: fixed-wait - the gap between a person's repeated signals, each arriving while the servers stop
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(await exited, 143, `ended by ${target.child.signalCode || target.child.exitCode}: ${target.output}${target.errors}`);
      for (const index of [0, 1, 2]) assert.equal(await answers(port + index), false);
    } finally {
      if (target.child.exitCode === null && target.child.signalCode === null) process.kill(-target.child.pid, "SIGKILL");
    }
  });
});

// A target's output can go before its stop does: a host's pseudo-terminal answers EIO once it has hung up, and a pipe
// whose reader has gone answers EPIPE. Its servers' output still reaches the launcher's own, and a write that failed
// there killed the launcher before its stop ended its servers (Vibe64's two-size check left them at four workers).
test("jskit browser-test-server whose output has gone still stops its servers", async () => {
  const loggingServer = APP_SERVER.replace("http.createServer((request, response) => {",
    "http.createServer((request, response) => {\n  console.log(`the app server answers ${request.url}`);");
  await withProject({
    ...LAUNCHER_APP,
    "server.mjs": loggingServer,
    "tests/e2e/sign-in.mjs": SIGN_IN,
    "playwright.config.mjs": TARGET_CONFIG
  }, async (root) => {
    const port = await freeConsecutivePorts(3);
    const target = serveTarget(root, ["127.0.0.1", String(port), "3"]);
    try {
      await outputMatches(target, [/^jskit browser tests: 3 server\(s\) ready/mu]);
      // Its output's reader goes, and a server then writes through the launcher's output.
      target.child.stdout.destroy();
      target.child.stderr.destroy();
      assert.equal((await fetch(`http://127.0.0.1:${port}/output-gone`)).status, 200);
      assert.equal(await exitOf(target.child), 1, "a target whose output has gone stops");
      for (const index of [0, 1, 2]) assert.equal(await answers(port + index), false);
    } finally {
      if (target.child.exitCode === null) process.kill(-target.child.pid, "SIGKILL");
    }
  });
});

test("jskit browser-test-server serves as many app servers as a host asks, each on its own port and prepared database, prepared once", async () => {
  await withProject({
    ...LAUNCHER_APP,
    "tests/e2e/sign-in.mjs": SIGN_IN,
    "playwright.config.mjs": TARGET_CONFIG
  }, async (root) => {
    const port = await freeConsecutivePorts(4);
    // A suite runner's server list left in the host's environment is not this server's.
    const target = serveTarget(root, ["127.0.0.1", String(port), "3"], {
      PLAYWRIGHT_WORKER_TARGETS: JSON.stringify([{ baseURL: "http://127.0.0.1:9" }, { baseURL: "http://127.0.0.1:10" }])
    });
    try {
      await outputMatches(target, [/Frontend built in/u, /^jskit browser tests: 3 server\(s\) ready/mu]);
      assert.equal(target.output.match(/Frontend built in/gu).length, 1, "one build serves every server");
      for (const index of [0, 1, 2]) {
        assert.deepEqual(await (await fetch(`http://127.0.0.1:${port + index}/api/health`)).json(), {
          port: String(port + index), database: `app_browser_${index}`, index: String(index),
          publicUrl: `http://127.0.0.1:${port + index}`, driver: "simulate", appEnv: "test",
          browserTestServer: "1"
        });
      }
      assert.equal(await answers(port + 3), false);
      const cache = path.join(root, "node_modules", ".cache", "jskit-browser-tests");
      assert.deepEqual(await readdir(cache), [`workers-${port}.json`]);
      assert.equal(JSON.parse(await readFile(path.join(cache, `workers-${port}.json`), "utf8")).length, 3,
        "the app's prepare ran once, for every server");
      target.child.kill("SIGTERM");
      assert.equal(await exitOf(target.child), 143);
      for (const index of [0, 1, 2]) assert.equal(await answers(port + index), false);
    } finally {
      if (target.child.exitCode === null) process.kill(-target.child.pid, "SIGKILL");
    }
  });
});

// The app's knexfile settings, which a spec that opens the database itself reads.
const KNEX_MIGRATION_CONFIG = pathToFileURL(fileURLToPath(new URL("../../../packages/database-runtime/src/server/knexMigrationConfig.js",
  import.meta.url))).href;
// A server whose "rows" are files named after its database, so a spec's row reaches it only through that database.
const ROW_SERVER = `import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
http.createServer((request, response) => {
  response.setHeader("content-type", "application/json");
  const rows = \`rows/\${process.env.DB_NAME}.json\`;
  response.end(request.url === "/api/rows" && existsSync(rows) ? readFileSync(rows, "utf8") : "{}");
}).listen(Number(process.env.PORT), process.env.HOST);
`;
// A spec that writes a row through the app's knexfile settings, as one confirming an email does, and asks its own
// server for it. It first waits for the other worker, so each of the two runs at once on its own worker and server.
const ROW_SPEC = `import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "@playwright/test";
import { createKnexMigrationConfig } from ${JSON.stringify(KNEX_MIGRATION_CONFIG)};
test("a row the spec writes through the app's knex reaches its own server", async ({ request }, testInfo) => {
  mkdirSync("started", { recursive: true });
  writeFileSync(\`started/\${testInfo.parallelIndex}\`, "");
  for (let waited = 0; readdirSync("started").length < 2 && waited < 15_000; waited += 50) await delay(50);
  const { connection } = createKnexMigrationConfig({ client: "mysql2", environment: process.env });
  mkdirSync("rows", { recursive: true });
  writeFileSync(\`rows/\${connection.database}.json\`, JSON.stringify({ worker: testInfo.parallelIndex }));
  expect(await (await request.get("/api/rows")).json()).toEqual({ worker: testInfo.parallelIndex });
});
`;

/** A proxy on a port of its own to `port`, as a host's direct application endpoint reaches a server. */
async function proxyTo(port) {
  const proxy = net.createServer((socket) => {
    const upstream = net.connect(port, "127.0.0.1");
    socket.pipe(upstream).pipe(socket);
    for (const end of [socket, upstream]) end.on("error", () => { socket.destroy(); upstream.destroy(); });
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  return proxy;
}

/** `playwright test` in `root` as a host's managed run, with this environment; its exit code and output. */
async function managedSuite(root, env) {
  // The suite gets the host's settings in `env` alone: a runner's own, such as a test host's lane port in PLAYWRIGHT_PORT,
  // are not this host's.
  const environment = { ...process.env };
  for (const name of ["NODE_TEST_CONTEXT", "PLAYWRIGHT_WORKERS", "TEST_PARALLEL_INDEX", "PLAYWRIGHT_STORAGE_STATE", "PLAYWRIGHT_PORT",
    "PLAYWRIGHT_BASE_URL", "PLAYWRIGHT_WORKER_TARGETS"]) {
    delete environment[name];
  }
  Object.assign(environment, env);
  const child = spawn(process.execPath, [path.join(PLAYWRIGHT, "cli.js"), "test"], {
    cwd: root, env: environment, stdio: ["ignore", "pipe", "pipe"], detached: true
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
  try {
    return { code: await exitOf(child, 60_000), output };
  } finally {
    if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
  }
}

test("a managed run gives each Playwright worker its own server's database, so a row a spec writes through the app's knex reaches that server", async () => {
  await withProject({
    ...LAUNCHER_APP,
    "server.mjs": ROW_SERVER,
    "tests/e2e/sign-in.mjs": SIGN_IN,
    "tests/e2e/row-0.spec.mjs": ROW_SPEC,
    "tests/e2e/row-1.spec.mjs": ROW_SPEC,
    "playwright.config.mjs": TARGET_CONFIG
  }, async (root) => {
    await mkdir(path.join(root, "node_modules", "@playwright"), { recursive: true });
    await symlink(PLAYWRIGHT, path.join(root, "node_modules", "@playwright", "test"));
    const port = await freeConsecutivePorts(2);
    const target = serveTarget(root, ["127.0.0.1", String(port), "2"]);
    // The host reaches each server through a port of its own, so no target's port is the one its server was given.
    const proxies = await Promise.all([proxyTo(port), proxyTo(port + 1)]);
    try {
      await outputMatches(target, [/^jskit browser tests: 2 server\(s\) ready/mu]);
      const targets = proxies.map((proxy) => ({ baseURL: `http://127.0.0.1:${proxy.address().port}` }));
      // The host's suite runs with the session's own database settings, a development database's name among them.
      const host = { PLAYWRIGHT_BASE_URL: targets[0].baseURL, PLAYWRIGHT_WORKER_TARGETS: JSON.stringify(targets),
        DB_CLIENT: "mysql2", DB_HOST: "127.0.0.1", DB_USER: "app", DB_PASSWORD: "", DB_NAME: "app_development" };

      // Without the port it started the servers on, a worker cannot know its server's database: it opens none.
      const unknown = await managedSuite(root, host);
      assert.equal(unknown.code, 1, unknown.output);
      assert.match(unknown.output, /DB_NAME names app_development, which is not one of the test databases this Playwright worker was given \(none\)/u);
      assert.match(unknown.output, /PLAYWRIGHT_PORT/u);
      await assert.rejects(readdir(path.join(root, "rows")), { code: "ENOENT" }, "nothing was written");

      const known = await managedSuite(root, { ...host, PLAYWRIGHT_PORT: String(port) });
      assert.equal(known.code, 0, known.output);
      assert.match(known.output, /2 passed/u);
      assert.deepEqual((await readdir(path.join(root, "rows"))).sort(), ["app_browser_0.json", "app_browser_1.json"]);
    } finally {
      await Promise.all(proxies.map((proxy) => new Promise((resolve) => proxy.close(resolve))));
      if (target.child.exitCode === null) process.kill(-target.child.pid, "SIGKILL");
    }
  });
});

test("jskit browser-test-server refuses, naming the fix, an app whose Playwright config is not browserTestConfig() and a missing port", async () => {
  const port = String(await freeConsecutivePorts(1));
  for (const [files, args, env, refusal] of [
    [{ "package.json": { name: "app", type: "module" } }, ["127.0.0.1", port], {},
      /browserTestConfig\(\) describes, and playwright\.config\.mjs is missing: export defineConfig\(browserTestConfig/u],
    [{ "package.json": { name: "app", type: "module" }, "playwright.config.mjs": "export default { testDir: \"./tests/e2e\" };\n" },
      ["127.0.0.1", port], {},
      /browserTestConfig\(\) describes, and playwright\.config\.mjs does not use it: export defineConfig\(browserTestConfig/u],
    [{ "package.json": { name: "app", type: "module" }, "playwright.config.mjs": TARGET_CONFIG }, [], { PORT: "" },
      /needs the port to serve on/u],
    ...["0", "65", "two", "1.5"].map((workers) => [{ "package.json": { name: "app", type: "module" }, "playwright.config.mjs": TARGET_CONFIG },
      ["127.0.0.1", port, workers], {}, new RegExp(`serves 1 to 64 app servers, not ${workers.replace(".", "\\.")}`, "u")]),
    [{ "package.json": { name: "app", type: "module" }, "playwright.config.mjs": TARGET_CONFIG }, ["127.0.0.1", port, "2", "x"], {},
      /Usage: jskit browser-test-server \[host\] \[port\] \[workers\]/u]
  ]) {
    await withProject(files, async (root) => {
      const target = serveTarget(root, args, env);
      assert.equal(await exitOf(target.child), 1);
      assert.match(target.errors, refusal);
      assert.equal(await answers(Number(port)), false);
    });
  }
});

async function findings(root) {
  const result = await checkTestRuns({ projectRoot: root, manifests: await discoverProjectManifests(root) });
  return result.findings.map(({ file, line, rule }) => `${file}:${line} ${rule}`);
}

const HARNESS_CONFIG = `import { defineConfig } from "@playwright/test";
import { browserTestConfig } from "@jskit-ai/jskit-catalog/browser-tests";

export default defineConfig(browserTestConfig({ testDir: "./tests/e2e" }));
`;

test("jskit check passes a Playwright config built by browserTestConfig() and fails one that drops its isolation or its time reporter", async () => {
  const app = (config, scripts = {}) => ({
    "package.json": { name: "browser-app", scripts: { "test:e2e": "playwright test tests/e2e", ...scripts } },
    "playwright.config.mjs": config
  });
  await withProject(app(HARNESS_CONFIG), async (root) => assert.deepEqual(await findings(root), []));
  const overridden = HARNESS_CONFIG.replace("(browserTestConfig({ testDir: \"./tests/e2e\" }))",
    "({ ...browserTestConfig({ testDir: \"./tests/e2e\" }), workers: 1, globalTimeout: 0 })");
  assert.notEqual(overridden, HARNESS_CONFIG);
  await withProject(app(overridden),
    async (root) => assert.deepEqual(await findings(root), [
      "playwright.config.mjs:4 test/playwright-workers",
      "playwright.config.mjs:4 test/playwright-global-timeout"
    ]));
  // A config's own reporters replace the harness's, and with them the one that holds each test to its time budget.
  const ownReporter = (reporter) => HARNESS_CONFIG.replace("(browserTestConfig({ testDir: \"./tests/e2e\" }))",
    `({ ...browserTestConfig({ testDir: "./tests/e2e" }), reporter: ${reporter} })`);
  await withProject(app(ownReporter("[[\"html\"]]")),
    async (root) => assert.deepEqual(await findings(root), ["playwright.config.mjs:4 test/playwright-time-reporter"]));
  await withProject(app(ownReporter("[[\"html\"], [\"@jskit-ai/jskit-catalog/browser-test-times\"]]")),
    async (root) => assert.deepEqual(await findings(root), []));
  // Spreading the harness's reporters keeps it too.
  await withProject(app(ownReporter("[...browserTestConfig({ testDir: \"./tests/e2e\" }).reporter, [\"./tests/e2e/own-reporter.mjs\"]]")),
    async (root) => assert.deepEqual(await findings(root), []));
  // Every case the config chooses between keeps it, a shorthand property's variable too, and a comment or an import
  // naming it keeps nothing; the finding names the code's line. The harness's globalTeardown is kept the same way.
  const harnessed = (lines) => "import { defineConfig } from \"@playwright/test\";\n" +
    "import { browserTestConfig } from \"@jskit-ai/jskit-catalog/browser-tests\";\n" +
    "import \"@jskit-ai/jskit-catalog/browser-test-times\";\n" +
    `const harness = browserTestConfig({ testDir: "./tests/e2e" });\n${lines}\n`;
  const ownConfigs = {
    "chooses.config.mjs": harnessed("export default defineConfig({\n  ...harness,\n  reporter: process.env.CI ? [[\"github\"]] : [...harness.reporter]\n});"),
    "shorthand.config.mjs": harnessed("const reporter = [[\"html\"]];\nexport default defineConfig({ ...harness, reporter });"),
    "commented.config.mjs": harnessed("export default defineConfig({\n  ...harness,\n  // [\"list\"], [\"@jskit-ai/jskit-catalog/browser-test-times\"]\n  reporter: [[\"html\"]]\n});"),
    "teardown.config.mjs": harnessed("export default defineConfig({ ...harness, globalTeardown: \"./tests/e2e/teardown.mjs\" });"),
    "kept.config.mjs": harnessed("const reporter = process.env.CI\n  ? [[\"github\"], ...harness.reporter]\n  : harness.reporter.concat([[\"html\"]]);\n" +
      "export default defineConfig({\n  ...harness,\n  reporter,\n  globalTeardown: [...harness.globalTeardown, \"./tests/e2e/teardown.mjs\"]\n});"),
    "full-path.config.mjs": harnessed("export default defineConfig({ ...harness, reporter: [[\"list\"], [\"/srv/app/node_modules/@jskit-ai/jskit-catalog/scripts/browser-test-times.mjs\"]] });"),
    // A binding the check cannot read, destructured or imported, is left alone; a nested teardown array is not kept.
    "destructured.config.mjs": harnessed("const { reporter, ...rest } = harness;\nexport default defineConfig({ ...rest, reporter });"),
    "imported.config.mjs": harnessed("import { reporter } from \"./tests/e2e/reporters.mjs\";\nexport default defineConfig({ ...harness, reporter });"),
    "nested.config.mjs": harnessed("export default defineConfig({ ...harness, globalTeardown: [harness.globalTeardown, \"./tests/e2e/teardown.mjs\"] });")
  };
  await withProject({
    "package.json": { name: "browser-app", scripts: Object.fromEntries(Object.keys(ownConfigs).map((name) => [`test:${name.split(".")[0]}`, `playwright test -c ${name}`])) },
    ...ownConfigs
  }, async (root) => assert.deepEqual(await findings(root), [
    "chooses.config.mjs:7 test/playwright-time-reporter",
    "commented.config.mjs:8 test/playwright-time-reporter",
    "nested.config.mjs:5 test/playwright-time-reporter",
    "shorthand.config.mjs:6 test/playwright-time-reporter",
    "teardown.config.mjs:5 test/playwright-time-reporter"
  ]));
  await withProject(app(HARNESS_CONFIG, { "test:e2e": "PLAYWRIGHT_WORKERS=1 playwright test", "test:all": "V64_TEST_CONCURRENCY=8 jskit test" }),
    async (root) => assert.deepEqual(await findings(root), [
      "package.json:4 test/fixed-concurrency",
      "package.json:5 test/fixed-concurrency"
    ]));
});

const WORKERS_IMPORT = "import { browserTestWorkers } from \"@jskit-ai/jskit-catalog/browser-tests\";\n";

test("jskit check fails a Playwright webServer on the development server, shared by every worker, or an unbounded run", async () => {
  const configs = {
    "develop.config.mjs": `${WORKERS_IMPORT}export default {\n  workers: browserTestWorkers(),\n  globalTimeout: 600_000,\n  webServer: { command: "npm run develop" }\n};\n`,
    "vite-dev.config.mjs": `${WORKERS_IMPORT}export default {\n  workers: browserTestWorkers(),\n  globalTimeout: 600_000,\n  webServer: { command: 'npx vite --port 4173' }\n};\n`,
    "built.config.mjs": `${WORKERS_IMPORT}export default {\n  workers: browserTestWorkers(),\n  globalTimeout: 600_000,\n  webServer: { command: "npm run build && node ./bin/server.js" }\n};\n`,
    "unbounded.config.mjs": `${WORKERS_IMPORT}export default {\n  workers: browserTestWorkers()\n};\n`,
    "bounded.config.mjs": `${WORKERS_IMPORT}export default {\n  workers: browserTestWorkers(),\n  globalTimeout: 600_000\n};\n`
  };
  await withProject({
    "package.json": {
      name: "shared-server",
      scripts: Object.fromEntries(Object.keys(configs).map((file) => [`test:${file.split(".")[0]}`, `playwright test -c ${file}`]))
    },
    ...configs
  }, async (root) => {
    assert.deepEqual(await findings(root), [
      "built.config.mjs:5 test/playwright-isolation",
      "develop.config.mjs:5 test/playwright-dev-server",
      "develop.config.mjs:5 test/playwright-isolation",
      "unbounded.config.mjs:1 test/playwright-global-timeout",
      "vite-dev.config.mjs:5 test/playwright-dev-server",
      "vite-dev.config.mjs:5 test/playwright-isolation"
    ]);
  });
});
