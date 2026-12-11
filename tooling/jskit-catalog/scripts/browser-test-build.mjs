// The production build of the frontend that every browser-test server serves, as a staging or production server
// does: a page then loads a few bundled files instead of every source module from a development server. The build goes where the app
// server serves it from (dist/), never a folder of its own: the server tells every page which build it serves from
// dist/index.html, and a page from any other build offers a reload over the screen. It is reused while its inputs' contents
// are unchanged and dist/index.html is still the one it made, so a repeated focused run does not rebuild. Its inputs are
// what the build read, which @jskit-ai/kernel's createJskitClientBootstrapPlugin (in every JSKIT app's Vite config)
// records: the modules it bundled and the files its plugins watched (this.addWatchFile), such as a style partial an
// @import or @use pulled in, an asset a stylesheet names or a worker's modules, none of which is a module of the build.
// With them go the listing of every folder they came from, so an added file counts, with where each link in it leads,
// each such folder's package.json, the real path of each bundled package's folder, and the files every build reads,
// among them each link in the node_modules folders Node searches from the app, so a package linked to another copy or
// put back in place counts; an edit to server code alone reuses the build. Those are read after the build, so a build
// during which one of them changed (by its modification or change time, which a copy keeping the old time still sets)
// is not kept for reuse: it may hold code from before the change. A build that records no modules (a Vite config
// without that plugin, or a build that is not Vite's) is keyed on every source file instead, taken before it runs, as
// it rewrites files it generates among them (a declaration file vue-router writes into src). Two runs in one tree
// build one at a time: the second waits, then reuses the first one's build.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync,
  writeFileSync, writeSync
} from "node:fs";
import path from "node:path";
import process from "node:process";

// What the last browser-test build was made from, and the dist/index.html it made.
const FINGERPRINT_FILE = path.join("node_modules", ".cache", "jskit-browser-test-build.json");
// Changes when what a fingerprint covers does, so a build an older version kept is not reused.
const FINGERPRINT_FORMAT = "2";
// Held while a run builds, naming its holder's process id and a token of its own. A process id alone does not say
// whether the holder lives: a host that starts each server in its own process namespace reuses small ids, so a dead
// run's id often names some live process. The holder instead touches the lock while it builds, and a lock untouched
// for LOCK_STALE_MS is a dead run's, taken over. A waiter gives up after BUILD_WAIT_MS, before a host's readiness
// check (Vibe64's waits 5 minutes) fails with no word of why.
const BUILD_LOCK = path.join("node_modules", ".cache", "jskit-browser-test-build.lock");
const BUILD_WAIT_MS = 4 * 60_000;
const LOCK_STALE_MS = 30_000;
const SERVED_INDEX = path.join("dist", "index.html");
// The file a build appends the ids of the modules it read and the files its plugins watched to, one per line, when
// this variable names it (createJskitClientBootstrapPlugin in @jskit-ai/kernel/client/vite).
const BUILD_MODULES_VARIABLE = "JSKIT_BUILD_MODULES_FILE";
const BUILD_MODULES_FILE = path.join("node_modules", ".cache", "jskit-browser-test-build-modules.txt");
// Read by every build: Vite copies public/, and the installed packages decide the bundled code: npm's record of them
// (node_modules/.package-lock.json) and the links in each node_modules folder Node searches from the app, its own and
// those above it, as in a workspace whose packages are installed at its root. Every file at the app's root is an input
// too (index.html, vite.config.*, favicon.svg, package.json, the .env files Vite reads, .postcssrc and .browserslistrc),
// except other dotfiles, such as caches, and notes.
const ALWAYS_READ = Object.freeze(["public"]);
const INSTALLED_PACKAGES = ".package-lock.json";
// Without the modules a build read: the app's folders a frontend build may read, and the installed packages it bundles.
const SOURCE_DIRECTORIES = Object.freeze(["src", "packages", "shared", "config", "node_modules/@jskit-ai"]);
const NOT_AN_INPUT = /^\.(?!env(?:\.|$)|postcssrc|browserslistrc)|\.(?:md|log|txt)$/u;

