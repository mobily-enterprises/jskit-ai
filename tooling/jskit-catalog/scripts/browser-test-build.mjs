// The production build of the frontend that every browser-test server serves, as a staging or production server
// does: a page then loads a few bundled files instead of every source module from a development server. The build goes where the app
// server serves it from (dist/), never a folder of its own: the server tells every page which build it serves from
// dist/index.html, and a page from any other build offers a reload over the screen.
//
// It is reused while nothing it could have read has changed and every file of its output folder is still the one it
// made, so a rerun after an edit to a test does not rebuild. When in doubt, it builds. Its inputs, each by its contents:
//
// - every file of the app, root dotfiles (.browserslistrc, .postcssrc) and server code included, but its tests (the
//   folders tests/, test/, __tests__/ and e2e/, Playwright's testDir, and *.test.*, *.spec.* and *.vitest.* files),
//   its output folder, what tools generate (node_modules/, .git/, test-results/, playwright-report/, blob-report/,
//   coverage/, .nyc_output/, caches such as .eslintcache, the native android/ and ios/ projects, *.log files), Git
//   checkouts inside it (helpers' worktrees), declaration files (*.d.ts, which no build bundles and vue-router rewrites
//   while it builds) and notes at its root (*.md, *.txt). In a Git checkout, of a build that recorded everything it read,
//   files Git ignores are left out too, such as uploads the app's servers store while tests run;
// - every file the build recorded reading, wherever it is, Git-ignored and installed ones included: the modules it
//   bundled, the files its Vite config imported and the source files of the assets it emitted, which @jskit-ai/kernel's
//   createJskitClientBootstrapPlugin (in every JSKIT app's Vite config) records, with the files it wrote and Vite's
//   resolved outDir, publicDir, envDir and envPrefix; and, beside a recorded file outside the app, its folder;
// - the .env files in Vite's envDir, and every file of its publicDir;
// - the installed packages (node_modules/.package-lock.json), and every file of each package linked into node_modules
//   from outside it (npm workspaces, file: dependencies, npm link), whose changes the lockfile never shows;
// - the build command, Node's version, and the environment the build reads: every variable with Vite's envPrefix
//   (VITE_), each variable its Vite config names (process.env.NAME, process.env["NAME"], env.NAME of loadEnv()), and
//   every variable when the config reads one by a computed name (process.env[name], { ...process.env }).
//
// A build that recorded nothing (a Vite config without the plugin, or a build that is not Vite's), or that left files in
// its output folder it did not record (a second `vite build` without the plugin, a compressor), is keyed on every file
// of the app, Git-ignored ones and root notes included. A build during which an input changed, by its contents before
// and after the build or by its modification time, is not kept for reuse: it may hold code from before the change.
//
// What it was made from is recorded outside the app, in the user's cache folder ($XDG_CACHE_HOME when it is absolute,
// else ~/.cache, under jskit/browser-test-builds/, readable by the user alone), under the app folder's real path: `npm
// ci`, which empties node_modules, keeps it. A record no run used for 30 days is removed. A cache folder the run may not
// write to costs the reuse, not the run. Two runs in one tree build one at a time, under a lock in the tree: the second
// waits, then reuses the first one's build. A build that runs says why: no build of this tree was recorded, the output
// folder is no longer the build recorded, or the first input that changed.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync,
  utimesSync, writeFileSync, writeSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

