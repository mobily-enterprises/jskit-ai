import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveLocalAuthConfig } from "../../../packages/auth-provider-local-core/src/server/lib/config.js";
import { createStorageBinding } from "../../../packages/storage-runtime/src/server/storageBinding.js";
import { SETTINGS_VARIABLE, browserTestConfig } from "../scripts/browser-tests.mjs";
import { freeConsecutivePorts } from "../../testUtils/ports.mjs";
import { testEnvironment } from "./support/environment.js";

// Under test, the files a JSKIT app writes in its own folder by default (uploads in runtime.storage, local auth's
// files) go to a folder of the run's, one for each worker, never into the app's folder; outside a test run they stay
// where development and production keep them.

const execFileAsync = promisify(execFile);
const SERVERS = fileURLToPath(new URL("../scripts/browser-test-servers.mjs", import.meta.url));
const JSKIT = fileURLToPath(new URL("../scripts/jskit.mjs", import.meta.url));
const STORAGE = JSON.stringify(new URL("../../../packages/storage-runtime/src/server/storageBinding.js", import.meta.url).href);
const LOCAL_AUTH = JSON.stringify(new URL("../../../packages/auth-provider-local-core/src/server/lib/config.js", import.meta.url).href);
const DAY_MS = 24 * 60 * 60_000;

/** An app in a folder of its own, and a folder of its own for the processes' TMPDIR, beside it. */
async function withApp(files, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-app-files-app-"));
  const tmp = await mkdtemp(path.join(os.tmpdir(), "jskit-app-files-tmp-"));
  try {
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), typeof content === "string" ? content : `${JSON.stringify(content)}\n`);
    }
    await run({ root, tmp });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(tmp, { recursive: true, force: true });
  }
}

/**
 * What runs left in `tmp`: a browser run's folder and a `jskit test` run's, each untouched for two days (a run that was
 * killed), and one of each a running run touched within the day.
 */
async function leaveRunFolders(tmp) {
  const twoDaysAgo = new Date(Date.now() - 2 * DAY_MS);
  for (const name of ["jskit-browser-test-files-killed", "jskit-test-times-killed"]) {
    await mkdir(path.join(tmp, name, "worker-0", "storage"), { recursive: true });
    await utimes(path.join(tmp, name), twoDaysAgo, twoDaysAgo);
  }
  for (const name of ["jskit-browser-test-files-running", "jskit-test-times-running"]) await mkdir(path.join(tmp, name));
}

const RUNNING = Object.freeze(["jskit-browser-test-files-running", "jskit-test-times-running"]);
const runFoldersIn = async (tmp) => (await readdir(tmp)).filter((name) => name.startsWith("jskit-")).sort();

function assertNothingInApp(root) {
  assert.equal(existsSync(path.join(root, "data")), false, "uploads were written into the app's folder (data/storage)");
  assert.equal(existsSync(path.join(root, ".jskit")), false, "local auth's files were written into the app's folder (.jskit/auth)");
}

// An app server on JSKIT's own runtime.storage and local auth: it saves an upload on a POST, and answers where its
// uploads and local auth's files are.
const APP_SERVER = `import http from "node:http";
import { createStorageBinding } from ${STORAGE};
import { resolveLocalAuthConfig } from ${LOCAL_AUTH};
const storage = createStorageBinding({ env: process.env, appRoot: process.cwd() });
const { storeDir } = resolveLocalAuthConfig({ appRoot: process.cwd(), env: process.env, fileBackend: true, emailRecovery: false });
http.createServer(async (request, response) => {
  if (request.method === "POST") await storage.setItem("uploads:avatar.txt", "uploaded");
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ storage: process.env.JSKIT_STORAGE_FS_BASE_PATH ?? null, auth: storeDir }));
}).listen(Number(process.env.PORT), process.env.HOST);
`;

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

