// The production build of the frontend that every browser-test server serves, as a staging or production server
// does: a page then loads a few bundled files instead of every source module from a development server. The build goes where the app
// server serves it from (dist/), never a folder of its own: the server tells every page which build it serves from
// dist/index.html, and a page from any other build offers a reload over the screen. It is reused while its inputs' contents
// are unchanged and dist/index.html is still the one it made, so a repeated focused run does not rebuild. Its inputs are
// what the build read, which @jskit-ai/kernel's createJskitClientBootstrapPlugin (in every JSKIT app's Vite config)
// records: the modules it bundled and the files its plugins watched (this.addWatchFile), such as a style partial an
// @import or @use pulled in, an asset a stylesheet names or a worker's modules, none of which is a module of the build.
// With them go the listing of every folder they came from, so an added file counts, each such folder's package.json,
// the real path each bundled package's node_modules entry leads to, so a package linked to another copy or put back
// in place counts, and the files every build reads; an edit to server code alone reuses the build. Those are read after
// the build, so a build during which one of them changed is not kept for reuse: it may hold code from before the
// change. A build that records no modules (a Vite config without that plugin, or a build that is not Vite's) is keyed
// on every source file instead, taken before it runs, as it rewrites files it generates among them (a declaration file
// vue-router writes into src). Two runs in one tree build one at a time: the second waits, then reuses the first one's
// build.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
  writeSync
} from "node:fs";
import path from "node:path";
import process from "node:process";

// What the last browser-test build was made from, and the dist/index.html it made.
const FINGERPRINT_FILE = path.join("node_modules", ".cache", "jskit-browser-test-build.json");
// Changes when what a fingerprint covers does, so a build an older version kept is not reused.
const FINGERPRINT_FORMAT = "2";
// Held, with its holder's process id, while a run builds.
const BUILD_LOCK = path.join("node_modules", ".cache", "jskit-browser-test-build.lock");
const BUILD_WAIT_MS = 10 * 60_000;
const SERVED_INDEX = path.join("dist", "index.html");
// The file a build appends the ids of the modules it read and the files its plugins watched to, one per line, when
// this variable names it (createJskitClientBootstrapPlugin in @jskit-ai/kernel/client/vite).
const BUILD_MODULES_VARIABLE = "JSKIT_BUILD_MODULES_FILE";
const BUILD_MODULES_FILE = path.join("node_modules", ".cache", "jskit-browser-test-build-modules.txt");
// Read by every build: Vite copies public/, and the installed packages decide the bundled code. Every file at the app's
// root is an input too (index.html, vite.config.*, favicon.svg, package.json, the .env files Vite reads), except other
// dotfiles, such as caches, and notes.
const INSTALLED_PACKAGES = "node_modules/.package-lock.json";
const ALWAYS_READ = Object.freeze(["public", INSTALLED_PACKAGES]);
// Without the modules a build read: the app's folders a frontend build may read, and the installed packages it bundles.
const SOURCE_DIRECTORIES = Object.freeze(["src", "packages", "shared", "config", "node_modules/@jskit-ai"]);
const NOT_AN_INPUT = /^\.(?!env(?:\.|$))|\.(?:md|log|txt)$/u;

const seconds = (since) => `${((performance.now() - since) / 1000).toFixed(1)}s`;
const digest = (file) => (existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : "");

/** The folder Node reaches for the package `name` from `from`: node_modules/<name> there or in the nearest folder above. */
function installedPackage(from, name) {
  for (let directory = from; ; directory = path.dirname(directory)) {
    const folder = path.join(directory, "node_modules", name);
    if (existsSync(folder)) return folder;
    if (path.dirname(directory) === directory) return "";
  }
}

/**
 * Every build input's path and contents, the build command and the VITE_ settings, hashed, and the input changed last.
 * The inputs are the files the last build read, with the listing of each folder they came from and the manifest
 * (package.json) of any such folder that has one, and the real path each bundled package's node_modules entry leads
 * to, or, without them, every source file.
 * @param {string} appRoot
 * @param {string} build
 * @param {{ files: string[], directories: string[], packageFolders?: string[], linkedPackages?: string[] } | null} [read]
 *   what the build read, relative to appRoot's real path
 * @returns {{ inputs: string, newest: { path: string, time: number } }}
 */
