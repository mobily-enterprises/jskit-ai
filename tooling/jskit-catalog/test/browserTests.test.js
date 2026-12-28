import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as viteBuild } from "vite";
import { createKnexMigrationConfig } from "../../../packages/database-runtime/src/server/knexMigrationConfig.js";
import { createJskitClientBootstrapPlugin } from "../../../packages/kernel/client/vite/clientBootstrapPlugin.js";
import { buildFrontend } from "../scripts/browser-test-build.mjs";
import { SETTINGS_VARIABLE, browserTestConfig, browserTestServerPeakBytes, browserTestWorkers } from "../scripts/browser-tests.mjs";
import { discoverProjectManifests } from "../scripts/project-manifests.mjs";
import { checkTestRuns } from "../scripts/testing/runs.mjs";
import { freeConsecutivePorts } from "../../testUtils/ports.mjs";

const SERVERS = fileURLToPath(new URL("../scripts/browser-test-servers.mjs", import.meta.url));
const TIMES_REPORTER = fileURLToPath(new URL("../scripts/browser-test-times.mjs", import.meta.url));
const JSKIT = fileURLToPath(new URL("../scripts/jskit.mjs", import.meta.url));

async function writeFiles(root, files) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
}

async function withProject(files, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-browser-tests-"));
  try {
    await writeFiles(root, files);
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// The app's `vite build`, in this process, with the JSKIT plugin every app's Vite config has.
async function viteBuildHere(appRoot, environment) {
  const [previousDirectory, nodeEnv] = [process.cwd(), process.env.NODE_ENV];
  Object.assign(process.env, environment);
  process.chdir(appRoot);
  try {
    await viteBuild({ root: appRoot, configFile: false, logLevel: "silent", plugins: [createJskitClientBootstrapPlugin()] });
  } finally {
    process.chdir(previousDirectory);
    for (const name of Object.keys(environment)) delete process.env[name];
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
  }
}

// Whether a browser run builds the frontend again. File times come from a coarse clock, a tick of a few milliseconds:
// an edit in the tick a build starts in counts as made while it ran.
async function rebuilds(appRoot, run) {
  // jskit-test: fixed-wait - a tick of the file system's coarse clock, so an edit falls before or after a build
  await new Promise((resolve) => setTimeout(resolve, 20));
  return (await buildFrontend({ appRoot, run })).built;
}

// The built frontend's files with that extension, as one text.
async function builtFiles(appRoot, extension) {
  const assets = path.join(appRoot, "dist", "assets");
  const names = (await readdir(assets)).filter((name) => name.endsWith(extension));
  return (await Promise.all(names.map((name) => readFile(path.join(assets, name), "utf8")))).join("\n");
}

test("each local worker reaches its own server's port, and the run is bounded and reports its slowest tests", () => {
  const environment = { V64_TEST_CONCURRENCY: "4" };
  const config = browserTestConfig({ environment });
  // Half the budget: each worker drives a browser and its own server.
  assert.equal(config.workers, 2);
  assert.equal(config.testDir, "./tests/e2e");
  // 80 worker-minutes on 2 workers.
  assert.equal(config.globalTimeout, 40 * 60_000);
  // 3 times the largest budget, JSKIT's 30 s: the reporter warns about a test past its budget, and fails one past 3 times it.
  assert.equal(config.timeout, 90_000);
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
    workerEnvironments: path.resolve("node_modules", ".cache", "jskit-browser-tests", `workers-${basePort}.json`)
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
  assert.deepEqual([config.timeout, config.use.actionTimeout, config.use.navigationTimeout], [90_000, 15_000, 30_000]);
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
    // The first build added typed-router.d.ts, an input the next run sees.
    assert.deepEqual(await buildFrontend({ appRoot: root, run }), { built: true });
    assert.deepEqual(await buildFrontend({ appRoot: root, run }), { built: false });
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

test("the frontend build is keyed on what it read: a server-only edit reuses it; a client edit, a new client file or an edit " +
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
      "packages/billing/src/server/charge.js": "export const charge = () => 1;\n"
    }, async (root) => {
      let builds = 0;
      let duringBuild = null;
      const run = async (command, appRoot, environment) => {
        builds += 1;
        try {
          await viteBuildHere(appRoot, environment);
          await duringBuild?.();
        } finally {
          duringBuild = null;
        }
      };
      assert.equal(await rebuilds(root, run), true);
      assert.equal(await rebuilds(root, run), false);
      for (const [file, content] of [
        ["packages/billing/src/server/charge.js", "export const charge = () => 2;\n"],
        ["packages/billing/src/server/refund.js", "export const refund = () => 1;\n"]
      ]) {
        await writeFile(path.join(root, file), content);
        assert.equal(await rebuilds(root, run), false, `${file} is server code`);
      }
      for (const [file, content] of [
        ["packages/billing/src/client/badge.js", 'export const badge = "due";\n'],
        ["src/pages/about.js", 'export default "about";\n'],
        ["packages/billing/src/client/receipt.js", 'export const receipt = "sent";\n'],
        ["packages/billing/package.json", '{ "name": "@local/billing", "private": true, "type": "module", "sideEffects": false }\n']
      ]) {
        await writeFile(path.join(root, file), content);
        assert.equal(await rebuilds(root, run), true, `${file} is read by the build, or sits beside what it read`);
      }
      assert.match(await builtFiles(root, ".js"), /about/u, "the new page is in the build");

      // An edit that lands while the build runs, after it read the file: that build holds the old code, so the next run
      // builds again, with the edit.
      const badge = path.join(root, "packages/billing/src/client/badge.js");
      await writeFile(badge, 'export const badge = "overdue";\n');
      duringBuild = () => writeFile(badge, 'export const badge = "refunded";\n');
      assert.equal(await rebuilds(root, run), true);
      assert.match(await builtFiles(root, ".js"), /overdue/u);
      assert.equal(await rebuilds(root, run), true, "a build an edit landed in is not reused");
      assert.match(await builtFiles(root, ".js"), /refunded/u);
      assert.equal(await rebuilds(root, run), false);

      // The same edit made by a copy that keeps the file's old modification time (rsync -a, cp -p): its change time
      // still falls in the build.
      const longAgo = new Date(Date.now() - 86_400_000);
      await writeFile(badge, 'export const badge = "waived";\n');
      duringBuild = async () => {
        await writeFile(badge, 'export const badge = "voided";\n');
        await utimes(badge, longAgo, longAgo);
      };
      assert.equal(await rebuilds(root, run), true);
      assert.match(await builtFiles(root, ".js"), /waived/u);
      assert.equal(await rebuilds(root, run), true, "a build a time-keeping copy landed in is not reused");
      assert.match(await builtFiles(root, ".js"), /voided/u);
      assert.equal(await rebuilds(root, run), false);
      assert.equal(builds, 9);
    });
  });

test("a style partial a stylesheet pulls in and an image the page names are build inputs, though no module of the build " +
  "is in their folders", async () => {
  await withProject({
    "package.json": { name: "app", private: true, type: "module" },
    // Over Vite's 4 KiB inline limit, so the build emits it as a file of its own.
    "index.html": '<!doctype html><html><body><img src="/src/assets/hero.png">' +
      '<script type="module" src="/src/main.js"></script></body></html>',
    "src/assets/hero.png": "a".repeat(5000),
    "src/main.js": 'import "./styles/main.css";\n',
    // As Sass's @use or @import pulls in styles/_tokens.scss: Vite's CSS plugin reads each file a stylesheet pulls in, a
    // preprocessor's or a plain @import's alike, inside that stylesheet's compile, so none of them is a module.
    "src/styles/main.css": '@import "./partials/_tokens.css";\nbody { margin: var(--gutter); }\n',
    "src/styles/partials/_tokens.css": ":root { --gutter: 17px; }\n",
    "src/server/charge.js": "export const charge = () => 1;\n"
  }, async (root) => {
    const run = (command, appRoot, environment) => viteBuildHere(appRoot, environment);
    assert.equal(await rebuilds(root, run), true);
    const steps = [
      ["unchanged", null, false],
      ["a server-only edit", ["src/server/charge.js", "export const charge = () => 2;\n"], false],
      ["an edit to the partial alone", ["src/styles/partials/_tokens.css", ":root { --gutter: 23px; }\n"], true],
      ["an edit to the image alone", ["src/assets/hero.png", "b".repeat(5000)], true],
      ["unchanged", null, false]
    ];
    const decisions = [];
    for (const [step, edit] of steps) {
      if (edit) await writeFile(path.join(root, edit[0]), edit[1]);
      decisions.push([step, await rebuilds(root, run)]);
    }
    assert.deepEqual(decisions, steps.map(([step, , rebuilt]) => [step, rebuilt]));
    assert.match(await builtFiles(root, ".css"), /--gutter:\s*23px/u);
  });
});

test("a bundled package's real path and manifest are build inputs: linking it to another copy, putting an installed copy " +
  "back or editing its manifest rebuilds; an edit to its file rebuilds, a server-only package beside it does not",
  async () => {
    const widget = (value, entry = "./index.js") => ({
      "package.json": { name: "@acme/widget", private: true, type: "module", exports: entry },
      "index.js": `export const widget = "${value}";\n`
    });
    const files = {
      "app/package.json": { name: "app", private: true, type: "module" },
      "app/index.html": '<!doctype html><html><body><script type="module" src="/src/main.js"></script></body></html>',
      "app/src/main.js": 'import { widget } from "@acme/widget";\ndocument.body.textContent = widget;\n'
    };
    // Two copies of the package beside the app, as a host links a connected checkout of a package into an app's
    // node_modules, or npm link does.
    for (const [checkout, value] of [["checkout-a", "widget-a"], ["checkout-b", "widget-b"]]) {
      for (const [file, content] of Object.entries(widget(value))) files[`${checkout}/widget/${file}`] = content;
    }
    await withProject(files, async (projects) => {
      const root = path.join(projects, "app");
      const installed = path.join(root, "node_modules", "@acme", "widget");
      await mkdir(path.dirname(installed), { recursive: true });
      await symlink(path.join(projects, "checkout-a", "widget"), installed, "dir");
      const run = (command, appRoot, environment) => viteBuildHere(appRoot, environment);
      const bundled = async () => (await builtFiles(root, ".js")).match(/widget-[a-z0-9]+/u)?.[0];
      assert.equal(await rebuilds(root, run), true);
      assert.equal(await rebuilds(root, run), false);
      const steps = [
        ["an edit to the linked package's file", true, "widget-a2",
          () => writeFile(path.join(projects, "checkout-a", "widget", "index.js"), 'export const widget = "widget-a2";\n')],
        ["a server-only package beside it in the checkout", false, "widget-a2",
          () => writeFiles(path.join(projects, "checkout-a", "notify"), {
            "package.json": { name: "@acme/notify", private: true, type: "module" },
            "index.js": "export const notify = () => 1;\n"
          })],
        ["linked to another copy", true, "widget-b", async () => {
          await unlink(installed);
          await symlink(path.join(projects, "checkout-b", "widget"), installed, "dir");
        }],
        ["unchanged", false, "widget-b", null],
        ["an installed copy put back in its place", true, "widget-npm", async () => {
          await unlink(installed);
          await writeFiles(installed, { ...widget("widget-npm"), "next.js": 'export const widget = "widget-next";\n' });
        }],
        ["the installed copy's manifest names another entry", true, "widget-next",
          () => writeFiles(installed, { "package.json": widget("", "./next.js")["package.json"] })],
        ["unchanged", false, "widget-next", null]
      ];
      const decisions = [];
      for (const [step, , , edit] of steps) {
        await edit?.();
        decisions.push([step, await rebuilds(root, run), await bundled()]);
      }
      assert.deepEqual(decisions, steps.map(([step, rebuilt, widgetValue]) => [step, rebuilt, widgetValue]));
    });
  });

test("each link in the node_modules folders Node searches is a build input, whatever its name and wherever it leads, " +
  "as is a link in a folder the build read from and a workspace's installed packages",
  async () => {
    const packageFiles = (name, value) => ({
      "package.json": { name, private: true, type: "module", exports: "./index.js" },
      "index.js": `export default "${value}";\n`
    });
    const files = {
      // The app is a workspace's, whose packages npm installs at the workspace's root.
      "workspace/package.json": { name: "workspace", private: true, workspaces: ["app"] },
      "workspace/node_modules/.package-lock.json": { lockfileVersion: 3, packages: {} },
      "workspace/app/package.json": { name: "app", private: true, type: "module" },
      "workspace/app/index.html": '<!doctype html><html><body><script type="module" src="/src/main.js"></script></body></html>',
      "workspace/app/src/main.js": 'import widget from "widget-dev";\nimport ui from "@acme/ui";\n' +
        'import label from "./shared/label.js";\ndocument.body.textContent = [widget, ui, label].join(" ");\n',
      "shared-a/label.js": 'export default "label-a";\n',
      "shared-b/label.js": 'export default "label-b";\n'
    };
    for (const [folder, name, value] of [
      ["workspace/app/packages/ui", "@acme/ui", "ui-local"],
      ["checkout-ui", "@acme/ui", "ui-checkout"],
      ["checkout-a/widget", "@acme/widget", "widget-a"],
      ["checkout-b/widget", "@acme/widget", "widget-b"]
    ]) {
      for (const [file, content] of Object.entries(packageFiles(name, value))) files[`${folder}/${file}`] = content;
    }
    await withProject(files, async (projects) => {
      const root = path.join(projects, "workspace", "app");
      const links = path.join(root, "node_modules");
      const relink = async (link, target) => {
        await unlink(link).catch(() => {});
        await symlink(target, link, "dir");
      };
      await mkdir(path.join(links, "@acme"), { recursive: true });
      // A link under another name than its package's (npm's alias, a file: dependency's key), one to a package inside
      // the app (a workspace's), and a folder under src linked to one outside the app.
      await relink(path.join(links, "widget-dev"), path.join(projects, "checkout-a", "widget"));
      await relink(path.join(links, "@acme", "ui"), path.join("..", "..", "packages", "ui"));
      await relink(path.join(root, "src", "shared"), path.join(projects, "shared-a"));
      const run = (command, appRoot, environment) => viteBuildHere(appRoot, environment);
      const bundled = async () => (await builtFiles(root, ".js")).match(/(?:widget|ui|label)-[a-z]+/gu)?.sort().join(" ");
      assert.equal(await rebuilds(root, run), true);
      assert.equal(await rebuilds(root, run), false);
      const steps = [
        ["the alias linked to another copy", true, "label-a ui-local widget-b",
          () => relink(path.join(links, "widget-dev"), path.join(projects, "checkout-b", "widget"))],
        ["the link into the app pointed outside it", true, "label-a ui-checkout widget-b",
          () => relink(path.join(links, "@acme", "ui"), path.join(projects, "checkout-ui"))],
        ["the folder under src linked to another", true, "label-b ui-checkout widget-b",
          () => relink(path.join(root, "src", "shared"), path.join(projects, "shared-b"))],
        ["the workspace's installed packages changed", true, "label-b ui-checkout widget-b",
          () => writeFiles(projects, { "workspace/node_modules/.package-lock.json": { lockfileVersion: 3, packages: { "node_modules/vite": {} } } })],
        ["unchanged", false, "label-b ui-checkout widget-b", null]
      ];
      const decisions = [];
      for (const [step, , , edit] of steps) {
        await edit?.();
        decisions.push([step, await rebuilds(root, run), await bundled()]);
      }
      assert.deepEqual(decisions, steps.map(([step, rebuilt, values]) => [step, rebuilt, values]));
    });
  });

test("a build lock its holder stopped touching is taken over, even when its process id now names a live process", async () => {
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>" }, async (root) => {
    const run = async () => {
      await mkdir(path.join(root, "dist"), { recursive: true });
      await writeFile(path.join(root, "dist", "index.html"), "<!-- built -->");
    };
    // A run killed mid-build left its lock; its process id is now another live process's, as after reuse in a namespace.
    const lock = path.join(root, "node_modules", ".cache", "jskit-browser-test-build.lock");
    await writeFiles(root, { "node_modules/.cache/jskit-browser-test-build.lock": String(process.pid) });
    const minuteAgo = new Date(Date.now() - 60_000);
    await utimes(lock, minuteAgo, minuteAgo);
    const built = await Promise.race([
      buildFrontend({ appRoot: root, run }),
      new Promise((resolve) => setTimeout(resolve, 5_000, "still waiting"))
    ]);
    assert.deepEqual(built, { built: true });
    await assert.rejects(stat(lock), { code: "ENOENT" });
  });
});

