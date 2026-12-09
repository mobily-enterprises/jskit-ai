// The production build of the frontend that every browser-test server serves, as a staging or production server
// does: a page then loads a few bundled files instead of every source module from a development server. The build goes where the app
// server serves it from (dist/), never a folder of its own: the server tells every page which build it serves from
// dist/index.html, and a page from any other build offers a reload over the screen.
//
// It is reused while its inputs' contents are unchanged and every file of its output folder is still the one it made,
// so a repeated focused run does not rebuild. Its inputs are what the build read, each by its contents:
//
// - the files it recorded reading: the modules it bundled, the files its Vite config imported and the source files of
//   the assets it emitted, which @jskit-ai/kernel's createJskitClientBootstrapPlugin (in every JSKIT app's Vite config)
//   records, and every file its Node processes but npm's read through node:fs, inside the app or outside it
//   (browser-test-build-reads.mjs): a style sheet's @import or Sass partial, a small asset Vite inlines from url(), a
//   settings or locale file a plugin loads. Git-ignored and installed files are inputs exactly when it read them;
// - the names in every folder holding a file it read, and in each parent folder up to the app's root, so an added file
//   counts, and in every folder it listed; the package.json, tsconfig.json and jsconfig.json of each such folder;
// - every file at the app's root (index.html, vite.config.*, favicon.svg, package.json, package-lock.json, the .env
//   files Vite reads) but other dotfiles and notes; every file of Vite's publicDir; node_modules/.package-lock.json;
//   every file of each package linked into node_modules from outside it (npm workspaces, file: dependencies, npm link),
//   whose changes the lockfile never shows, but its own node_modules and .git; and patch-package's patches/;
// - the build command, Node's version, and the environment it reads: every variable with Vite's envPrefix (VITE_), each
//   upper-case name that appears in its Vite config or a file the config imported, and every variable when the config
//   reads one by a computed name (process.env[name], { ...process.env }).
//
// So an edit to server code the client never imports, or to a test, reuses the build. A build that records no modules
// (a Vite config without that plugin, or a build that is not Vite's), or that left files in its output folder it did not
// record writing (a second `vite build` without the plugin, a compressor), is keyed instead on every source file
// (src/, packages/, shared/, config/, node_modules/@jskit-ai/), taken before it runs, so an edit while it runs counts
// against it. A recorded build during which an input changed, by its contents before and after the build or by a
// modification time inside the build, is not kept for reuse: it may hold code from before the change.
//
// What it was made from is recorded outside the app, in the user's cache folder ($XDG_CACHE_HOME when it is absolute,
// else ~/.cache, under jskit/browser-test-builds/, readable by the user alone), under the app folder's real path, with
// every digest salted by the record: `npm ci`, which empties node_modules, keeps it. A record no run used for 30 days is
// removed; a cache folder the run may not write to costs the reuse, not the run. Two runs in one tree build one at a
// time, under a lock in the tree: the second waits, then reuses the first one's build. A build that runs says why: no
// build of this tree was recorded, the output folder is no longer the build recorded, or the first input that changed.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync,
  rmSync, statSync, utimesSync, writeFileSync, writeSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