function buildFingerprint(appRoot, build, read = null, env = process.env) {
  // The paths the build read are relative to the app's real path, as Vite names modules by their real paths.
  const root = realpathSync(appRoot);
  const hash = createHash("sha256").update(`${FINGERPRINT_FORMAT}\n${build}\n`);
  const newest = { path: "", time: 0 };
  const changed = (relative, stats) => {
    if (stats.mtimeMs > newest.time) Object.assign(newest, { path: relative, time: stats.mtimeMs });
    return stats;
  };
  const visit = (relative) => {
    const absolute = path.join(root, relative);
    if (!existsSync(absolute)) return;
    const stats = changed(relative, statSync(absolute));
    if (!stats.isDirectory()) {
      hash.update(`${relative}\0${stats.size}\0`).update(readFileSync(absolute));
      return;
    }
    for (const entry of readdirSync(absolute).sort()) {
      if (entry !== "node_modules" && !entry.startsWith(".")) visit(path.join(relative, entry));
    }
  };
  // Where a package's node_modules entry leads: a link made, moved or removed counts, as does one made while it builds.
  const leadsTo = (label, folder) => {
    let real = "(missing)";
    if (folder && existsSync(folder)) {
      changed(label, lstatSync(folder));
      real = realpathSync(folder);
    }
    hash.update(`${label}\0${folder}\0${real}\0`);
  };
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() && !NOT_AN_INPUT.test(entry.name)) visit(entry.name);
  }
  ALWAYS_READ.forEach(visit);
  if (!read) {
    SOURCE_DIRECTORIES.forEach(visit);
  } else {
    read.files.forEach(visit);
    for (const directory of read.directories) {
      const absolute = path.join(root, directory);
      let listing = "(missing)";
      if (existsSync(absolute)) {
        changed(directory, statSync(absolute));
        listing = readdirSync(absolute).sort().join("\0");
      }
      hash.update(`${directory}/\0${listing}\0`);
      visit(path.join(directory, "package.json"));
    }
    for (const folder of read.packageFolders ?? []) leadsTo(folder, path.join(root, folder));
    for (const name of read.linkedPackages ?? []) leadsTo(`node_modules/${name}`, installedPackage(root, name));
  }
  for (const [name, value] of Object.entries(env).filter(([key]) => key.startsWith("VITE_")).sort()) {
    hash.update(`${name}=${value}\n`);
  }
  return { inputs: hash.digest("hex"), newest };
}

/** The nearest folder at or above `directory` whose package.json has a name, with that name, or null. */
function namedPackage(directory, found) {
  if (found.has(directory)) return found.get(directory);
  let named = null;
  try {
    const { name } = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
    if (typeof name === "string" && name) named = { folder: directory, name };
  } catch {
    // No package.json here, or none Node could read: the package is further up.
  }
  if (!named && path.dirname(directory) !== directory) named = namedPackage(path.dirname(directory), found);
  found.set(directory, named);
  return named;
}

/**
 * What the build recorded reading, relative to appRoot's real path, or null when it recorded no file that exists:
 * - files: the modules it bundled and the files its plugins watched, with a missing one, whose creation then counts;
 * - directories: the folders whose listing counts: each file's own and those above it, up to the app's folder, or, for
 *   a file of a package (in a node_modules folder, or linked from outside the app's folder), up to that package's;
 * - packageFolders: the folders of bundled packages inside node_modules folders, and linkedPackages: the names of
 *   bundled packages outside the app's folder, which Node reaches through a link; where each one's entry leads counts.
 * Virtual modules and queries (`?vue&type=style`) are not files.
 */