// Where the record of each tree's last build lives, in the user's cache folder.
const RECORDS_FOLDER = path.join("jskit", "browser-test-builds");
// A record no run has used for this long belongs to a tree that is gone, or no longer runs its browser tests.
const RECORD_KEPT_MS = 30 * 24 * 60 * 60_000;
const RECORD_VERSION = 3;
// Where earlier releases kept the record, which `npm ci` removed with node_modules.
const EARLIER_RECORD = path.join("node_modules", ".cache", "jskit-browser-test-build.json");
// Held, with its holder's process id, while a run builds: the tree's own.
const BUILD_LOCK = path.join("node_modules", ".cache", "jskit-browser-test-build.lock");
const BUILD_WAIT_MS = 10 * 60_000;
const DEFAULT_OUTPUT = "dist";
// The file a build appends what it read and wrote to, one line each, when this variable names it
// (createJskitClientBootstrapPlugin in @jskit-ai/kernel/client/vite): a module's id, or the source file of an asset it
// emitted, alone on its line; after a prefix, a file its Vite config imported, a file it wrote, and Vite's resolved
// output, public and env folders and env prefixes.
const BUILD_MODULES_VARIABLE = "JSKIT_BUILD_MODULES_FILE";
const BUILD_MODULES_FILE = path.join("node_modules", ".cache", "jskit-browser-test-build-modules.txt");
const RECORDED = Object.freeze({
  config: "config:", wrote: "wrote:", outDir: "outDir:", publicDir: "publicDir:", envDir: "envDir:", envPrefix: "envPrefix:"
});
// The launcher's own settings, with this run's ports: never the build's.
const SETTINGS_VARIABLE = "JSKIT_BROWSER_TESTS";
const INSTALLED_PACKAGES = path.join("node_modules", ".package-lock.json");
const GENERATED_FOLDERS = new Set(["node_modules", ".git", "test-results", "playwright-report", "blob-report", "coverage",
  ".nyc_output"]);
const TEST_FOLDERS = new Set(["test", "tests", "__tests__", "e2e"]);
const NATIVE_FOLDERS = new Set(["android", "ios"]);
const TEST_FILE = /\.(?:test|spec|vitest)\.[cm]?[jt]sx?$/u;
const DECLARATION_FILE = /\.d\.[cm]?ts$/u;
const LOG_FILE = /\.log$/u;
const NOTE = /\.(?:md|markdown|txt)$/iu;
const CACHE_ENTRY = /^\..*cache/iu;
const ENV_FILE = /^\.env(?:\..+)?$/u;
const VITE_CONFIGS = Object.freeze(["vite.config.js", "vite.config.mjs", "vite.config.cjs", "vite.config.ts",
  "vite.config.mts", "vite.config.cts"]);