// Where the record of each tree's last build lives, in the user's cache folder.
const RECORDS_FOLDER = path.join("jskit", "browser-test-builds");
// A record no run has used for this long belongs to a tree that is gone, or no longer runs its browser tests.
const RECORD_KEPT_MS = 30 * 24 * 60 * 60_000;
const RECORD_VERSION = 4;
// Where earlier releases kept the record, which `npm ci` removed with node_modules.
const EARLIER_RECORD = path.join("node_modules", ".cache", "jskit-browser-test-build.json");
// Held, with its holder's process id, while a run builds: the tree's own.
const BUILD_LOCK = path.join("node_modules", ".cache", "jskit-browser-test-build.lock");
const BUILD_WAIT_MS = 10 * 60_000;
// A lock whose holder this user may not signal (another user's process) is waited on this long, then reported.
const FOREIGN_WAIT_MS = 30_000;
// A lock file still empty this long after it was made was left by a process that died while it took the lock.
const EMPTY_LOCK_MS = 5_000;
const DEFAULT_OUTPUT = "dist";
// The file a build appends what it read and wrote to, one line each, when this variable names it: a file it read (a
// module's id, an asset's source file, or a file read through node:fs) alone on its line; after a prefix, a folder it
// listed, a file its Vite config imported, a file it wrote, and Vite's resolved output, public and env folders and env
// prefixes (createJskitClientBootstrapPlugin in @jskit-ai/kernel/client/vite, and browser-test-build-reads.mjs).
const BUILD_MODULES_VARIABLE = "JSKIT_BUILD_MODULES_FILE";
const RECORDED = Object.freeze({
  listed: "listed:", config: "config:", wrote: "wrote:", outDir: "outDir:", publicDir: "publicDir:", envDir: "envDir:",
  envPrefix: "envPrefix:"
});
const READS_OBSERVER = fileURLToPath(new URL("./browser-test-build-reads.mjs", import.meta.url));
// The launcher's own settings, with this run's ports: never the build's.
const SETTINGS_VARIABLE = "JSKIT_BROWSER_TESTS";
const INSTALLED_PACKAGES = path.join("node_modules", ".package-lock.json");
// Without the modules a build read: the app's folders a frontend build may read, and the installed packages it bundles.
const SOURCE_DIRECTORIES = Object.freeze(["src", "packages", "shared", "config", path.join("node_modules", "@jskit-ai")]);
const NOT_AN_INPUT = /^\.(?!env(?:\.|$))|\.(?:md|log|txt)$/u;
const FOLDER_MANIFESTS = Object.freeze(["package.json", "tsconfig.json", "jsconfig.json"]);
const VITE_CONFIGS = Object.freeze(["vite.config.js", "vite.config.mjs", "vite.config.cjs", "vite.config.ts",
  "vite.config.mts", "vite.config.cts"]);