test("each browser test server keeps its uploads and local auth's files in a folder of its own outside the app, which its " +
  "worker's process gets and the run removes when it stops; a killed run's folder goes once it is a day old", async () => {
  await withApp({ "package.json": { name: "app", type: "module" }, "server.mjs": APP_SERVER }, async ({ root, tmp }) => {
    await leaveRunFolders(tmp);
    const basePort = await freeConsecutivePorts(2);
    const settings = {
      workers: 2, host: "127.0.0.1", basePort, server: "node ./server.mjs", env: {}, health: "/api/health",
      workerEnvironments: path.join(root, "node_modules", ".cache", "jskit-browser-tests", `workers-${basePort}.json`)
    };
    // The launcher's environment holds this test file's own folders, which no server takes.
    const child = spawn(process.execPath, [SERVERS], {
      cwd: root,
      env: testEnvironment({ TMPDIR: tmp, [SETTINGS_VARIABLE]: JSON.stringify(settings) }),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true
    });
    try {
      await waitForReady(child);
      const answers = await Promise.all([0, 1].map(async (index) =>
        (await fetch(`http://127.0.0.1:${basePort + index}/upload`, { method: "POST" })).json()));
      assertNothingInApp(root);
      const [run] = (await runFoldersIn(tmp)).filter((name) => name.startsWith("jskit-browser-test-files-") && !RUNNING.includes(name));
      assert.ok(run, `no run folder in TMPDIR: ${JSON.stringify(answers)}`);
      const worker = (index) => path.join(tmp, run, `worker-${index}`);
      assert.deepEqual(answers, [0, 1].map((index) => ({ storage: path.join(worker(index), "storage"), auth: path.join(worker(index), "auth") })));
      for (const index of [0, 1]) {
        assert.equal(await readFile(path.join(worker(index), "storage", "uploads", "avatar.txt"), "utf8"), "uploaded");
        assert.ok(existsSync(path.join(worker(index), "auth", "session.secret")), `worker ${index}'s local auth secret`);
      }
      // A worker's own process gets its server's folders, as it gets its database.
      const playwrightWorker = { PLAYWRIGHT_PORT: String(basePort), TEST_PARALLEL_INDEX: "1" };
      browserTestConfig({ environment: playwrightWorker, cwd: root });
      assert.equal(playwrightWorker.JSKIT_STORAGE_FS_BASE_PATH, path.join(worker(1), "storage"));
      assert.equal(playwrightWorker.AUTH_LOCAL_STORE_DIR, path.join(worker(1), "auth"));
      assert.equal(playwrightWorker.AUTH_OIDC_STORE_DIR, path.join(worker(1), "auth"));
      // The killed runs' folders went as this run started; the running runs' stay.
      assert.deepEqual(await runFoldersIn(tmp), [run, ...RUNNING].sort());

      child.kill("SIGTERM");
      const [code] = await once(child, "exit");
      assert.equal(code, 143);
      assert.deepEqual(await runFoldersIn(tmp), [...RUNNING]);
    } finally {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // It and its servers have stopped.
      }
    }
  });
});

// A test file that saves an upload through runtime.storage and starts local auth, as a test of an app's server does,
// and reports where their files went, and where a process it starts would keep its uploads.
const UPLOADING_TEST = `import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createStorageBinding } from ${STORAGE};
import { resolveLocalAuthConfig } from ${LOCAL_AUTH};
test("saves an upload and starts local auth", async () => {
  const appRoot = process.cwd();
  await createStorageBinding({ env: process.env, appRoot }).setItem("uploads:avatar.txt", "uploaded");
  const { storeDir } = resolveLocalAuthConfig({ appRoot, env: process.env, fileBackend: true, emailRecovery: false });
  const storage = process.env.JSKIT_STORAGE_FS_BASE_PATH ?? path.join(appRoot, "data", "storage");
  const started = spawnSync(process.execPath, ["-e", "process.stdout.write(process.env.JSKIT_STORAGE_FS_BASE_PATH ?? '')"],
    { encoding: "utf8" }).stdout;
  appendFileSync(process.env.REPORT, JSON.stringify({ storage, auth: storeDir, started,
    upload: readFileSync(path.join(storage, "uploads", "avatar.txt"), "utf8"),
    secret: existsSync(path.join(storeDir, "session.secret")) }) + "\\n");
});
`;

