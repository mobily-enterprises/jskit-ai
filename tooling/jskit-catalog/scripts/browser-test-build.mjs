// The production build of the frontend that every browser-test server serves, as a staging or production server
// does: a page then loads a few bundled files instead of every source module from a development server. The build goes where the app
// server serves it from (dist/), never a folder of its own: the server tells every page which build it serves from
// dist/index.html, and a page from any other build offers a reload over the screen. It is reused while its inputs' contents
// are unchanged and every file of dist/ is still the one it made, so a repeated focused run does not rebuild. Its inputs
// are what the build read: the modules it bundled, the files its Vite config imported and the source files of the assets it
// emitted, which @jskit-ai/kernel's createJskitClientBootstrapPlugin (in every JSKIT app's Vite config) records; the
// listing of every folder they came from, so an added file counts; every style sheet and asset file under the folders
// they came from, which a style sheet imports or names in url() without making it a module; every file under src/ and
// public/; the manifest of every package linked into node_modules (a workspace package's jskit section decides what the
// client loads); the files at the app's root; the installed packages; the build command; and the environment the build
// reads: every VITE_ variable, and each variable its Vite config names. An edit to server code alone, or to a test,
// reuses the build. Those are read after the build, so a build during which one of them changed is not kept for reuse:
// it may hold code from before the change. A build that records no modules (a Vite config without that plugin, or a
// build that is not Vite's) is keyed on every source file instead, taken before it runs. Declaration files (*.d.ts) are
// never inputs: no build bundles one, and vue-router rewrites its own while it builds.
//
// What it was made from is recorded outside the app, in the user's cache folder ($XDG_CACHE_HOME, else ~/.cache, under
// jskit/browser-test-builds/), under the app folder's real path: `npm ci`, which empties node_modules, keeps it, so a
// rerun after a reinstall of the same packages reuses the build. Two runs in one tree build one at a time: the second
// waits, then reuses the first one's build. A build that runs says why: no build of this tree was recorded, dist/ is no
// longer the build recorded, or the first input that changed.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync,
  writeFileSync, writeSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

// Where the record of each tree's last build lives, in the user's cache folder.
const RECORDS_FOLDER = path.join("jskit", "browser-test-builds");
// A record no run has written for this long belongs to a tree that is gone, or no longer runs its browser tests.
const RECORD_KEPT_MS = 30 * 24 * 60 * 60_000;
// Where earlier releases kept the record, which `npm ci` removed with node_modules.
const EARLIER_RECORD = path.join("node_modules", ".cache", "jskit-browser-test-build.json");
const RECORD_VERSION = 2;
const BUILD_WAIT_MS = 10 * 60_000;
const OUTPUT_FOLDER = "dist";
const SERVED_INDEX = path.join(OUTPUT_FOLDER, "index.html");
// The file a build appends what it read to, one absolute path per line, when this variable names it
// (createJskitClientBootstrapPlugin in @jskit-ai/kernel/client/vite): its modules' ids, the source files of the assets it
// emitted, and, after `config:`, each file its Vite config imported.
const BUILD_MODULES_VARIABLE = "JSKIT_BUILD_MODULES_FILE";
const BUILD_MODULES_FILE = path.join("node_modules", ".cache", "jskit-browser-test-build-modules.txt");
const CONFIG_LINE = "config:";
// Read by every build: Vite copies public/, src/ is the client's own folder, and the installed packages decide the bundled
// code. Every file at the app's root is an input too (index.html, vite.config.*, favicon.svg, package.json,
// package-lock.json, the .env files Vite reads), except other dotfiles, such as caches, and notes.
const INSTALLED_PACKAGES = "node_modules/.package-lock.json";
const ALWAYS_READ = Object.freeze(["public", "src", INSTALLED_PACKAGES]);
// Without the modules a build read: the app's folders a frontend build may read, and the installed packages it bundles.
const SOURCE_DIRECTORIES = Object.freeze(["src", "packages", "shared", "config", "node_modules/@jskit-ai"]);
const NOT_AN_INPUT = /^\.(?!env(?:\.|$))|\.(?:md|log|txt)$/u;
const DECLARATION_FILE = /\.d\.[cm]?ts$/u;
// What a style sheet imports or names in url() without making it a module: style sheets, images, fonts and media.
const STYLE_OR_ASSET = /\.(?:css|scss|sass|less|styl|stylus|pcss|postcss|sss|png|jpe?g|gif|webp|avif|svg|ico|bmp|tiff?|woff2?|ttf|otf|eot|mp4|webm|ogg|mp3|wav|flac|aac|m4a|opus)$/iu;
const VITE_CONFIGS = Object.freeze(["vite.config.js", "vite.config.mjs", "vite.config.cjs", "vite.config.ts",
  "vite.config.mts", "vite.config.cts"]);
