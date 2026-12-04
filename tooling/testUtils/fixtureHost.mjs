// JSKIT's browser fixture host: the server a run of JSKIT's own browser tests reaches its fixture apps on, as an app's
// run reaches the app. browserTestConfig() starts one per Playwright worker, on that worker's port (playwright.config.mjs,
// fixtureHostSettings.mjs); a managed target starts the same with `jskit browser-test-server` (genesis/stack.md's
// `test-app`). It reads HOST and PORT.
//
// A spec file names its fixture app (browserTest.mjs's `fixtureApp`), which its worker selects here before the file's
// first test (POST /__jskit/fixture). The host then serves that app at its root, as the app's own server did before, so
// the app's absolute paths (its router, /api, `page.goto("/x")`) and its server-side state (a Vite config's
// configurePreviewServer) are the file's alone, and a new selection starts that state afresh. It serves one fixture app at
// a time: its worker runs one spec file at a time.
//
// A fixture app is built on its first use, as `NODE_ENV=development vite build` does (Vue's development build, its
// warnings included; with `mode: "production"`, as `vite build` does), into node_modules/.cache/jskit-fixture-host, and
// the build is reused while every file it read is unchanged (the installed packages counted by
// node_modules/.package-lock.json); it is served as `vite preview` serves it, the
// config's proxy and preview middleware included. With `devServer`, Vite's dev server serves it instead, for a test of the
// dev server itself. Each fixture app's own Vite server listens on a port of its own on 127.0.0.1, which only this host
// reaches: the host hands it each request and WebSocket upgrade, whatever name the request reached the host by (a
// managed target's address, or localhost and 127.0.0.1 for a test of two sites), so it allows every host name.
import { createHash } from "node:crypto";
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { build, createServer, loadConfigFromFile, preview } from "vite";
import { FIXTURE_HEALTH_PATH, FIXTURE_OUTPUT_PATH, FIXTURE_SELECT_PATH } from "./fixtureHostSettings.mjs";

const HOST = String(process.env.HOST || "").trim() || "127.0.0.1";
const PORT = Number(process.env.PORT);
if (!Number.isInteger(PORT) || PORT < 1) throw new Error("The fixture host serves on PORT, a port number.");
const APP_ROOT = process.cwd();
const CACHE_ROOT = path.join(APP_ROOT, "node_modules", ".cache", "jskit-fixture-host");
const INSTALLED_PACKAGES = path.join(APP_ROOT, "node_modules", ".package-lock.json");
const BUILD_RECORD = "build.json";
// Another host's build of the same fixture app is waited for, then reused.
const BUILD_WAIT_MS = 10 * 60_000;
const LOCK_POLL_MS = 100;
// Vite's own cache for each fixture app this process serves (a dev server optimizes its dependencies there), removed as
// the process ends.
const VITE_CACHE = mkdtempSync(path.join(os.tmpdir(), "jskit-fixture-host-"));

process.env.NODE_ENV = "development";
for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130], ["SIGHUP", 129]]) process.on(signal, () => process.exit(code));
process.once("exit", () => rmSync(VITE_CACHE, { recursive: true, force: true }));

const digest = (value) => createHash("sha256").update(value).digest("hex");

/** @type {null | { options: object, output: string, watchers: Set<http.ServerResponse>, server: any, restoreEnv: () => void }} */
let current = null;

// The selected fixture app's output, its build's and its server's, as its own process's output was: kept for its worker
// (FIXTURE_OUTPUT_PATH) and still written to this host's own output, which its run keeps in its log.
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream);
  stream.write = (chunk, ...rest) => {
    if (current) {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      current.output += text;
      for (const watcher of current.watchers) watcher.write(text);
    }
    return write(chunk, ...rest);
  };
}