// Each upper-case name in a config's text: a variable it may read (process.env.NAME, env["NAME"], const { NAME } =
// loadEnv(...)). More names than it reads only key the build on more.
const UPPER_CASE_NAME = /\b[A-Z][A-Z0-9_]*\b/gu;
// A config that reads the environment by a computed name, or as a whole.
const COMPUTED_VARIABLE = /\bprocess\.env\b(?!\s*(?:\.\s*[A-Za-z_]|\[\s*["'`]))|\benv\s*\[\s*(?!["'`])/u;
const CHUNK_BYTES = 1024 * 1024;

const seconds = (since) => `${((performance.now() - since) / 1000).toFixed(1)}s`;
const sha256 = (content) => createHash("sha256").update(content).digest("hex");
const twoDigits = (value) => String(value).padStart(2, "0");
const localTime = (time) => {
  const date = new Date(time);
  return `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())} ` +
    `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}:${twoDigits(date.getSeconds())}`;
};
const outsideRoot = (relative) => relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
const inNodeModules = (relative) => relative.split(path.sep).includes("node_modules");

/** The user's cache folder: $XDG_CACHE_HOME when it is absolute (the XDG specification ignores a relative one), else ~/.cache. */
function defaultCacheRoot(env = process.env) {
  const configured = String(env.XDG_CACHE_HOME || "").trim();
  if (path.isAbsolute(configured)) return configured;
  const home = os.homedir();
  return path.isAbsolute(home) ? path.join(home, ".cache") : "";
}

/** The record of the tree's last build, named after the app folder's real path, or "" without a cache folder. */
function recordFile(appRoot, cacheRoot) {
  if (!path.isAbsolute(String(cacheRoot || ""))) return "";
  return path.join(cacheRoot, RECORDS_FOLDER, `${sha256(realpathSync(appRoot)).slice(0, 32)}.json`);
}

/** A file's contents, hashed a chunk at a time, so a large file is never held whole. */
function contentsDigest(absolute, salt) {
  const hash = createHash("sha256").update(salt);
  const descriptor = openSync(absolute, "r");
  try {
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    for (let read = readSync(descriptor, buffer, 0, CHUNK_BYTES, null); read > 0; read = readSync(descriptor, buffer, 0, CHUNK_BYTES, null)) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(descriptor);
  }
  return hash.digest("hex");
}

/** Every file under `folder`, relative to it. */
function filesUnder(folder) {
  const files = [];
  const visit = (relative) => {
    const absolute = path.join(folder, relative);
    if (!statSync(absolute).isDirectory()) {
      files.push(relative);
      return;
    }
    for (const entry of readdirSync(absolute).sort()) visit(path.join(relative, entry));
  };
  if (existsSync(folder)) visit("");
  return files;
}

/**
 * Every file of the output folder, its path and contents, hashed; "" when its index.html, which the app server serves,
 * is missing, and null when it changed while it was read (another run's build replacing it).
 */
function outputDigest(appRoot, outDir) {
  const output = path.join(appRoot, outDir);
  try {
    if (!existsSync(path.join(output, "index.html"))) return "";
    const hash = createHash("sha256");
    for (const file of filesUnder(output)) hash.update(`${file}\0${contentsDigest(path.join(output, file), "")}\n`);
    return hash.digest("hex");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

/** The packages linked into node_modules from outside it, each one's real folder. */
function linkedPackages(realRoot) {
  const modules = path.join(realRoot, "node_modules");
  if (!existsSync(modules)) return [];
  const installed = `${modules}${path.sep}`;
  const folders = [];
  const look = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const absolute = path.join(folder, entry.name);
      if (entry.name.startsWith("@") && entry.isDirectory()) look(absolute);
      else if (entry.isSymbolicLink()) {
        try {
          const real = realpathSync(absolute);
          if (!real.startsWith(installed) && statSync(real).isDirectory()) folders.push(real);
        } catch {
          // A link to nothing: npm reinstalls it, and nothing reads it meanwhile.
        }
      }
    }
  };
  look(modules);
  return folders.sort();
}

/** The variables the app's Vite config, and each file it imported, may read, or null when it reads one by a computed name. */
function configVariables(realRoot, configFiles) {
  const names = new Set();
  for (const file of new Set([...VITE_CONFIGS, ...configFiles])) {
    let text;
    try {
      text = readFileSync(path.resolve(realRoot, file), "utf8");
    } catch {
      continue;
    }
    if (COMPUTED_VARIABLE.test(text)) return null;
    for (const [name] of text.matchAll(UPPER_CASE_NAME)) names.add(name);
  }
  return names;
}

/**
 * The folders whose names are inputs: each folder holding a file the build read, and each parent of it up to the app's
 * root (outside the app, up to the folder that holds the app), and each folder it listed; never the app's root or a
 * folder holding it, whose names a test run's own output changes, nor a folder of installed packages.
 */
function listedFolders(realRoot, read) {
  const folders = new Set();
  const holdsApp = (folder) => !outsideRoot(path.relative(path.resolve(realRoot, folder), realRoot));
  const add = (folder) => {
    for (let current = folder; current !== "." && !holdsApp(current) && !inNodeModules(current); current = path.dirname(current)) {
      folders.add(current);
    }
  };
  for (const file of [...read.files, ...read.config]) add(path.dirname(file));
  for (const folder of read.listed) if (!holdsApp(folder) && !inNodeModules(folder)) folders.add(folder);
  return [...folders].sort();
}

/**
 * Every build input's contents, salted and hashed, together and each on its own; the inputs; and the first input
 * modified inside `during` (see the top of this file).
 * @param {string} appRoot
 * @param {string} build
 * @param {object} options
 * @param {string} options.salt the record's own salt, which every digest starts from
 * @param {object | null} [options.read] what the build recorded (readModules()), paths relative to appRoot; null keys
 *   the build on every source file
 * @param {Record<string, string | undefined>} [options.env] the build's environment, which runs with NODE_ENV=production
 * @param {{ from: number, to: number }} [options.during] the build's start and end, by the file system's clock
 * @returns {{ inputs: string, entries: Record<string, string>, digests: Map<string, string>, touched: string }}
 */
function buildFingerprint(appRoot, build, { salt, read = null, env = { ...process.env, NODE_ENV: "production" }, during = null }) {
  const realRoot = realpathSync(appRoot);
  const digests = new Map();
  let touched = "";
  const salted = (content) => sha256(`${salt}\0${content}`);
  const stamp = (relative, stats) => {
    // After the start, not at it: the clock is coarse, and a file written just before the start may carry its time.
    if (during && !touched && stats.mtimeMs > during.from && stats.mtimeMs <= during.to) touched = relative;
  };
  // A file, or every file of a folder tree but entries `skip` names. A path it may not read is keyed as unreadable, so
  // it counts when that changes, and never stops the run.
  const visit = (relative, skip = null) => {
    if (digests.has(relative)) return;
    const absolute = path.join(realRoot, relative);
    let stats;
    try {
      stats = statSync(absolute);
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") digests.set(relative, salted(`unreadable ${error.code}`));
      return;
    }
    stamp(relative, stats);
    if (!stats.isDirectory()) {
      try {
        digests.set(relative, contentsDigest(absolute, salt));
      } catch (error) {
        digests.set(relative, salted(`unreadable ${error.code}`));
      }
      return;
    }
    let entries;
    try {
      entries = readdirSync(absolute).sort();
    } catch (error) {
      digests.set(`${relative}${path.sep}`, salted(`unreadable ${error.code}`));
      return;
    }
    for (const entry of entries) if (!skip?.(entry)) visit(path.join(relative, entry), skip);
  };
  // A folder's names, and its manifests.
  const list = (relative) => {
    const absolute = path.join(realRoot, relative);
    let names = "(missing)";
    try {
      stamp(relative, statSync(absolute));
      names = readdirSync(absolute).sort().join("\0");
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") names = `unreadable ${error.code}`;
    }
    digests.set(`${relative}${path.sep}`, salted(names));
    for (const manifest of FOLDER_MANIFESTS) visit(path.join(relative, manifest));
  };

  digests.set(">build", salted(build));
  digests.set(">node", salted(process.version));
  let rootEntries = [];
  try {
    rootEntries = readdirSync(realRoot, { withFileTypes: true });
  } catch {
    // An app folder it may not list: its files are keyed as they are read.
  }
  for (const entry of rootEntries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() && !NOT_AN_INPUT.test(entry.name)) visit(entry.name);
  }
  const publicDir = read?.publicDir ?? "public";
  if (publicDir) visit(publicDir);
  visit(INSTALLED_PACKAGES);
  visit("patches");
  const ownFolders = (entry) => entry === "node_modules" || entry === ".git";
  for (const folder of linkedPackages(realRoot)) visit(path.relative(realRoot, folder), ownFolders);
  if (!read) {
    // Every source file, as main's walk reads them: no installed packages and no dot entries below them.
    for (const folder of SOURCE_DIRECTORIES) visit(folder, (entry) => entry === "node_modules" || entry.startsWith("."));
  } else {
    for (const file of [...read.files, ...read.config]) visit(file);
    for (const folder of listedFolders(realRoot, read)) list(folder);
    if (read.envDir) list(read.envDir);
  }
  // The environment the build reads.
  const buildEnv = { ...env };
  delete buildEnv[SETTINGS_VARIABLE];
  delete buildEnv[BUILD_MODULES_VARIABLE];
  const named = configVariables(realRoot, read?.config || []);
  const prefixes = read?.envPrefix?.length ? read.envPrefix : ["VITE_"];
  const variables = named === null ? new Set(Object.keys(buildEnv)) : named;
  for (const name of Object.keys(buildEnv)) if (prefixes.some((prefix) => name.startsWith(prefix))) variables.add(name);
  for (const name of [...variables].sort()) {
    digests.set(`$${name}`, salted(buildEnv[name] === undefined ? "\0unset" : `=${buildEnv[name]}`));
  }
  const hash = createHash("sha256");
  const entries = {};
  for (const key of [...digests.keys()].sort()) {
    hash.update(`${key}\0${digests.get(key)}\n`);
    entries[key] = digests.get(key).slice(0, 16);
  }
  return { inputs: hash.digest("hex"), entries, digests, touched };
}

/** The first input both fingerprints hold whose contents differ, or "". */
function changedWhileBuilding(before, after) {
  return [...after.digests.keys()].sort().find((key) => before.digests.has(key) && before.digests.get(key) !== after.digests.get(key)) || "";
}

/** What an input's key in a fingerprint names, for a person. */
function inputName(key) {
  if (key === ">build") return "its build command";
  if (key === ">node") return "Node's version";
  if (key.startsWith("$")) return `the environment variable ${key.slice(1)}`;
  if (key.endsWith(path.sep)) return `the names in ${key}`;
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
 * What the build recorded, paths relative to appRoot, or null when it recorded no module: the files it read, the folders
 * it listed, the files its config imported, the files it wrote, and Vite's resolved folders and env prefixes. Virtual
 * modules and queries (`?vue&type=style`) are not files, and its own output and record are no inputs.
 */
function readModules(appRoot, modulesFile) {
  if (!existsSync(modulesFile)) return null;
  // Vite names modules by their real paths.
  const root = realpathSync(appRoot);
  const relative = (file) => path.relative(root, file);
  const files = new Set();
  const listed = new Set();
  const config = new Set();
  const wrote = new Set();
  const facts = {};
  let modules = 0;
  const lines = readFileSync(modulesFile, "utf8").split("\n");
  for (const line of lines) {
    const kind = Object.keys(RECORDED).find((name) => line.startsWith(RECORDED[name]));
    const value = kind ? line.slice(RECORDED[kind].length) : line;
    if (kind === "envPrefix") facts.envPrefix = [...new Set([...(facts.envPrefix || []), ...[JSON.parse(value)].flat().map(String)])];
    else if (kind === "outDir" || kind === "publicDir" || kind === "envDir") facts[kind] = value ? relative(value) : "";
    else if (kind === "wrote") wrote.add(relative(value));
    else if (kind === "listed") listed.add(relative(value));
    else if (kind === "config") config.add(relative(value));
  }
  const outDir = facts.outDir && !outsideRoot(facts.outDir) ? facts.outDir : DEFAULT_OUTPUT;
  const ownFile = (file) => file === relative(modulesFile) || file === outDir || file.startsWith(`${outDir}${path.sep}`);
  for (const line of lines) {
    if (Object.values(RECORDED).some((prefix) => line.startsWith(prefix))) continue;
    const file = line.split("?")[0];
    if (!path.isAbsolute(file)) continue;
    try {
      if (!statSync(file).isFile()) continue;
    } catch {
      continue;
    }
    const own = relative(file);
    if (ownFile(own)) continue;
    files.add(own);
    modules += 1;
  }
  for (const folder of listed) if (ownFile(folder)) listed.delete(folder);
  if (modules === 0) return null;
  return { files: [...files].sort(), listed: [...listed].sort(), config: [...config].sort(), wrote: [...wrote].sort(), ...facts };
}

/** Whether every file of the output folder is one a recorded build wrote, or a copy of its publicDir. */
function outputRecorded(appRoot, read, outDir) {
  if (!read?.wrote?.length) return false;
  const expected = new Set(read.wrote.map((file) => path.relative(outDir, file)));
  for (const file of read.publicDir ? filesUnder(path.join(appRoot, read.publicDir)) : []) expected.add(file);
  return filesUnder(path.join(appRoot, outDir)).every((file) => expected.has(file));
}

// The build running now, which a launcher stopping (a signal, its stdin's end) stops before it gives the lock back, so
// no build of this run writes the output folder after the next run took the lock.
let runningBuild = null;
const buildRuns = (child) => Boolean(child) && child.exitCode === null && child.signalCode === null;

/**
 * Stops the build running now, if any, with SIGTERM, which npm passes on to the script it runs, and resolves once it has
 * exited: the launcher's stop awaits it before it exits and gives the build lock back.
 */
function stopFrontendBuild() {
  const child = runningBuild;
  if (!buildRuns(child)) return Promise.resolve();
  const exited = once(child, "exit").catch(() => {});
  child.kill("SIGTERM");
  return exited;
}

function runToCompletion(command, appRoot, environment = {}) {
  const [program, ...args] = String(command).trim().split(/\s+/u);
  // The build a staging or production server serves, whatever NODE_ENV the launcher was given; every Node process of
  // it notes the files it reads.
  const env = {
    ...process.env, ...environment, NODE_ENV: "production",
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --import=${pathToFileURL(READS_OBSERVER).href}`.trim()
  };
  delete env[SETTINGS_VARIABLE];
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd: appRoot, env, stdio: ["ignore", "ignore", "inherit"] });
    runningBuild = child;
    child.once("error", (error) => {
      runningBuild = null;
      reject(error);
    });
    child.once("exit", (code, signal) => {
      runningBuild = null;
      if (code === 0) resolve();
      else reject(new Error(`${command} failed (${signal || `exit ${code}`}).`));
    });
  });
}

function lastBuild(record) {
  if (!record) return {};
  try {
    const last = JSON.parse(readFileSync(record, "utf8"));
    return last.version === RECORD_VERSION ? last : {};
  } catch {
    return {};
  }
}

/**
 * Writes the record whole, readable by its user alone, then renames it into place, so a run beside this one never reads
 * half of it; and removes the records no run used for 30 days.
 */
function writeRecord(record, contents) {
  const folder = path.dirname(record);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(`${record}.${process.pid}`, JSON.stringify(contents), { mode: 0o600 });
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

/** Whether process `pid` runs: true, false, or "foreign" for one this user may not signal. */
function processState(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM" ? "foreign" : false;
  }
}

// The build locks this process holds: a lock naming this process that it does not hold was left by an earlier process
// with the same id (a container's, or one that ended without giving it back).
const heldLocks = new Set();

/**
 * Takes over a stale lock: renames it to a name of this process's own, which only one of the runs that found it stale
 * achieves, and puts back a lock that a faster run had made meanwhile (another file, or other contents). Whether the
 * stale lock was the one set aside.
 */
function takeOver(lock, stale) {
  const aside = `${lock}.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    renameSync(lock, aside);
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
  let same = false;
  try {
    same = statSync(aside).ino === stale.ino && readFileSync(aside, "utf8") === stale.contents;
  } catch {
    // Gone: another run removed what it set aside.
  }
  if (!same) {
    // A live run's new lock: back where it was, unless yet another run made one there.
    try {
      linkSync(aside, lock);
    } catch {
      // A lock is there again.
    }
  }
  rmSync(aside, { force: true });
  return same;
}

/**
 * Takes the tree's build lock, waiting while another live run holds it. A lock whose holder is gone, one naming this
 * process that this process does not hold, and one still empty seconds after it was made are stale; one whose holder
 * this user may not signal is waited on briefly, then reported. The lock is given back when this process exits,
 * however it exits, after any build it runs is stopped.
 */
async function lockBuild(lock) {
  mkdirSync(path.dirname(lock), { recursive: true });
  const started = Date.now();
  let reported = false;
  while (true) {
    try {
      const descriptor = openSync(lock, "wx");
      writeSync(descriptor, String(process.pid));
      closeSync(descriptor);
      heldLocks.add(lock);
      const unlock = () => {
        process.removeListener("exit", unlock);
        // An exit no stop awaited: the build it still runs ends now.
        if (buildRuns(runningBuild)) runningBuild.kill("SIGKILL");
        heldLocks.delete(lock);
        rmSync(lock, { force: true });
      };
      process.once("exit", unlock);
      return unlock;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    let contents = "";
    let stats;
    try {
      stats = statSync(lock);
      contents = readFileSync(lock, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    const holder = /^\d+$/u.test(contents.trim()) ? Number(contents.trim()) : 0;
    const state = holder ? (holder === process.pid ? heldLocks.has(lock) : processState(holder))
      : Date.now() - stats.mtimeMs < EMPTY_LOCK_MS;
    if (!state) {
      takeOver(lock, { ino: stats.ino, contents });
      continue;
    }
    if (state === "foreign" && Date.now() - started > FOREIGN_WAIT_MS) {
      throw new Error(`Process ${holder}, which this user may not signal, holds the frontend build's lock (${lock}). ` +
        "Remove that file when no build runs there.");
    }
    if (Date.now() - started > BUILD_WAIT_MS) throw new Error(`Another run (process ${holder}) has been building the frontend for 10 minutes.`);
    if (!reported) console.log(`[browser-tests] Waiting for another run's frontend build (process ${holder || "starting"}).`);
    reported = true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Whether the output folder holds the build of the current inputs, and, when not, why. */
function currentBuild(appRoot, build, record) {
  const last = lastBuild(record);
  if (!last.builtAt) return { current: false, last, reason: "no earlier build of this tree is recorded" };
  if (!last.inputs) return { current: false, last, reason: "its last build was not kept for reuse" };
  const outDir = last.outDir || DEFAULT_OUTPUT;
  const output = outputDigest(appRoot, outDir);
  if (output === null) return { current: false, last, reason: `${outDir}/ changed while it was read` };
  if (last.output !== output) return { current: false, last, reason: `${outDir}/ is no longer the build recorded` };
  const { inputs, entries } = buildFingerprint(appRoot, build, { salt: last.salt, read: last.complete ? last.read : null });
  if (last.inputs !== inputs) return { current: false, last, reason: changedInputs(last.entries, entries) };
  return { current: true, last, reason: "" };
}

/**
 * Builds the frontend with `build` unless its output folder already holds the build of the current inputs.
 * @param {{ appRoot?: string, build?: string, cacheRoot?: string,
 *   run?: (command: string, appRoot: string, environment: Record<string, string>) => Promise<void> }} [options]
 *   cacheRoot: the user's cache folder, where the record of the last build lives ($XDG_CACHE_HOME, else ~/.cache).
 * @returns {Promise<{ built: boolean }>}
 */
async function buildFrontend({ appRoot = process.cwd(), build = "npm run build", run = runToCompletion, cacheRoot = defaultCacheRoot() } = {}) {
  const started = performance.now();
  const record = recordFile(appRoot, cacheRoot);
  try {
    rmSync(path.join(appRoot, EARLIER_RECORD), { force: true });
  } catch {
    // Read-only: an earlier release's record, which nothing reads.
  }
  const before = currentBuild(appRoot, build, record);
  if (before.current) {
    try {
      // Used: kept for 30 days more.
      utimesSync(record, new Date(), new Date());
    } catch {
      // A record it may read but not touch is removed sooner.
    }
    console.log(`[browser-tests] Frontend unchanged since its last build: reused (built ${localTime(before.last.builtAt)}).`);
    return { built: false };
  }
  const unlock = await lockBuild(path.join(appRoot, BUILD_LOCK));
  try {
    // The run that held the lock may have just built these inputs.
    const waited = currentBuild(appRoot, build, record);
    if (waited.current) {
      console.log(`[browser-tests] Frontend built by another run, reused (${seconds(started)}).`);
      return { built: false };
    }
    // This process's own: a run that took a stale lock over never shares it.
    const modulesFile = path.join(appRoot, "node_modules", ".cache", `jskit-browser-test-build-modules-${process.pid}.txt`);
    mkdirSync(path.dirname(modulesFile), { recursive: true });
    // Made empty as the build starts: its modification time is the start by the file system's own clock, which stamps
    // the inputs' times too.
    writeFileSync(modulesFile, "");
    const from = statSync(modulesFile).mtimeMs;
    const salt = randomBytes(16).toString("hex");
    const last = waited.last;
    // What the build is keyed on as it starts: every source file, and what the last build read.
    const beforeBuild = buildFingerprint(appRoot, build, { salt });
    const beforeRead = last.complete && last.read ? buildFingerprint(appRoot, build, { salt, read: last.read }) : null;
    await run(build, appRoot, { [BUILD_MODULES_VARIABLE]: modulesFile });
    const read = readModules(appRoot, modulesFile);
    // Its end, by the same clock: a file modified later than this, or dated into the future, was not edited while it ran.
    writeFileSync(modulesFile, "");
    const to = statSync(modulesFile).mtimeMs;
    rmSync(modulesFile, { force: true });
    const outDir = read?.outDir && !outsideRoot(read.outDir) ? read.outDir : DEFAULT_OUTPUT;
    const output = outputDigest(appRoot, outDir);
    if (!output) throw new Error(`${build} made no ${path.join(outDir, "index.html")}, which the app server serves.`);
    const complete = outputRecorded(appRoot, read, outDir);
    let fingerprint = beforeBuild;
    let changed = "";
    let note = "";
    if (complete) {
      fingerprint = buildFingerprint(appRoot, build, { salt, read, during: { from, to } });
      changed = changedWhileBuilding(beforeBuild, fingerprint) || (beforeRead && changedWhileBuilding(beforeRead, fingerprint)) ||
        fingerprint.touched;
      if (changed) note = `; not kept for reuse, as ${inputName(changed)} changed while it ran`;
    } else {
      note = read?.wrote?.length
        ? `; ${outDir}/ holds files it did not record writing, so every source file is its input`
        : "; it recorded no modules, so every source file is its input";
    }
    if (record) {
      try {
        writeRecord(record, {
          version: RECORD_VERSION, salt, inputs: changed ? "" : fingerprint.inputs, entries: fingerprint.entries, output, outDir,
          read, complete, builtAt: Date.now()
        });
      } catch (error) {
        console.log(`[browser-tests] The frontend build's record could not be written (${error.message}); the next run builds it again.`);
      }
    } else {
      console.log("[browser-tests] The frontend build's record could not be written (no absolute cache folder: set " +
        "XDG_CACHE_HOME or HOME); the next run builds it again.");
    }
    console.log(`[browser-tests] Frontend built in ${seconds(started)}, as ${waited.reason}${note}.`);
    return { built: true };
  } finally {
    unlock();
  }
}

export { buildFrontend, stopFrontendBuild };