const seconds = (since) => `${((performance.now() - since) / 1000).toFixed(1)}s`;
const digest = (file) => (existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : "");

/** Where a link leads, or (dangling). */
function leadsTo(link) {
  try {
    return realpathSync(link);
  } catch {
    return "(dangling)";
  }
}

/** The node_modules folders Node searches for a package imported from `from`: its own, then each folder's above it. */
function searchedNodeModules(from) {
  const folders = [];
  for (let directory = from; ; directory = path.dirname(directory)) {
    const folder = path.join(directory, "node_modules");
    if (existsSync(folder)) folders.push(folder);
    if (path.dirname(directory) === directory) return folders;
  }
}

/** The links among a node_modules folder's packages: at its top and in its @scope folders. */
function packageLinks(folder) {
  const links = [];
  const entries = (directory) => readdirSync(directory, { withFileTypes: true })
    .filter(({ name }) => !name.startsWith("."))
    .sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries(folder)) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isSymbolicLink()) links.push(entryPath);
    else if (entry.isDirectory() && entry.name.startsWith("@")) {
      for (const scoped of entries(entryPath)) if (scoped.isSymbolicLink()) links.push(path.join(entryPath, scoped.name));
    }
  }
  return links;
}

/**
 * Every build input's path and contents, the build command and the VITE_ settings, hashed, and the input changed last.
 * The inputs are the files the last build read, with the listing of each folder they came from (where each link in it
 * leads) and the manifest (package.json) of any such folder that has one, and the real path of each bundled package's
 * folder, or, without them, every source file; and in either case the installed packages.
 * @param {string} appRoot
 * @param {string} build
 * @param {{ files: string[], directories: string[], packageFolders?: string[] } | null} [read]
 *   what the build read, relative to appRoot's real path
 * @returns {{ inputs: string, newest: { path: string, time: number } }}
 */
function buildFingerprint(appRoot, build, read = null, env = process.env) {
  // The paths the build read are relative to the app's real path, as Vite names modules by their real paths.
  const root = realpathSync(appRoot);
  const hash = createHash("sha256").update(`${FINGERPRINT_FORMAT}\n${build}\n`);
  const newest = { path: "", time: 0 };
  // A copy that keeps a file's old modification time (rsync -a, cp -p, a folder moved into place) still sets its change
  // time.
  const changed = (relative, stats) => {
    const time = Math.max(stats.mtimeMs, stats.ctimeMs);
    if (time > newest.time) Object.assign(newest, { path: relative, time });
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
  // Where a link leads: one made, moved or removed counts, as does one made while the build runs.
  const link = (relative) => {
    changed(relative, lstatSync(path.join(root, relative)));
    hash.update(`${relative}\0->${leadsTo(path.join(root, relative))}\0`);
  };
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() && !NOT_AN_INPUT.test(entry.name)) visit(entry.name);
  }
  ALWAYS_READ.forEach(visit);
  for (const folder of searchedNodeModules(root)) {
    visit(path.relative(root, path.join(folder, INSTALLED_PACKAGES)));
    for (const entry of packageLinks(folder)) link(path.relative(root, entry));
  }
  if (!read) {
    SOURCE_DIRECTORIES.forEach(visit);
  } else {
    read.files.forEach(visit);
    for (const directory of read.directories) {
      const absolute = path.join(root, directory);
      let listing = "(missing)";
      if (existsSync(absolute)) {
        changed(directory, statSync(absolute));
        listing = readdirSync(absolute, { withFileTypes: true })
          .sort((left, right) => left.name.localeCompare(right.name))
          .map((entry) => (entry.isSymbolicLink() ? `${entry.name}->${leadsTo(path.join(absolute, entry.name))}` : entry.name))
          .join("\0");
      }
      hash.update(`${directory}/\0${listing}\0`);
      visit(path.join(directory, "package.json"));
    }
    for (const folder of read.packageFolders ?? []) {
      const absolute = path.join(root, folder);
      if (existsSync(absolute)) changed(folder, lstatSync(absolute));
      hash.update(`${folder}\0=${existsSync(absolute) ? realpathSync(absolute) : "(missing)"}\0`);
    }
  }
  for (const [name, value] of Object.entries(env).filter(([key]) => key.startsWith("VITE_")).sort()) {
    hash.update(`${name}=${value}\n`);
  }
  return { inputs: hash.digest("hex"), newest };
}