// The variables a Vite config names: process.env.NAME, process.env["NAME"], and env.NAME of loadEnv()'s result.
const CONFIG_VARIABLE = /\bprocess\.env\.([A-Za-z_]\w*)|\bprocess\.env\[\s*(["'`])([^"'`]+)\2\s*\]|\benv\.([A-Z_][A-Z0-9_]*)\b/gu;
// A config that reads the environment otherwise: by a computed name, or as a whole.
const COMPUTED_VARIABLE = /\bprocess\.env\b(?!\s*(?:\.\s*[A-Za-z_]|\[\s*["'`]))|\benv\s*\[\s*(?!["'`])/u;

const seconds = (since) => `${((performance.now() - since) / 1000).toFixed(1)}s`;
const sha256 = (content) => createHash("sha256").update(content).digest("hex");
const twoDigits = (value) => String(value).padStart(2, "0");
const localTime = (time) => {
  const date = new Date(time);
  return `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())} ` +
    `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}:${twoDigits(date.getSeconds())}`;
};
const inside = (folder, relative) => relative === folder || relative.startsWith(`${folder}${path.sep}`);
const outsideRoot = (relative) => relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);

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
    for (const file of filesUnder(output)) {
      const content = readFileSync(path.join(output, file));
      hash.update(`${file}\0${content.length}\0`).update(content);
    }
    return hash.digest("hex");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

/** The files Git would track under `realRoot` (tracked, or untracked and not ignored), or null outside a Git checkout. */
function gitFiles(realRoot) {
  let listing;
  try {
    listing = execFileSync("git", ["-C", realRoot, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"]
    });
  } catch {
    return null;
  }
  const files = listing.split("\0").filter(Boolean);
  // A folder Git ignores as a whole, or a checkout it does not see into, lists no package.json of the app.
  return files.includes("package.json") ? files : null;
}

/** Whether `relative`, a path from the app's root, is left out of the files of the app (see the top of this file). */
function leftOut(relative, isDirectory, rules) {
  if (rules.folders.some((folder) => inside(folder, relative))) return true;
  const parts = relative.split(path.sep);
  for (const [index, part] of parts.entries()) {
    if (part === "node_modules" || part === ".git" || CACHE_ENTRY.test(part)) return true;
    const folder = isDirectory || index < parts.length - 1;
    if (folder && (GENERATED_FOLDERS.has(part) || TEST_FOLDERS.has(part) || (index === 0 && NATIVE_FOLDERS.has(part)))) return true;
  }
  if (isDirectory) return false;
  const name = parts.at(-1);
  if (DECLARATION_FILE.test(name) || LOG_FILE.test(name) || TEST_FILE.test(name)) return true;
  return parts.length === 1 && NOTE.test(name) && rules.rootNotesLeftOut;
}

/**
 * Calls `onFile(relative, stats)` for every file of the folder tree at `relative` (from realRoot) that `rules` keep,
 * following links once, and leaving out Git checkouts inside it; `shallow` reads the folder's own files only.
 */
function walkFiles(realRoot, relative, rules, onFile, { shallow = false, seen = new Set() } = {}) {
  let real;
  try {
    real = realpathSync(path.join(realRoot, relative));
  } catch {
    return;
  }
  if (seen.has(real)) return;
  seen.add(real);
  for (const entry of readdirSync(real).sort()) {
    const child = path.join(relative, entry);
    let stats;
    try {
      stats = statSync(path.join(realRoot, child));
    } catch {
      continue; // A link to nothing.
    }
    if (stats.isDirectory()) {
      if (shallow || leftOut(child, true, rules) || existsSync(path.join(realRoot, child, ".git"))) continue;
      walkFiles(realRoot, child, rules, onFile, { seen });
    } else if (stats.isFile() && !leftOut(child, false, rules)) {
      onFile(child, stats);
    }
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

/** The variables the app's Vite config, and each file it imported, name, or null when it reads them by a computed name. */
function configVariables(realRoot, configFiles) {
  const names = new Set();
  for (const file of new Set([...VITE_CONFIGS, ...configFiles])) {
    const absolute = path.resolve(realRoot, file);
    if (!existsSync(absolute) || !statSync(absolute).isFile()) continue;
    const text = readFileSync(absolute, "utf8");
    if (COMPUTED_VARIABLE.test(text)) return null;
    for (const match of text.matchAll(CONFIG_VARIABLE)) names.add(match[1] || match[3] || match[4]);
  }
  return names;
}

/**
 * Every build input's contents, hashed, together and each on its own, and the inputs found by walking the app's files
 * (`walked`) rather than from what the build recorded (see the top of this file).
 * @param {string} appRoot
 * @param {string} build
 * @param {object} options
 * @param {object | null} [options.read] what the build recorded (readModules()), paths relative to appRoot
 * @param {boolean} [options.complete] whether the build recorded everything it read and wrote
 * @param {string} [options.outDir]
 * @param {string[]} [options.testDirs] the folders of the app's specs, relative to appRoot
 * @param {Record<string, string | undefined>} [options.env] the build's environment, which runs with NODE_ENV=production
 * @param {{ from: number, to: number }} [options.during] the build's start and end, by the file system's clock
 * @returns {{ inputs: string, entries: Record<string, string>, digests: Map<string, string>, walked: Set<string>,
 *   touched: string }} touched: an input modified after the build started and before it ended, or ""
 */
function buildFingerprint(appRoot, build, {
  read = null, complete = false, outDir = DEFAULT_OUTPUT, testDirs = [], env = { ...process.env, NODE_ENV: "production" },
  during = null
} = {}) {
  const realRoot = realpathSync(appRoot);
  const digests = new Map();
  const walked = new Set();
  let touched = "";
  const hashFile = (relative, stats, origin = walked) => {
    if (digests.has(relative)) return;
    // After the start, not at it: the clock is coarse, and a file written just before the start may carry its time.
    if (during && !touched && stats.mtimeMs > during.from && stats.mtimeMs <= during.to) touched = relative;
    digests.set(relative, createHash("sha256").update(`${stats.size}\0`).update(readFileSync(path.join(realRoot, relative))).digest("hex"));
    origin?.add(relative);
  };
  const hashPath = (relative, origin = walked) => {
    let stats;
    try {
      stats = statSync(path.join(realRoot, relative));
    } catch {
      return;
    }
    if (stats.isFile()) hashFile(relative, stats, origin);
  };
  const rules = { folders: [outDir, ...testDirs].filter((folder) => folder && !outsideRoot(folder)), rootNotesLeftOut: complete };
  const fromRecord = { add: () => {} };

  digests.set(">build", sha256(build));
  digests.set(">node", sha256(process.version));
  // The files of the app.
  const tracked = complete ? gitFiles(realRoot) : null;
  if (tracked) {
    for (const file of tracked) {
      const relative = path.normalize(file);
      // A checkout Git does not see into lists as its folder.
      if (file.endsWith("/")) continue;
      let stats;
      try {
        stats = statSync(path.join(realRoot, relative));
      } catch {
        continue; // Deleted, not yet staged.
      }
      if (stats.isDirectory()) {
        if (!leftOut(relative, true, rules)) walkFiles(realRoot, relative, rules, hashFile);
      } else if (!leftOut(relative, false, rules)) {
        hashFile(relative, stats);
      }
    }
  } else {
    walkFiles(realRoot, "", rules, hashFile);
  }
  // What Vite reads besides: the .env files of its envDir, and every file of its publicDir.
  const envDir = read?.envDir ?? "";
  if (existsSync(path.join(realRoot, envDir))) {
    for (const entry of readdirSync(path.join(realRoot, envDir)).sort()) {
      if (ENV_FILE.test(entry)) hashPath(path.join(envDir, entry));
    }
  }
  const publicDir = read?.publicDir ?? "public";
  if (publicDir) walkFiles(realRoot, publicDir, { folders: [], rootNotesLeftOut: false }, hashFile);
  // The installed packages, and every file of each package linked from outside node_modules.
  hashPath(INSTALLED_PACKAGES);
  for (const folder of linkedPackages(realRoot)) {
    walkFiles(realRoot, path.relative(realRoot, folder), { folders: [], rootNotesLeftOut: false }, hashFile);
  }
  // Every file the build recorded reading, and the folder of each one outside the app.
  for (const relative of [...(read?.files || []), ...(read?.config || [])]) {
    hashPath(relative, fromRecord);
    if (!outsideRoot(relative) || relative.split(path.sep).includes("node_modules")) continue;
    const folder = path.dirname(relative);
    const holdsApp = !outsideRoot(path.relative(path.resolve(realRoot, folder), realRoot));
    walkFiles(realRoot, folder, { folders: [], rootNotesLeftOut: false }, (file, stats) => hashFile(file, stats, fromRecord),
      { shallow: holdsApp });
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
    digests.set(`$${name}`, sha256(buildEnv[name] === undefined ? "\0unset" : `=${buildEnv[name]}`));
    walked.add(`$${name}`);
  }
  const hash = createHash("sha256");
  const entries = {};
  for (const key of [...digests.keys()].sort()) {
    hash.update(`${key}\0${digests.get(key)}\n`);
    entries[key] = digests.get(key).slice(0, 16);
  }
  return { inputs: hash.digest("hex"), entries, digests, walked, touched };
}

/**
 * The first input that changed while the build ran, by its contents: one the files of the app gained, or one that
 * changed or went; a file only the rules after the build leave out (a root note of a build that recorded everything)
 * is not one. "" when none did.
 */
function changedWhileBuilding(appRoot, before, after) {
  const realRoot = realpathSync(appRoot);
  for (const key of [...after.walked].sort()) {
    if (before.digests.get(key) !== after.digests.get(key)) return key;
  }
  for (const key of [...before.walked].sort()) {
    if (after.digests.has(key) || key.startsWith("$")) continue;
    if (!existsSync(path.join(realRoot, key))) return key;
  }
  return "";
}

/** What an input's key in a fingerprint names, for a person. */
function inputName(key) {
  if (key === ">build") return "its build command";
  if (key === ">node") return "Node's version";
  if (key.startsWith("$")) return `the environment variable ${key.slice(1)}`;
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
 * What the build recorded, paths relative to appRoot, or null when it recorded no module: the files it read, the files
 * its config imported, the files it wrote, and Vite's resolved folders and env prefixes. Virtual modules and queries
 * (`?vue&type=style`) are not files.
 */
function readModules(appRoot, modulesFile) {
  if (!existsSync(modulesFile)) return null;
  // Vite names modules by their real paths.
  const root = realpathSync(appRoot);
  const relative = (file) => path.relative(root, file);
  const files = new Set();
  const config = new Set();
  const wrote = new Set();
  const facts = {};
  for (const line of readFileSync(modulesFile, "utf8").split("\n")) {
    const kind = Object.keys(RECORDED).find((name) => line.startsWith(RECORDED[name]));
    const value = kind ? line.slice(RECORDED[kind].length) : line;
    if (kind === "envPrefix") {
      facts.envPrefix = [...new Set([...(facts.envPrefix || []), ...[JSON.parse(value)].flat().map(String)])];
    } else if (kind === "outDir" || kind === "publicDir" || kind === "envDir") {
      facts[kind] = value ? relative(value) : "";
    } else if (kind === "wrote") {
      wrote.add(relative(value));
    } else {
      const file = value.split("?")[0];
      if (!path.isAbsolute(file) || !existsSync(file) || !statSync(file).isFile()) continue;
      (kind === "config" ? config : files).add(relative(file));
    }
  }
  if (files.size === 0) return null;
  return { files: [...files].sort(), config: [...config].sort(), wrote: [...wrote].sort(), ...facts };
}

/** Whether every file of the output folder is one a recorded build wrote, or a copy of its publicDir. */
function outputRecorded(appRoot, read, outDir) {
  if (!read?.wrote?.length) return false;
  const expected = new Set(read.wrote.map((file) => path.relative(outDir, file)));
  for (const file of read.publicDir ? filesUnder(path.join(appRoot, read.publicDir)) : []) expected.add(file);
  return filesUnder(path.join(appRoot, outDir)).every((file) => expected.has(file));
}

function runToCompletion(command, appRoot, environment = {}) {
  const [program, ...args] = String(command).trim().split(/\s+/u);
  const env = { ...process.env, ...environment, NODE_ENV: "production" };
  delete env[SETTINGS_VARIABLE];
  return new Promise((resolve, reject) => {
    // The build a staging or production server serves, whatever NODE_ENV the launcher was given.
    const child = spawn(program, args, { cwd: appRoot, env, stdio: ["ignore", "ignore", "inherit"] });
    child.once("error", reject);
    child.once("exit", (code, signal) => (code === 0 ? resolve() : reject(new Error(`${command} failed (${signal || `exit ${code}`}).`))));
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

// The build locks this process holds: a lock naming this process that it does not hold was left by an earlier process
// with the same id (a container's, or one that ended without giving it back).
const heldLocks = new Set();

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * Takes the tree's build lock, waiting while another live run holds it; a dead holder's lock, or one naming this
 * process that this process does not hold, is taken over. It is given back when this process exits, however it exits,
 * as a launcher stopped by a signal does.
 */
async function lockBuild(lock) {
  mkdirSync(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + BUILD_WAIT_MS;
  let reported = false;
  while (true) {
    try {
      const descriptor = openSync(lock, "wx");
      writeSync(descriptor, String(process.pid));
      closeSync(descriptor);
      heldLocks.add(lock);
      const unlock = () => {
        process.removeListener("exit", unlock);
        heldLocks.delete(lock);
        rmSync(lock, { force: true });
      };
      process.once("exit", unlock);
      return unlock;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    let holder = 0;
    try {
      holder = Number.parseInt(readFileSync(lock, "utf8"), 10);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (holder && (holder === process.pid ? !heldLocks.has(lock) : !isRunning(holder))) {
      rmSync(lock, { force: true });
      continue;
    }
    if (Date.now() > deadline) throw new Error(`Another run (process ${holder}) has been building the frontend for 10 minutes.`);
    if (!reported) console.log(`[browser-tests] Waiting for another run's frontend build (process ${holder}).`);
    reported = true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Whether the output folder holds the build of the current inputs, and, when not, why. */
function currentBuild(appRoot, build, record, testDirs) {
  const last = lastBuild(record);
  if (!last.builtAt) return { current: false, last, reason: "no earlier build of this tree is recorded" };
  if (!last.inputs) return { current: false, last, reason: "its last build was not kept for reuse" };
  const outDir = last.outDir || DEFAULT_OUTPUT;
  const output = outputDigest(appRoot, outDir);
  if (output === null) return { current: false, last, reason: `${outDir}/ changed while it was read` };
  if (last.output !== output) return { current: false, last, reason: `${outDir}/ is no longer the build recorded` };
  const { inputs, entries } = buildFingerprint(appRoot, build, { read: last.read, complete: last.complete, outDir, testDirs });
  if (last.inputs !== inputs) return { current: false, last, reason: changedInputs(last.entries, entries) };
  return { current: true, last, reason: "" };
}

/**
 * Builds the frontend with `build` unless its output folder already holds the build of the current inputs.
 * @param {{ appRoot?: string, build?: string, cacheRoot?: string, testDir?: string,
 *   run?: (command: string, appRoot: string, environment: Record<string, string>) => Promise<void> }} [options]
 *   cacheRoot: the user's cache folder, where the record of the last build lives ($XDG_CACHE_HOME, else ~/.cache);
 *   testDir: the folder of the app's specs (Playwright's testDir), whose files are no inputs.
 * @returns {Promise<{ built: boolean }>}
 */
async function buildFrontend({
  appRoot = process.cwd(), build = "npm run build", run = runToCompletion, cacheRoot = defaultCacheRoot(), testDir = ""
} = {}) {
  const started = performance.now();
  const record = recordFile(appRoot, cacheRoot);
  const testDirs = testDir ? [path.relative(appRoot, path.resolve(appRoot, testDir))] : [];
  try {
    rmSync(path.join(appRoot, EARLIER_RECORD), { force: true });
  } catch {
    // Read-only: an earlier release's record, which nothing reads.
  }
  const before = currentBuild(appRoot, build, record, testDirs);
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
    const waited = currentBuild(appRoot, build, record, testDirs);
    if (waited.current) {
      console.log(`[browser-tests] Frontend built by another run, reused (${seconds(started)}).`);
      return { built: false };
    }
    const modulesFile = path.join(appRoot, BUILD_MODULES_FILE);
    mkdirSync(path.dirname(modulesFile), { recursive: true });
    // Made empty as the build starts: its modification time is the start by the file system's own clock, which stamps
    // the inputs' times too. Every input is also read before and after the build: one whose contents changed while it
    // ran, whatever its time says (rsync -a keeps a file's old time), keeps the build from being reused.
    writeFileSync(modulesFile, "");
    const from = statSync(modulesFile).mtimeMs;
    // Every file of the app, as the build starts, to compare with what it holds after.
    const last = waited.last;
    const beforeBuild = buildFingerprint(appRoot, build, { read: last.read || null, outDir: last.outDir || DEFAULT_OUTPUT, testDirs });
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
    const afterBuild = buildFingerprint(appRoot, build, { read, complete, outDir, testDirs, during: { from, to } });
    const changed = changedWhileBuilding(appRoot, beforeBuild, afterBuild) || afterBuild.touched;
    let note = "";
    if (!read) note = "; it recorded nothing it read, so every file of the app is its input";
    else if (!complete) note = `; ${outDir}/ holds files it did not record writing, so every file of the app is its input`;
    if (changed) note += `; not kept for reuse, as ${inputName(changed)} changed while it ran`;
    if (record) {
      try {
        writeRecord(record, {
          version: RECORD_VERSION, inputs: changed ? "" : afterBuild.inputs, entries: afterBuild.entries, output, outDir,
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

export { buildFrontend };