test("jskit test gives each test file's process, and the processes it starts, a folder of its own outside the app for " +
  "uploads and local auth's files, removed when the run ends; a killed run's folder goes once it is a day old", async () => {
  await withApp({
    "package.json": { name: "app", type: "module" },
    "test/first.test.js": UPLOADING_TEST,
    "test/second.test.js": UPLOADING_TEST
  }, async ({ root, tmp }) => {
    await leaveRunFolders(tmp);
    const report = path.join(root, "report.jsonl");
    // This test file's own folders, in its environment, are not the run's files'.
    const env = testEnvironment({ V64_TEST_CONCURRENCY: "2", TMPDIR: tmp, REPORT: report });
    const outcome = await execFileAsync(process.execPath, [JSKIT, "test"], { cwd: root, env, timeout: 60_000 })
      .then((result) => ({ ...result, code: 0 }), (error) => error);
    const said = `stdout:\n${outcome.stdout}\nstderr:\n${outcome.stderr}`;
    assert.equal(outcome.code, 0, said);
    assertNothingInApp(root);
    const files = (await readFile(report, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(files.length, 2, said);
    for (const file of files) {
      const own = path.dirname(file.storage);
      assert.match(path.relative(tmp, own), /^jskit-test-times-[^/]+\/app-files-[^/]+$/u, JSON.stringify(file));
      assert.deepEqual(file, {
        storage: path.join(own, "storage"), auth: path.join(own, "auth"), started: path.join(own, "storage"), upload: "uploaded", secret: true
      });
    }
    assert.notEqual(files[0].storage, files[1].storage);
    // The run's own folder went as it ended, the killed runs' as it started; the running runs' stay.
    assert.deepEqual(await runFoldersIn(tmp), [...RUNNING]);
  });
});

test("outside a test run, uploads and local auth's files stay where development and production keep them: under the app, " +
  "or in the folders their settings name", async () => {
  await withApp({}, async ({ root, tmp }) => {
    const uploaded = async (env, folder) => {
      await createStorageBinding({ env, appRoot: root }).setItem("uploads:avatar.txt", "uploaded");
      return readFile(path.join(folder, "uploads", "avatar.txt"), "utf8");
    };
    const appStorage = path.join(root, "data", "storage");
    assert.equal(await uploaded({ APP_ENV: "development" }, appStorage), "uploaded");
    await rm(path.join(root, "data"), { recursive: true });
    const production = { APP_ENV: "production", JSKIT_STORAGE_DRIVER: "fs", JSKIT_STORAGE_FS_STAGING_OR_PRODUCTION_ACK: "true" };
    assert.equal(await uploaded(production, appStorage), "uploaded");
    const configured = path.join(tmp, "uploads");
    assert.equal(await uploaded({ APP_ENV: "development", JSKIT_STORAGE_FS_BASE_PATH: configured }, configured), "uploaded");

    const storeDir = (env) => resolveLocalAuthConfig({ appRoot: root, env, fileBackend: true, emailRecovery: false }).storeDir;
    const appAuth = path.join(root, ".jskit", "auth");
    assert.equal(storeDir({ APP_ENV: "development" }), appAuth);
    assert.ok(existsSync(path.join(appAuth, "session.secret")));
    assert.equal(storeDir({
      APP_ENV: "production", NODE_ENV: "production", AUTH_LOCAL_SESSION_SECRET: "s".repeat(32),
      AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK: "true", AUTH_LOCAL_EMAIL_CONFIRMATION: "false"
    }), appAuth);
    assert.equal(storeDir({ APP_ENV: "development", AUTH_LOCAL_STORE_DIR: path.join(tmp, "auth") }), path.join(tmp, "auth"));
  });
});