test("a run keeps its build lock fresh while it builds, and a waiter gives up in time, naming the holder", async () => {
  await withProject({ "package.json": { name: "app" }, "index.html": "<div id=app></div>" }, async (root) => {
    let builds = 0;
    const run = async () => {
      builds += 1;
      // jskit-test: fixed-wait - a build longer than the lock's stale age, which only the holder's touches keep fresh
      await new Promise((resolve) => setTimeout(resolve, 600));
      await mkdir(path.join(root, "dist"), { recursive: true });
      await writeFile(path.join(root, "dist", "index.html"), `<!-- build ${builds} -->`);
    };
    const lock = { staleMs: 200, waitMs: 5_000 };
    const both = await Promise.all([buildFrontend({ appRoot: root, run, lock }), buildFrontend({ appRoot: root, run, lock })]);
    assert.deepEqual(both.map(({ built }) => built).sort(), [false, true]);
    assert.equal(builds, 1);

    // A holder that is alive and touching its lock, but whose build outlasts the wait.
    const slow = Promise.withResolvers();
    const holder = buildFrontend({ appRoot: root, run: () => slow.promise, build: "npm run build:slow", lock: { staleMs: 200 } });
    // jskit-test: fixed-wait - lets the holder take the lock before the waiter starts
    await new Promise((resolve) => setTimeout(resolve, 50));
    await assert.rejects(buildFrontend({ appRoot: root, run, build: "npm run build:slow", lock: { staleMs: 200, waitMs: 400 } }),
      new RegExp(`process ${process.pid}\\b.*jskit-browser-test-build\\.lock`, "u"));
    slow.resolve();
    assert.deepEqual(await holder, { built: true });
  });
});