/** Sets a fixture app's `env` on this process, as its own process had it, and answers what restores the previous values. */
function applyEnvironment(env = {}) {
  const previous = Object.entries(env).map(([name]) => [name, process.env[name]]);
  for (const [name, value] of Object.entries(env)) process.env[name] = String(value);
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

/** Holds `directory`'s build lock, waiting while another live process holds it; answers its release. */
async function lockBuild(directory) {
  const file = path.join(directory, "lock");
  const deadline = Date.now() + BUILD_WAIT_MS;
  for (;;) {
    try {
      const handle = openSync(file, "wx");
      writeSync(handle, String(process.pid));
      closeSync(handle);
      return () => rmSync(file, { force: true });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    let holder = 0;
    try {
      holder = Number(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    let alive = false;
    try {
      process.kill(holder, 0);
      alive = true;
    } catch (error) {
      alive = error.code === "EPERM";
    }
    if (!alive) {
      rmSync(file, { force: true });
      continue;
    }
    if (Date.now() > deadline) throw new Error(`Another fixture host (process ${holder}) has built ${directory} for too long.`);
    // A poll of the lock, in a loop that reads it again.
    await delay(LOCK_POLL_MS);
  }
}

// The temporary bundle Vite writes beside a config while it loads it (`vite.config.js.timestamp-<n>.mjs`) is no input.
const CONFIG_BUNDLE = /\.timestamp-\d+(?:-[\da-f]+)?\.[cm]?js$/u;
const listing = (folder) => digest(readdirSync(folder).filter((name) => !CONFIG_BUNDLE.test(name)).sort().join("\n"));

/**
 * The digest of each input of a build: a file's contents, and the listing of each folder of the app's own sources, so an
 * added file counts. The installed packages count through node_modules/.package-lock.json.
 */
function inputDigests(files) {
  const inputs = {};
  for (const file of files) {
    inputs[file] = existsSync(file) ? digest(readFileSync(file)) : "";
    const folder = path.dirname(file);
    if (!folder.split(path.sep).includes("node_modules") && existsSync(folder)) inputs[`${folder}/`] ??= listing(folder);
  }
  return inputs;
}

function currentInputs(inputs) {
  return Object.entries(inputs).every(([input, value]) => {
    if (input.endsWith("/")) return existsSync(input) && listing(input) === value;
    return (existsSync(input) ? digest(readFileSync(input)) : "") === value;
  });
}

/**
 * The folder of `configFile`'s fixture app's build: the last one, while every file it read is unchanged, else a new one.
 * A build during which one of its inputs changed is not kept for reuse.
 */
async function fixtureBuild({ configFile, env, mode, cacheDir }) {
  const directory = path.join(CACHE_ROOT, digest(JSON.stringify({ configFile, env, mode })).slice(0, 16));
  mkdirSync(directory, { recursive: true });
  const release = await lockBuild(directory);
  try {
    const recordFile = path.join(directory, BUILD_RECORD);
    const record = existsSync(recordFile) ? JSON.parse(readFileSync(recordFile, "utf8")) : null;
    if (record && existsSync(path.join(record.outDir, "index.html")) && currentInputs(record.inputs)) {
      console.log(`[fixture-host] ${path.relative(APP_ROOT, configFile)}: build unchanged, reused.`);
      return record.outDir;
    }
    rmSync(recordFile, { force: true });
    const started = Date.now();
    const outDir = path.join(directory, `build-${started}-${process.pid}`);
    const startMark = path.join(directory, "started");
    writeFileSync(startMark, "");
    const buildStart = statSync(startMark).mtimeMs;
    const read = new Set();
    await build({
      configFile,
      cacheDir,
      mode,
      clearScreen: false,
      logLevel: "warn",
      build: { outDir, emptyOutDir: true, minify: false, reportCompressedSize: false },
      plugins: [{
        name: "jskit-fixture-host-inputs",
        transform(_code, id) {
          read.add(id);
          return null;
        }
      }]
    });
    const files = [...read].map((id) => id.split("?")[0])
      .filter((id) => path.isAbsolute(id) && !id.split(path.sep).includes("node_modules") && existsSync(id));
    // The config and every file it imports (a plugin's source among them), and the app's page.
    const loaded = await loadConfigFromFile({ command: "build", mode }, configFile, undefined, "silent");
    const configured = (loaded?.dependencies ?? []).map((file) => path.resolve(path.dirname(configFile), file));
    const page = path.resolve(path.dirname(configFile), loaded?.config?.root ?? ".", "index.html");
    const inputs = inputDigests([...new Set([configFile, ...configured, page, INSTALLED_PACKAGES, ...files])].sort());
    const changed = Object.keys(inputs).find((input) => !input.endsWith("/") && existsSync(input) && statSync(input).mtimeMs >= buildStart);
    if (changed) {
      console.log(`[fixture-host] ${path.relative(APP_ROOT, configFile)}: built, not kept for reuse, as ${changed} changed while it ran.`);
    } else {
      writeFileSync(recordFile, JSON.stringify({ outDir, inputs }));
      console.log(`[fixture-host] ${path.relative(APP_ROOT, configFile)}: built in ${((Date.now() - started) / 1000).toFixed(1)}s.`);
    }
    // The two newest builds stay: a host still serving the one before the new one keeps it.
    const builds = readdirSync(directory).filter((name) => name.startsWith("build-")).sort((a, b) => b.localeCompare(a));
    for (const name of builds.slice(2)) rmSync(path.join(directory, name), { recursive: true, force: true });
    return outDir;
  } finally {
    release();
  }
}

// A cold dev server transforms the app's modules while the first page load asks for them, inside a test's first
// navigation: it transforms them here instead, the page's module scripts and every module each one imports.
async function warmDevServer(server) {
  const client = server.environments.client;
  const warmed = new Set();
  async function warm(url) {
    if (warmed.has(url)) return;
    warmed.add(url);
    try {
      await client.transformRequest(url);
    } catch {
      return;
    }
    const module = await client.moduleGraph.getModuleByUrl(url);
    await Promise.all([...(module?.importedModules ?? [])].map((imported) => warm(imported.url)));
  }
  const page = await (await fetch(server.resolvedUrls.local[0], { headers: { accept: "text/html" } })).text();
  await Promise.all([...page.matchAll(/<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/gu)].map((match) => warm(match[1])));
}

async function deselect() {
  const fixture = current;
  if (!fixture) return;
  current = null;
  for (const watcher of fixture.watchers) watcher.end();
  try {
    await fixture.server?.close();
  } finally {
    fixture.restoreEnv();
  }
}

/**
 * Serves the fixture app `options` names (browserTest.mjs's `fixtureApp`: fixtureRoot, configFile, env, devServer), and
 * `mode`, "development" (Vue's development build) or "production" (as `vite build` builds).
 */
async function select(options) {
  const fixtureRoot = path.resolve(APP_ROOT, String(options?.fixtureRoot || ""));
  if (!options?.fixtureRoot || path.relative(APP_ROOT, fixtureRoot).startsWith("..")) {
    throw new Error(`The fixture host serves fixture apps inside ${APP_ROOT}, not ${options?.fixtureRoot || "none"}.`);
  }
  const configFile = path.join(fixtureRoot, String(options.configFile || "vite.config.mjs"));
  if (!existsSync(configFile)) throw new Error(`The fixture app has no Vite config at ${configFile}.`);
  const mode = options.mode ?? "development";
  if (!["development", "production"].includes(mode)) throw new Error(`A fixture app's mode is development or production, not ${mode}.`);
  await deselect();
  const env = options.env && typeof options.env === "object" ? options.env : {};
  // NODE_ENV follows the mode, as `vite build` sets it, unless the app's env names its own.
  const restoreEnvironment = applyEnvironment({ NODE_ENV: mode, ...env });
  // The app's Vite runs in its folder, as an app's own does: what reads process.cwd(), such as JSKIT's client bootstrap
  // plugin finding the app's installed packages, reads the app's.
  process.chdir(fixtureRoot);
  const restoreEnv = () => {
    process.chdir(APP_ROOT);
    restoreEnvironment();
  };
  const fixture = { options, output: "", watchers: new Set(), server: null, restoreEnv };
  current = fixture;
  try {
    const servedAs = { configFile, env, mode, devServer: Boolean(options.devServer) };
    const cacheDir = path.join(VITE_CACHE, digest(JSON.stringify(servedAs)).slice(0, 16));
    if (options.devServer) {
      const server = await createServer({
        configFile,
        cacheDir,
        clearScreen: false,
        server: { host: "127.0.0.1", port: 0, strictPort: false, allowedHosts: true }
      });
      fixture.server = server;
      await server.listen();
      await warmDevServer(server);
    } else {
      const outDir = await fixtureBuild({ configFile, env, mode, cacheDir });
      fixture.server = await preview({
        configFile,
        cacheDir,
        mode,
        clearScreen: false,
        build: { outDir },
        preview: { host: "127.0.0.1", port: 0, strictPort: false, allowedHosts: true }
      });
    }
    console.log(`[fixture-host] Serving ${path.relative(APP_ROOT, fixtureRoot)}${options.devServer ? " from Vite's dev server" : ""}.`);
  } catch (error) {
    await deselect();
    throw Object.assign(error, { fixtureOutput: fixture.output });
  }
  return fixture;
}

// One selection at a time, in the order they arrive.
let queue = Promise.resolve();
function serialized(operation) {
  const run = queue.then(operation, operation);
  queue = run.catch(() => {});
  return run;
}

function answer(response, status, body) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  let text = "";
  for await (const chunk of request) text += chunk;
  return JSON.parse(text || "{}");
}

const server = http.createServer((request, response) => {
  const { pathname } = new URL(request.url, "http://fixture-host");
  if (pathname === FIXTURE_HEALTH_PATH) {
    answer(response, 200, { ok: true });
    return;
  }
  if (pathname === FIXTURE_SELECT_PATH && request.method === "POST") {
    let failedOutput = "";
    readJson(request)
      .then((options) => serialized(() => select(options).catch((error) => {
        // select() stopped serving the app that failed: its output so far goes with the error.
        failedOutput = error.fixtureOutput || "";
        throw error;
      })))
      .then(() => answer(response, 200, { ok: true }), (error) => answer(response, 500, { error: error.message, output: failedOutput }));
    return;
  }
  if (pathname === FIXTURE_SELECT_PATH && request.method === "DELETE") {
    serialized(deselect).then(() => answer(response, 200, { ok: true }), (error) => answer(response, 500, { error: error.message }));
    return;
  }
  if (pathname === FIXTURE_OUTPUT_PATH) {
    const fixture = current;
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    if (!fixture) {
      response.end();
      return;
    }
    response.write(fixture.output);
    fixture.watchers.add(response);
    request.once("close", () => fixture.watchers.delete(response));
    return;
  }
  const target = current?.server?.httpServer;
  if (target) {
    target.emit("request", request, response);
    return;
  }
  // The person watching a managed run's Preview sees this between spec files.
  response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  response.end("<!doctype html><html lang=\"en\"><title>JSKIT browser test fixtures</title>" +
    "<p>No fixture app is being tested: each browser test file selects the one it tests.</p></html>");
});

server.on("upgrade", (request, socket, head) => {
  const target = current?.server?.httpServer;
  if (target?.listenerCount("upgrade")) target.emit("upgrade", request, socket, head);
  else socket.destroy();
});

server.listen(PORT, HOST, () => {
  console.log(`[fixture-host] Serving JSKIT's browser test fixtures on http://${HOST}:${PORT}/.`);
});