function readBuildInputs(appRoot, modulesFile) {
  if (!existsSync(modulesFile)) return null;
  // Vite names modules by their real paths.
  const root = realpathSync(appRoot);
  const files = new Set();
  const directories = new Set();
  const packageFolders = new Set();
  const linkedPackages = new Set();
  const packages = new Map();
  let present = 0;
  for (const id of readFileSync(modulesFile, "utf8").split("\n")) {
    const file = id.split("?")[0];
    if (!path.isAbsolute(file)) continue;
    const relative = path.relative(root, file);
    files.add(relative);
    if (existsSync(file)) present += 1;
    // The highest folder whose listing counts: "." (the app's, not listed itself) for the app's own files.
    let top = ".";
    const segments = relative.split(path.sep);
    const installed = segments.lastIndexOf("node_modules");
    if (installed >= 0) {
      // node_modules/<name> or node_modules/@<scope>/<name>; a file in node_modules or a scope folder itself, none.
      const end = installed + (segments[installed + 1]?.startsWith("@") ? 3 : 2);
      if (end >= segments.length) continue;
      top = segments.slice(0, end).join(path.sep);
      packageFolders.add(top);
    } else if (segments[0] === ".." || path.isAbsolute(relative)) {
      const linked = namedPackage(path.dirname(file), packages);
      top = linked ? path.relative(root, linked.folder) : path.dirname(relative);
      if (linked) linkedPackages.add(linked.name);
    }
    for (let directory = path.dirname(relative); directory !== "."; directory = path.dirname(directory)) {
      directories.add(directory);
      if (directory === top || path.dirname(directory) === directory) break;
    }
  }
  if (!present) return null;
  const sorted = (values) => [...values].sort();
  return {
    files: sorted(files),
    directories: sorted(directories),
    packageFolders: sorted(packageFolders),
    linkedPackages: sorted(linkedPackages)
  };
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

function lastBuild(appRoot) {
  try {
    return JSON.parse(readFileSync(path.join(appRoot, FINGERPRINT_FILE), "utf8"));
  } catch {
    return {};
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
async function lockBuild(appRoot) {
  const lock = path.join(appRoot, BUILD_LOCK);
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

function isCurrent(appRoot, build) {
  const last = lastBuild(appRoot);
  return Boolean(last.index) && last.index === digest(path.join(appRoot, SERVED_INDEX)) &&
    last.inputs === buildFingerprint(appRoot, build, last.read || null).inputs;
}

/**
 * Builds the frontend with `build` unless dist/ already holds the build of the current inputs.
 * @param {{ appRoot?: string, build?: string,
 *   run?: (command: string, appRoot: string, environment: Record<string, string>) => Promise<void> }} [options]
 * @returns {Promise<{ built: boolean }>}
 */
async function buildFrontend({ appRoot = process.cwd(), build = "npm run build", run = runToCompletion } = {}) {
  const started = performance.now();
  if (isCurrent(appRoot, build)) {
    console.log(`[browser-tests] Frontend build unchanged, reused (${seconds(started)}).`);
    return { built: false };
  }
  const unlock = await lockBuild(appRoot);
  try {
    // The run that held the lock may have just built these inputs.
    if (isCurrent(appRoot, build)) {
      console.log(`[browser-tests] Frontend built by another run, reused (${seconds(started)}).`);
      return { built: false };
    }
    const modulesFile = path.join(appRoot, BUILD_MODULES_FILE);
    // Made empty as the build starts: its modification time is the start by the file system's own clock, which stamps
    // the inputs' times too.
    writeFileSync(modulesFile, "");
    const buildStart = statSync(modulesFile).mtimeMs;
    const everySource = buildFingerprint(appRoot, build).inputs;
    await run(build, appRoot, { [BUILD_MODULES_VARIABLE]: modulesFile });
    const index = digest(path.join(appRoot, SERVED_INDEX));
    if (!index) throw new Error(`${build} made no ${SERVED_INDEX}, which the app server serves.`);
    const read = readBuildInputs(appRoot, modulesFile);
    rmSync(modulesFile, { force: true });
    let inputs = everySource;
    let note = "; it recorded no modules, so every source file is its input";
    if (read) {
      const { inputs: readInputs, newest } = buildFingerprint(appRoot, build, read);
      inputs = newest.time >= buildStart ? "" : readInputs;
      note = inputs ? "" : `; not kept for reuse, as ${newest.path} changed while it ran`;
    }
    writeFileSync(path.join(appRoot, FINGERPRINT_FILE), JSON.stringify({ inputs, index, read }));
    console.log(`[browser-tests] Frontend built in ${seconds(started)}${note}.`);
    return { built: true };
  } finally {
    unlock();
  }
}

export { buildFrontend };