/** The nearest folder at or above `directory` whose package.json has a name, or null. */
function namedPackage(directory, found) {
  if (found.has(directory)) return found.get(directory);
  let named = null;
  try {
    const { name } = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
    if (typeof name === "string" && name) named = { folder: directory };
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
 *   a file of a package (in a node_modules folder, or outside the app's folder, as a linked package is), up to that
 *   package's folder;
 * - packageFolders: the folders of bundled packages inside node_modules folders, whose real paths count.
 * Virtual modules and queries (`?vue&type=style`) are not files.
 */
function readBuildInputs(appRoot, modulesFile) {
  if (!existsSync(modulesFile)) return null;
  // Vite names modules by their real paths.
  const root = realpathSync(appRoot);
  const files = new Set();
  const directories = new Set();
  const packageFolders = new Set();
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
      const outside = namedPackage(path.dirname(file), packages);
      top = outside ? path.relative(root, outside.folder) : path.dirname(relative);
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
    packageFolders: sorted(packageFolders)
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

/** The lock's holder, as it wrote itself, and how long ago it last touched the lock; null when no lock is held. */
function readLock(lock) {
  try {
    const touched = statSync(lock).mtimeMs;
    const text = readFileSync(lock, "utf8");
    let holder = {};
    try {
      holder = JSON.parse(text);
    } catch {
      holder = { pid: Number.parseInt(text, 10) || 0 };
    }
    return { ...holder, age: Date.now() - touched };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Takes the tree's build lock, waiting while another run holds it and keeps it fresh; a lock its holder stopped
 * touching is taken over. Releasing removes the lock only while it is still this run's.
 */
async function lockBuild(appRoot, { waitMs = BUILD_WAIT_MS, staleMs = LOCK_STALE_MS } = {}) {
  const lock = path.join(appRoot, BUILD_LOCK);
  mkdirSync(path.dirname(lock), { recursive: true });
  const token = randomUUID();
  const deadline = Date.now() + waitMs;
  let reported = false;
  while (true) {
    try {
      const descriptor = openSync(lock, "wx");
      writeSync(descriptor, JSON.stringify({ pid: process.pid, token }));
      closeSync(descriptor);
      const ours = () => readLock(lock)?.token === token;
      const heartbeat = setInterval(() => {
        try {
          if (ours()) utimesSync(lock, new Date(), new Date());
        } catch {
          // A lock removed meanwhile has nothing left to keep fresh.
        }
      }, Math.max(10, Math.floor(staleMs / 4)));
      heartbeat.unref();
      return () => {
        clearInterval(heartbeat);
        if (ours()) rmSync(lock, { force: true });
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const holder = readLock(lock);
    if (!holder) continue;
    if (holder.age > staleMs) {
      console.log(`[browser-tests] Taking over the frontend build lock of process ${holder.pid}, untouched for ${(holder.age / 1000).toFixed(1)}s.`);
      rmSync(lock, { force: true });
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error(`Another run (process ${holder.pid}) still holds ${lock} and keeps it fresh after ` +
        `${(waitMs / 1000).toFixed(1)}s of waiting; wait for it to finish, or stop it.`);
    }
    if (!reported) console.log(`[browser-tests] Waiting for another run's frontend build (process ${holder.pid}).`);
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
 *   run?: (command: string, appRoot: string, environment: Record<string, string>) => Promise<void>,
 *   lock?: { waitMs?: number, staleMs?: number } }} [options]
 * @returns {Promise<{ built: boolean }>}
 */
async function buildFrontend({ appRoot = process.cwd(), build = "npm run build", run = runToCompletion, lock = {} } = {}) {
  const started = performance.now();
  if (isCurrent(appRoot, build)) {
    console.log(`[browser-tests] Frontend build unchanged, reused (${seconds(started)}).`);
    return { built: false };
  }
  const unlock = await lockBuild(appRoot, lock);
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