test("every file at the app's root is a build input except other dotfiles and notes, and runs in one tree build once", async () => {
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
      [".postcssrc.json", '{ "plugins": {} }\n', true],
      [".browserslistrc", "defaults\n", true],
      [".eslintcache", "[]", false],
      ["NOTES.md", "# notes\n", false]
    ]) {
      await writeFile(path.join(root, file), content);
      assert.equal((await buildFrontend({ appRoot: root, run })).built, rebuilt, file);
    }
    assert.equal(builds, 6);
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
  writeFileSync("started/" + testInfo.parallelIndex, "");
  for (let waited = 0; readdirSync("started").length < 2 && waited < 15_000; waited += 50) await delay(50);
  const { connection } = createKnexMigrationConfig({ client: "mysql2", environment: process.env });
  mkdirSync("rows", { recursive: true });
  writeFileSync("rows/" + connection.database + ".json", JSON.stringify({ worker: testInfo.parallelIndex }));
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

      // Without the port it started the servers on, a worker cannot know its server's database: it opens none. Checked
      // on the environment Playwright's worker gets from the config, as the run below proves a real worker takes it.
      const unknown = { ...host, TEST_PARALLEL_INDEX: "1" };
      browserTestConfig({ environment: unknown, cwd: root });
      assert.equal(unknown.DB_NAME, "app_development");
      assert.throws(() => createKnexMigrationConfig({ client: "mysql2", environment: unknown }),
        /DB_NAME names app_development, which is not one of the test databases this Playwright worker was given \(none\).*PLAYWRIGHT_PORT/u);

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