// The variables a Vite config names: process.env.NAME, process.env["NAME"], env.NAME of loadEnv()'s result, and
// const { NAME } = process.env or loadEnv(...).
const CONFIG_VARIABLE = /\bprocess\.env\.([A-Za-z_]\w*)|\bprocess\.env\[\s*(["'`])([^"'`]+)\2\s*\]|\benv\.([A-Z_][A-Z0-9_]*)\b/gu;
const CONFIG_DESTRUCTURED = /\{([^{}]*)\}\s*=\s*(?:process\.env\b|loadEnv\s*\()/gu;

const seconds = (since) => `${((performance.now() - since) / 1000).toFixed(1)}s`;
const sha256 = (content) => createHash("sha256").update(content).digest("hex");
const twoDigits = (value) => String(value).padStart(2, "0");
const localTime = (time) => {
  const date = new Date(time);
  return `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())} ` +
    `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}:${twoDigits(date.getSeconds())}`;
};

/** The user's cache folder: $XDG_CACHE_HOME, else ~/.cache. */
function defaultCacheRoot(env = process.env) {
  return String(env.XDG_CACHE_HOME || "").trim() || path.join(os.homedir(), ".cache");
}

/** The record of the tree's last build and its build lock, named after the app folder's real path. */
function recordPaths(appRoot, cacheRoot) {
  const folder = path.join(cacheRoot, RECORDS_FOLDER);
  const key = sha256(realpathSync(appRoot)).slice(0, 32);
  return { folder, record: path.join(folder, `${key}.json`), lock: path.join(folder, `${key}.lock`) };
}

/** Every file of dist/, its path and contents, hashed, or "" when dist/index.html, which the app server serves, is missing. */
function outputDigest(appRoot) {
  const output = path.join(appRoot, OUTPUT_FOLDER);
  if (!existsSync(path.join(appRoot, SERVED_INDEX))) return "";
  const hash = createHash("sha256");
  const visit = (relative) => {
    const absolute = path.join(output, relative);
    const stats = statSync(absolute);
    if (!stats.isDirectory()) {
      hash.update(`${relative}\0${stats.size}\0`).update(readFileSync(absolute));
      return;
    }
    for (const entry of readdirSync(absolute).sort()) visit(path.join(relative, entry));
  };
  visit("");
  return hash.digest("hex");
}

/** The variables the app's Vite config, and each file it imported, name. */
function configVariables(appRoot, configFiles) {
  const names = new Set();
  for (const file of [...VITE_CONFIGS, ...configFiles]) {
    const absolute = path.resolve(appRoot, file);
    if (!existsSync(absolute) || !statSync(absolute).isFile()) continue;
    const text = readFileSync(absolute, "utf8");
    for (const match of text.matchAll(CONFIG_VARIABLE)) names.add(match[1] || match[3] || match[4]);
    for (const [, list] of text.matchAll(CONFIG_DESTRUCTURED)) {
      for (const part of list.split(",")) {
        const name = part.trim().split(/[\s:=]/u)[0];
        if (/^[A-Za-z_]\w*$/u.test(name)) names.add(name);
      }
    }
  }
  return names;
}

/** The top folder of a file the build read, outside node_modules: packages/<name> for a workspace package, else its first folder. */
function sourceRootOf(relative) {
  const parts = relative.split(path.sep);
  if (parts[0] === ".." || parts.includes("node_modules") || parts.length < 2) return "";
  return parts[0] === "packages" && parts.length > 2 ? path.join(parts[0], parts[1]) : parts[0];
}

/** The package.json of each package linked into node_modules (npm workspaces and file: dependencies), relative to appRoot. */
function linkedManifests(appRoot, realRoot) {
  const modules = path.join(appRoot, "node_modules");
  if (!existsSync(modules)) return [];
  const manifests = [];
  const look = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const absolute = path.join(folder, entry.name);
      if (entry.name.startsWith("@") && entry.isDirectory()) look(absolute);
      else if (entry.isSymbolicLink()) {
        try {
          manifests.push(path.relative(realRoot, path.join(realpathSync(absolute), "package.json")));
        } catch {
          // A link to nothing: npm reinstalls it, and nothing reads it meanwhile.
        }
      }
    }
  };
  look(modules);
  return manifests.sort();
}

/**
 * Every build input's path and contents, the build command and the environment it reads, each hashed, together and on
 * its own, and the input changed last. The inputs are what the last build read (see the top of this file), or, without
 * it, every source file.
 * @param {string} appRoot
 * @param {string} build
 * @param {{ files: string[], directories: string[], config?: string[] } | null} [read] what the build read, relative to appRoot
 * @param {Record<string, string | undefined>} [env] the build's environment, which runs with NODE_ENV=production
 * @returns {{ inputs: string, entries: Record<string, string>, newest: { path: string, time: number } }}
 */
function buildFingerprint(appRoot, build, read = null, env = { ...process.env, NODE_ENV: "production" }) {
  const realRoot = realpathSync(appRoot);
  const digests = new Map();
  const newest = { path: "", time: 0 };
  const changed = (relative, stats) => {
    if (stats.mtimeMs > newest.time) Object.assign(newest, { path: relative, time: stats.mtimeMs });
    return stats;
  };
  // A file or folder tree, each file once; `only` keeps the files of a folder tree it matches.
  const visit = (relative, only = null) => {
    if (digests.has(relative)) return;
    const absolute = path.join(realRoot, relative);
    let stats;
    try {
      stats = statSync(absolute);
    } catch {
      return;
    }
    if (!stats.isDirectory()) {
      if (only && !only.test(path.basename(relative))) return;
      changed(relative, stats);
      digests.set(relative, createHash("sha256").update(`${stats.size}\0`).update(readFileSync(absolute)).digest("hex"));
      return;
    }
    if (!only) changed(relative, stats);
    for (const entry of readdirSync(absolute).sort()) {
      if (entry !== "node_modules" && !entry.startsWith(".") && !DECLARATION_FILE.test(entry)) visit(path.join(relative, entry), only);
    }
  };
  digests.set(">build", sha256(build));
  for (const entry of readdirSync(realRoot, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() && !NOT_AN_INPUT.test(entry.name) && !DECLARATION_FILE.test(entry.name)) visit(entry.name);
  }
  ALWAYS_READ.forEach((relative) => visit(relative));
  linkedManifests(appRoot, realRoot).forEach((relative) => visit(relative));
  if (!read) {
    SOURCE_DIRECTORIES.forEach((relative) => visit(relative));
  } else {
    read.files.forEach((relative) => visit(relative));
    (read.config || []).forEach((relative) => visit(relative));
    for (const directory of read.directories) {
      const absolute = path.join(realRoot, directory);
      let listing = "(missing)";
      if (existsSync(absolute)) {
        changed(directory, statSync(absolute));
        listing = readdirSync(absolute).filter((entry) => !DECLARATION_FILE.test(entry)).sort().join("\0");
      }
      digests.set(`${directory}${path.sep}`, sha256(listing));
      visit(path.join(directory, "package.json"));
    }
    const roots = new Set([...read.files, ...(read.config || [])].map(sourceRootOf).filter(Boolean));
    for (const root of [...roots].sort()) visit(root, STYLE_OR_ASSET);
  }
  const variables = configVariables(realRoot, read?.config || []);
  for (const name of Object.keys(env)) if (name.startsWith("VITE_")) variables.add(name);
  for (const name of [...variables].sort()) {
    digests.set(`$${name}`, sha256(env[name] === undefined ? "\0unset" : `=${env[name]}`));
  }
  const hash = createHash("sha256");
  const entries = {};
  for (const key of [...digests.keys()].sort()) {
    hash.update(`${key}\0${digests.get(key)}\n`);
    entries[key] = digests.get(key).slice(0, 16);
  }
  return { inputs: hash.digest("hex"), entries, newest };
}

/** What an input's key in a fingerprint names, for a person. */
function inputName(key) {
  if (key === ">build") return "its build command";
  if (key.startsWith("$")) return `the environment variable ${key.slice(1)}`;
  if (key.endsWith(path.sep)) return `the listing of ${key}`;
  return key;
}

/** Why the inputs recorded differ from these: the first input that changed, and how many more did. */
function changedInputs(recorded = {}, current = {}) {
  const keys = [...new Set([...Object.keys(recorded), ...Object.keys(current)])].sort()
    .filter((key) => recorded[key] !== current[key]);
  if (keys.length === 0) return "its inputs changed since its last build";
  const more = keys.length - 1;
  return `${inputName(keys[0])} changed since its last build${more ? ` (and ${more} more input${more === 1 ? "" : "s"})` : ""}`;
}

/**
 * The files and folders the build recorded reading, relative to appRoot, or null when it recorded no module. Virtual
 * modules and queries (`?vue&type=style`) are not files; installed packages' folders are left to their record.
 */
function readModules(appRoot, modulesFile) {
  if (!existsSync(modulesFile)) return null;
  // Vite names modules by their real paths.
  const root = realpathSync(appRoot);
  const files = new Set();
  const directories = new Set();
  const config = new Set();
  for (const line of readFileSync(modulesFile, "utf8").split("\n")) {
    const isConfig = line.startsWith(CONFIG_LINE);
    const file = (isConfig ? line.slice(CONFIG_LINE.length) : line).split("?")[0];
    if (!path.isAbsolute(file) || !existsSync(file) || !statSync(file).isFile()) continue;
    const relative = path.relative(root, file);
    if (isConfig) {
      config.add(relative);
      continue;
    }
    files.add(relative);
    if (relative.split(path.sep).includes("node_modules") || relative.startsWith(`..${path.sep}`)) continue;
    for (let directory = path.dirname(relative); directory !== "."; directory = path.dirname(directory)) directories.add(directory);
  }
  return files.size ? { files: [...files].sort(), directories: [...directories].sort(), config: [...config].sort() } : null;
}

function runToCompletion(command, appRoot, environment = {}) {
  const [program, ...args] = String(command).trim().split(/\s+/u);
  return new Promise((resolve, reject) => {
    // The build a staging or production server serves, whatever NODE_ENV the launcher was given.
    const child = spawn(program, args, {
      cwd: appRoot,
      env: { ...process.env, ...environment, NODE_ENV: "production" },
      stdio: ["ignore", "ignore", "inherit"]
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => (code === 0 ? resolve() : reject(new Error(`${command} failed (${signal || `exit ${code}`}).`))));
  });
}

function lastBuild(record) {
  try {
    const last = JSON.parse(readFileSync(record, "utf8"));
    return last.version === RECORD_VERSION ? last : {};
  } catch {
    return {};
  }
}

/** Writes the record whole, then renames it into place, so a run beside this one never reads half of it. */
function writeRecord({ folder, record }, contents) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(`${record}.${process.pid}`, JSON.stringify(contents));
  renameSync(`${record}.${process.pid}`, record);
  for (const entry of readdirSync(folder)) {
    const file = path.join(folder, entry);
    try {
      if (Date.now() - statSync(file).mtimeMs > RECORD_KEPT_MS) rmSync(file, { force: true });
    } catch {
      // Another run removed it.
    }
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Takes the tree's build lock, waiting while another live run holds it; a dead holder's lock is taken over. */
async function lockBuild(lock) {
  mkdirSync(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + BUILD_WAIT_MS;
  let reported = false;
  while (true) {
    try {
      const descriptor = openSync(lock, "wx");
      writeSync(descriptor, String(process.pid));
      closeSync(descriptor);
      return () => rmSync(lock, { force: true });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    let holder = 0;
    try {
      holder = Number.parseInt(readFileSync(lock, "utf8"), 10);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (holder && !isRunning(holder)) {
      rmSync(lock, { force: true });
      continue;
    }
    if (Date.now() > deadline) throw new Error(`Another run (process ${holder}) has been building the frontend for 10 minutes.`);
    if (!reported) console.log(`[browser-tests] Waiting for another run's frontend build (process ${holder}).`);
    reported = true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Whether dist/ holds the build of the current inputs, and, when not, why. */
function currentBuild(appRoot, build, record) {
  const last = lastBuild(record);
  if (!last.builtAt) return { current: false, last, reason: "no earlier build of this tree is recorded" };
  if (!last.inputs) return { current: false, last, reason: "its last build was not kept for reuse" };
  if (last.output !== outputDigest(appRoot)) return { current: false, last, reason: `${OUTPUT_FOLDER}/ is no longer the build recorded` };
  const { inputs, entries } = buildFingerprint(appRoot, build, last.read || null);
  if (last.inputs !== inputs) return { current: false, last, reason: changedInputs(last.entries, entries) };
  return { current: true, last, reason: "" };
}

/**
 * Builds the frontend with `build` unless dist/ already holds the build of the current inputs.
 * @param {{ appRoot?: string, build?: string, cacheRoot?: string,
 *   run?: (command: string, appRoot: string, environment: Record<string, string>) => Promise<void> }} [options]
 *   cacheRoot: the user's cache folder, where the record of the last build lives ($XDG_CACHE_HOME, else ~/.cache).
 * @returns {Promise<{ built: boolean }>}
 */
async function buildFrontend({ appRoot = process.cwd(), build = "npm run build", run = runToCompletion, cacheRoot = defaultCacheRoot() } = {}) {
  const started = performance.now();
  const paths = recordPaths(appRoot, cacheRoot);
  rmSync(path.join(appRoot, EARLIER_RECORD), { force: true });
  const before = currentBuild(appRoot, build, paths.record);
  if (before.current) {
    console.log(`[browser-tests] Frontend unchanged since its last build: reused (built ${localTime(before.last.builtAt)}).`);
    return { built: false };
  }
  const unlock = await lockBuild(paths.lock);
  try {
    // The run that held the lock may have just built these inputs.
    const waited = currentBuild(appRoot, build, paths.record);
    if (waited.current) {
      console.log(`[browser-tests] Frontend built by another run, reused (${seconds(started)}).`);
      return { built: false };
    }
    const modulesFile = path.join(appRoot, BUILD_MODULES_FILE);
    mkdirSync(path.dirname(modulesFile), { recursive: true });
    // Made empty as the build starts: its modification time is the start by the file system's own clock, which stamps
    // the inputs' times too.
    writeFileSync(modulesFile, "");
    const buildStart = statSync(modulesFile).mtimeMs;
    const everySource = buildFingerprint(appRoot, build);
    await run(build, appRoot, { [BUILD_MODULES_VARIABLE]: modulesFile });
    const output = outputDigest(appRoot);
    if (!output) throw new Error(`${build} made no ${SERVED_INDEX}, which the app server serves.`);
    const read = readModules(appRoot, modulesFile);
    rmSync(modulesFile, { force: true });
    let { inputs, entries } = everySource;
    let note = "; it recorded no modules, so every source file is its input";
    if (read) {
      const fingerprint = buildFingerprint(appRoot, build, read);
      entries = fingerprint.entries;
      inputs = fingerprint.newest.time >= buildStart ? "" : fingerprint.inputs;
      note = inputs ? "" : `; not kept for reuse, as ${fingerprint.newest.path} changed while it ran`;
    }
    writeRecord(paths, { version: RECORD_VERSION, inputs, entries, output, read, builtAt: Date.now() });
    console.log(`[browser-tests] Frontend built in ${seconds(started)}, as ${waited.reason}${note}.`);
    return { built: true };
  } finally {
    unlock();
  }
}

export { buildFrontend };
