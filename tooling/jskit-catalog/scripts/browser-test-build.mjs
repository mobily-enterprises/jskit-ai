// The production build of the frontend that every browser-test server serves, as a staging or production server
// does: a page then loads a few bundled files instead of every source module from a development server. The build goes
// where the app server serves it from (dist/), never a folder of its own: the server tells every page which build it
// serves from dist/index.html, and a page from any other build offers a reload over the screen.
//
// The last build is reused when nothing in the app outside its test files changed, and every file of dist/ is still the
// one it made. Nothing here lists what a build reads, which no tool can do completely: the key is everything the build
// could read. Each file by its contents:
//
// - every file of the app that Git tracks, or that is untracked and not ignored (`git ls-files -s` gives a tracked
//   file's blob, and the files `git status` names as changed or untracked are read); without Git, every file of the
//   app. Never node_modules, .git, dist/, the folder Playwright writes its results to (test-results/) or the record
//   below. Its test files are left out: the files under the Playwright config's testDir (unless the build bundled a
//   module from there, as when specs sit beside the code in src/) and every *.test.*, *.spec.* and __tests__/ file;
//   a test file the last build bundled counts. So does a Git-ignored file the last build bundled (a generated module);
// - every .env* file at any depth, Git-ignored or not;
// - the installed packages: every node_modules/.package-lock.json (or another package manager's record of what it
//   installed) from the app's folder up to its npm workspace's root, or else the file system's, so a package hoisted
//   to the workspace counts; and every file of each package linked into one of those node_modules folders from outside
//   it and outside the app (npm link, file: dependencies, workspace packages), keyed as the app is, but its own
//   node_modules and .git;
// - the environment variables the build can be seen to read: those Vite exposes to the app (VITE_, and its envPrefix),
//   the few that change what tools build (BUILD_VARIABLES below), and each variable, or prefix, the Vite config and the
//   files it imports name, following
//   its imports into the packages linked into node_modules (process.env.APP_BASE, an upper-case string such as
//   "APP_BASE", or, ending in _, "APP_"; loadEnv(mode, root, "APP_") and envPrefix: "APP" give prefixes); when
//   one of those files reads the environment by a computed name (process.env[name], { ...process.env },
//   loadEnv(mode, root, "")), every variable but those a shell, a terminal, npm, Playwright or this harness sets anew
//   each run (VOLATILE_VARIABLE below). A variable read only inside an installed package, not linked, is not seen
//   unless it is one of BUILD_VARIABLES. The build runs with NODE_ENV=production;
// - the build command, and the version of the Node the build command runs.
//
// So an edit to a test reuses the build; an edit to anything else, server code included, rebuilds it. The key is taken
// again after the build: a build during which it changed is not kept for reuse, as it may hold code from before the
// change. What it was made from is recorded outside the app, in the user's cache folder ($XDG_CACHE_HOME when it is
// absolute, else ~/.cache, under jskit/browser-test-builds/, readable by the user alone), under the app folder's real
// path, every digest salted by the record: `npm ci`, which empties node_modules, keeps it. A record no run used for 30
// days is removed; a cache folder the run may not write to costs the reuse, not the run. Two runs in one tree build
// one at a time, under a lock in the tree: the second waits, then reuses the first one's build. A build that runs says
// why: no build of this tree was recorded, dist/ is no longer the build recorded, or the first input that changed.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync,
  realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync
} from "node:fs";
import { isBuiltin } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";

// Where the record of each tree's last build lives, in the user's cache folder.
const RECORDS_FOLDER = path.join("jskit", "browser-test-builds");
// A record no run has used for this long belongs to a tree that is gone, or no longer runs its browser tests.
const RECORD_KEPT_MS = 30 * 24 * 60 * 60_000;
const RECORD_VERSION = 5;
// Where earlier releases kept the record, which `npm ci` removed with node_modules.
const EARLIER_RECORD = path.join("node_modules", ".cache", "jskit-browser-test-build.json");
// The tree's build lock: a folder of numbered generations, the highest of which is the lock (see lockBuild()).
const BUILD_LOCKS = path.join("node_modules", ".cache", "jskit-browser-test-build-lock");
const BUILD_WAIT_MS = 10 * 60_000;
// A lock whose holder this user may not signal (another user's process) is waited on this long, then reported.
const FOREIGN_WAIT_MS = 30_000;
const OUTPUT = "dist";
// The file a build appends the ids of the modules it bundled to, one per line, when this variable names it
// (createJskitClientBootstrapPlugin in @jskit-ai/kernel/client/vite).
const BUILD_MODULES_VARIABLE = "JSKIT_BUILD_MODULES_FILE";
// The launcher's own settings, with this run's ports: never the build's.
const SETTINGS_VARIABLE = "JSKIT_BROWSER_TESTS";
// Set differently from one run to the next by a shell (PWD, OLDPWD, SHLVL, _), a terminal (TERM*, COLUMNS, LINES), npm
// (npm_*), Playwright (BROWSERSLIST_IGNORE_OLD_DATA, which it sets only when it compiles a file afresh, to silence a
// warning) or this harness (its settings, the free ports and the worker count a local run takes, the build's modules
// file): never build inputs.
const VOLATILE_VARIABLE = new RegExp("^(?:PWD|OLDPWD|SHLVL|_|COLUMNS|LINES|TERM.*|npm_.*|BROWSERSLIST_IGNORE_OLD_DATA|" +
  "JSKIT_BROWSER_TESTS.*|JSKIT_BUILD_MODULES_FILE|PLAYWRIGHT_PORT|PLAYWRIGHT_WORKERS)$", "u");
// Read by the tools a build runs, and so inputs whatever the app's own files say: NODE_ENV (production, as the build
// runs), APP_ENV (@jskit-ai/kernel's client build reads it), BABEL_ENV and Browserslist's (which browsers to build for).
const BUILD_VARIABLES = Object.freeze(["NODE_ENV", "APP_ENV", "BABEL_ENV", "BROWSERSLIST", "BROWSERSLIST_ENV", "BROWSERSLIST_CONFIG"]);
const VITE_CONFIGS = Object.freeze(["vite.config.js", "vite.config.mjs", "vite.config.cjs", "vite.config.ts", "vite.config.mts",
  "vite.config.cts"]);
const SCRIPT_EXTENSIONS = Object.freeze([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"]);
// What a file imports: from "x", import "x", import("x"), require("x").
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`]([^"'`\s]+)["'`]/gu;
// process.env.NAME, process.env["NAME"].
const ENV_MEMBER = /\bprocess\.env\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*["'`]([^"'`]+)["'`]\s*\])/gu;
// process.env read whole or by a computed name: process.env[name], { ...process.env }, Object.entries(process.env).
const ENV_COMPUTED = /\bprocess\.env\b(?!\s*(?:\.\s*[A-Za-z_$]|\[\s*["'`][^"'`]*["'`]\s*\]))/u;
// An upper-case string: a variable's name, and, ending in _, the prefix of the variables it names ("APP_").
const UPPER_CASE_STRING = /["'`]([A-Z][A-Z0-9_]*)["'`]/gu;
// loadEnv(mode, root, prefixes): its arguments, up to the call's closing parenthesis.
const LOAD_ENV = /\bloadEnv\s*\(((?:[^()]|\([^()]*\))*)\)/gu;
// Vite's envPrefix setting: a string, or an array of them.
const ENV_PREFIX = /\benvPrefix\s*:\s*(\[[^\]]*\]|["'`][^"'`]*["'`]|[^,}\n]+)/gu;
// What each package manager writes into node_modules about what it installed.
const INSTALLED_RECORDS = Object.freeze([".package-lock.json", ".modules.yaml", ".yarn-state.yml", ".yarn-integrity"]);
const TEST_FILE = /(?:^|[/\\])__tests__(?:[/\\]|$)|\.(?:test|spec)\.[^/\\]+$/u;
const ENV_FILE = /^\.env/u;
const OWN_FOLDERS = new Set(["node_modules", ".git"]);
const CHUNK_BYTES = 1024 * 1024;

const seconds = (since) => `${((performance.now() - since) / 1000).toFixed(1)}s`;
const sha256 = (content) => createHash("sha256").update(content).digest("hex");
const twoDigits = (value) => String(value).padStart(2, "0");
const localTime = (time) => {
  const date = new Date(time);
  return `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())} ` +
    `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}:${twoDigits(date.getSeconds())}`;
};
const within = (folder, file) => file === folder || file.startsWith(`${folder}${path.sep}`);
const segments = (relative) => relative.split(/[/\\]/u);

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

/** A regular file's contents, hashed a chunk at a time from `salt`, so a large file is never held whole. */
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
 * Every file of dist/, its path and contents, hashed; "" when its index.html, which the app server serves, is missing,
 * and null when it changed while it was read (another run's build replacing it).
 */
function outputDigest(appRoot) {
  const output = path.join(appRoot, OUTPUT);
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

/** Runs git in `folder`; its output, or null when it fails (no Git, or not a work tree). */
function git(folder, args) {
  const result = spawnSync("git", ["-C", folder, ...args], { encoding: "buffer", maxBuffer: 512 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : null;
}

/** The work tree `folder` belongs to, when Git tracks it and does not ignore it; else "". */
function workTree(folder) {
  const top = git(folder, ["rev-parse", "--show-toplevel"]);
  if (!top) return "";
  // A folder its work tree ignores (an app copied into a repository's ignored folder) has nothing Git lists.
  if (spawnSync("git", ["-C", folder, "check-ignore", "-q", "."]).status === 0) return "";
  try {
    return realpathSync(top.toString("utf8").trim());
  } catch {
    return "";
  }
}

/**
 * The build's key: every input (see the top of this file) by its contents, salted, and the inputs together.
 * @param {string} appRoot
 * @param {string} build
 * @param {object} options
 * @param {string} options.salt the record's own salt, which every digest starts from
 * @param {string[]} [options.modules] the files the build bundled, relative to appRoot (the last build's, before one)
 * @param {string[]} [options.testDirs] the Playwright config's test folders, relative to appRoot or absolute
 * @param {string[]} [options.outputDirs] the folders Playwright writes its results to
 * @param {string} [options.cacheRoot] the user's cache folder, whose record is no input
 * @param {Record<string, string | undefined>} [options.env] the launcher's environment, which the build runs with
 * @returns {{ inputs: string, entries: Record<string, string>, digests: Map<string, string>, bundledOnly: Set<string>,
 *   testFolders: string[], everyVariable: string }} bundledOnly: the inputs that are inputs only because the build bundled
 *   them; testFolders: the test folders left out; everyVariable: the file that reads the environment by a computed
 *   name, which makes every variable an input, or ""
 */
function buildFingerprint(appRoot, build, {
  salt, modules = [], testDirs = [], outputDirs = ["test-results"], cacheRoot = "", env = process.env
}) {
  const realRoot = realpathSync(appRoot);
  const digests = new Map();
  const bundledOnly = new Set();
  const visited = new Set();
  const trees = new Map();
  const workTreeOf = (folder) => {
    if (!trees.has(folder)) trees.set(folder, workTree(folder));
    return trees.get(folder);
  };
  const salted = (content) => sha256(`${salt}\0${content}`);
  const relativeOf = (absolute) => path.relative(realRoot, absolute);
  const resolved = (folder) => path.resolve(realRoot, folder);
  const realOf = (folder) => {
    try {
      return realpathSync(folder);
    } catch {
      return folder;
    }
  };
  const bundled = new Set(modules.map((file) => path.normalize(file)));
  // A test folder holds no input unless the build bundled a module from it; never the app's folder or one holding it.
  const testFolders = testDirs.map(resolved).map(realOf).filter((folder) => !within(folder, realRoot))
    .filter((folder) => ![...bundled].some((file) => within(folder, resolved(file))));
  const neverInputs = [OUTPUT, ...outputDirs].map(resolved).map(realOf).filter((folder) => !within(folder, realRoot));
  if (cacheRoot && path.isAbsolute(cacheRoot)) neverInputs.push(path.join(realOf(cacheRoot), RECORDS_FOLDER));

  // A file's contents; a link's target, and what it links to outside the trees keyed; a folder it may not read, as such.
  const keyFile = (absolute) => {
    const key = relativeOf(absolute);
    if (digests.has(key)) return;
    let stats;
    try {
      stats = lstatSync(absolute);
    } catch (error) {
      digests.set(key, salted(error.code === "ENOENT" ? "(missing)" : `(unreadable ${error.code})`));
      return;
    }
    if (stats.isSymbolicLink()) {
      // Where it links, and what: a file's contents, or a folder outside the app keyed as a tree of its own.
      let linked = `(link) ${readlinkSync(absolute)}`;
      try {
        const target = realpathSync(absolute);
        if (statSync(target).isFile()) linked += ` ${contentsDigest(target, salt)}`;
        else if (!within(realRoot, target)) keyTree(target);
      } catch (error) {
        linked += ` (${error.code})`;
      }
      digests.set(key, salted(linked));
      return;
    }
    if (stats.isDirectory()) {
      // A Git repository of its own inside the tree, which its tree's Git lists as one entry.
      keyTree(absolute);
      return;
    }
    if (!stats.isFile()) {
      digests.set(key, salted("(not a file)"));
      return;
    }
    try {
      digests.set(key, contentsDigest(absolute, salt));
    } catch (error) {
      digests.set(key, salted(`(unreadable ${error.code})`));
    }
  };
  // Whether a file or folder of the tree at `root` is no input: what the build never reads, and test files.
  const leftOut = (absolute, root) => {
    const inTree = path.relative(root, absolute);
    if (segments(inTree).some((name) => OWN_FOLDERS.has(name))) return true;
    if (neverInputs.some((folder) => within(folder, absolute))) return true;
    if (root === realRoot && testFolders.some((folder) => within(folder, absolute))) return true;
    return TEST_FILE.test(inTree);
  };
  // Every file of a tree but those left out: the files Git lists, or, without Git, every file.
  function keyTree(root) {
    let real;
    try {
      real = realpathSync(root);
    } catch {
      return;
    }
    if (visited.has(real)) return;
    visited.add(real);
    const top = workTreeOf(real);
    if (!top) {
      walk(real, { follow: true, onFile: (absolute) => keyFile(absolute), skip: (absolute) => leftOut(absolute, real) });
      return;
    }
    const prefix = path.relative(top, real);
    const listed = git(real, ["ls-files", "-z", "-s", "-v", "--", "."]);
    const changed = git(real, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."]);
    if (listed === null || changed === null) {
      digests.set(`${relativeOf(real)}${path.sep}`, salted("(git failed)"));
      return;
    }
    // The files git status names (changed, added, untracked) are read; a renamed one's old path follows its new one.
    const read = new Set();
    const fields = changed.toString("utf8").split("\0");
    for (let index = 0; index < fields.length; index += 1) {
      const field = fields[index];
      if (field.length < 4) continue;
      const status = field.slice(0, 2);
      read.add(path.join(top, field.slice(3)));
      if (/[RC]/u.test(status)) index += 1;
    }
    for (const line of listed.toString("utf8").split("\0")) {
      const match = /^(\S) (\d+) ([0-9a-f]+) \d+\t(.+)$/su.exec(line);
      if (!match) continue;
      const [, tag, mode, blob, file] = match;
      const absolute = path.join(real, file);
      if (leftOut(absolute, real)) continue;
      // Read: a file Git is told not to check (skip-worktree, S; assume-unchanged, a lower-case tag) or holds otherwise
      // than plainly (H), and a link or a submodule, whose blob says nothing of what they hold.
      if (read.has(absolute) || tag !== "H" || mode === "120000" || mode === "160000") {
        read.add(absolute);
        continue;
      }
      digests.set(relativeOf(absolute), salted(`(git) ${blob}`));
    }
    for (const absolute of [...read].sort()) {
      if (within(path.join(top, prefix), absolute) && !leftOut(absolute, real)) keyFile(absolute);
    }
  }
  // Every .env* file of the app, Git-ignored or not, through its own folders only.
  const keyEnvFiles = () => walk(realRoot, {
    follow: false,
    onFile: (absolute) => {
      if (ENV_FILE.test(path.basename(absolute))) keyFile(absolute);
    },
    skip: (absolute) => OWN_FOLDERS.has(path.basename(absolute))
  });
  // A walk of a folder: each file but those `skip` names, each folder it may not read keyed as such, through links to
  // folders when `follow` is set, and no folder twice (a cycle of links).
  function walk(root, { follow, onFile, skip }) {
    const seen = new Set();
    const visit = (folder) => {
      let real;
      try {
        real = realpathSync(folder);
      } catch {
        return;
      }
      if (seen.has(real)) return;
      seen.add(real);
      let entries;
      try {
        entries = readdirSync(folder, { withFileTypes: true });
      } catch (error) {
        digests.set(`${relativeOf(folder)}${path.sep}`, salted(`(unreadable ${error.code})`));
        return;
      }
      for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
        const absolute = path.join(folder, entry.name);
        if (skip(absolute)) continue;
        let folderEntry = entry.isDirectory();
        if (entry.isSymbolicLink()) {
          try {
            folderEntry = statSync(absolute).isDirectory();
          } catch {
            folderEntry = false;
          }
          if (folderEntry && !follow) continue;
        }
        if (folderEntry) visit(absolute);
        else onFile(absolute);
      }
    };
    visit(root);
  }

  digests.set(">build", salted(build));
  // The build's environment: the launcher's, as the build gets it, with NODE_ENV=production.
  const buildEnv = { ...env, NODE_ENV: "production" };
  for (const name of Object.keys(buildEnv)) {
    if (VOLATILE_VARIABLE.test(name) || buildEnv[name] === undefined) delete buildEnv[name];
  }
  const node = spawnSync("node", ["--version"], { cwd: realRoot, env: buildEnv, encoding: "utf8", timeout: 30_000 });
  digests.set(">node", salted(node.status === 0 ? node.stdout.trim() : `(no node: ${node.error?.code || node.status})`));
  const read = environmentRead(realRoot);
  const counts = (name) => read.everyVariable || read.names.has(name) || [...read.prefixes].some((prefix) => name.startsWith(prefix));
  for (const name of Object.keys(buildEnv).sort()) {
    if (counts(name)) digests.set(`$${name}`, salted(`=${buildEnv[name]}`));
  }

  keyTree(realRoot);
  if (workTreeOf(realRoot)) keyEnvFiles();
  // The installed packages, from the app's folder up to its workspace's root, and the packages linked into them.
  for (let folder = realRoot; ; folder = path.dirname(folder)) {
    const installed = path.join(folder, "node_modules");
    for (const name of INSTALLED_RECORDS) {
      if (existsSync(path.join(installed, name))) keyFile(path.join(installed, name));
    }
    for (const linked of linkedPackages(installed)) {
      if (!within(realRoot, linked)) keyTree(linked);
    }
    if (workspaceRoot(folder) || path.dirname(folder) === folder) break;
  }
  // A test file or a Git-ignored file the build bundled.
  for (const file of [...bundled].sort()) {
    const absolute = resolved(file);
    const key = relativeOf(absolute);
    if (digests.has(key) || segments(key).includes("node_modules")) continue;
    keyFile(absolute);
    if (digests.has(key)) bundledOnly.add(key);
  }

  const hash = createHash("sha256");
  const entries = {};
  for (const key of [...digests.keys()].sort()) {
    hash.update(`${key}\0${digests.get(key)}\n`);
    entries[key] = digests.get(key).slice(0, 16);
  }
  return { inputs: hash.digest("hex"), entries, digests, bundledOnly, testFolders, everyVariable: read.everyVariable };
}

/**
 * The environment variables the build can be seen to read (see the top of this file): names and prefixes, or, in
 * everyVariable, the file that reads the environment by a computed name, relative to the app.
 */
function environmentRead(realRoot) {
  const names = new Set(BUILD_VARIABLES);
  const prefixes = new Set(["VITE_"]);
  let everyVariable = "";
  const seen = new Set();
  const visit = (file) => {
    if (!file || seen.has(file)) return;
    seen.add(file);
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return;
    }
    if (!everyVariable && ENV_COMPUTED.test(text)) everyVariable = path.relative(realRoot, file);
    for (const [, member, quoted] of text.matchAll(ENV_MEMBER)) names.add(member || quoted);
    for (const [, name] of text.matchAll(UPPER_CASE_STRING)) {
      names.add(name);
      if (name.endsWith("_")) prefixes.add(name);
    }
    // Prefixes as written: strings only; an empty one, or one computed, reads every variable.
    const prefixesOf = (written) => {
      const literals = [...written.matchAll(/["'`]([^"'`]*)["'`]/gu)].map(([, value]) => value);
      const onlyLiterals = written.replace(/["'`][^"'`]*["'`]/gu, "").replace(/[\s,[\]]/gu, "") === "";
      if (!onlyLiterals || literals.length === 0 || literals.includes("")) {
        if (!everyVariable) everyVariable = path.relative(realRoot, file);
        return;
      }
      for (const literal of literals) prefixes.add(literal);
    };
    for (const [, args] of text.matchAll(LOAD_ENV)) {
      const prefix = topLevelArguments(args)[2];
      if (prefix !== undefined) prefixesOf(prefix);
    }
    for (const [, written] of text.matchAll(ENV_PREFIX)) prefixesOf(written);
    for (const [, specifier] of text.matchAll(SPECIFIER)) visit(importedFile(specifier, path.dirname(file)));
  };
  for (const name of VITE_CONFIGS) visit(path.join(realRoot, name));
  return { names, prefixes, everyVariable };
}

/** A call's arguments as written, split at its top-level commas. */
function topLevelArguments(text) {
  const parts = [];
  let depth = 0;
  let quote = "";
  let current = "";
  for (const character of text) {
    if (quote) {
      if (character === quote) quote = "";
    } else if ("\"'`".includes(character)) {
      quote = character;
    } else if ("([{".includes(character)) {
      depth += 1;
    } else if (")]}".includes(character)) {
      depth -= 1;
    } else if (character === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += character;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** The file a script imports with `specifier`: a relative one, or one of a package linked into node_modules; else "". */
function importedFile(specifier, folder) {
  const asFile = (base) => [base, ...SCRIPT_EXTENSIONS.map((extension) => `${base}${extension}`),
    ...SCRIPT_EXTENSIONS.map((extension) => path.join(base, `index${extension}`))].find((candidate) => {
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  }) || "";
  if (specifier.startsWith(".") || path.isAbsolute(specifier)) return asFile(path.resolve(folder, specifier));
  if (specifier.startsWith("node:") || isBuiltin(specifier)) return "";
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  const subpath = parts.slice(specifier.startsWith("@") ? 2 : 1).join("/");
  for (let current = folder; ; current = path.dirname(current)) {
    const installed = path.join(current, "node_modules");
    const candidate = path.join(installed, name);
    if (existsSync(candidate)) {
      let packageRoot;
      try {
        packageRoot = realpathSync(candidate);
        // An installed package is not read: only one linked from outside node_modules.
        if (within(realpathSync(installed), packageRoot)) return "";
      } catch {
        return "";
      }
      if (subpath) return asFile(path.join(packageRoot, subpath));
      let manifest = {};
      try {
        manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
      } catch {
        // No manifest: its index file.
      }
      return asFile(path.join(packageRoot, entryOf(manifest) || "index"));
    }
    if (path.dirname(current) === current) return "";
  }
}

/** A package manifest's entry: its exports' ".", import or default, else module, else main. */
function entryOf(manifest) {
  const pick = (value) => {
    if (typeof value === "string") return value;
    if (!value || typeof value !== "object") return "";
    for (const key of [".", "import", "node", "default", "require"]) {
      const found = pick(value[key]);
      if (found) return found;
    }
    return "";
  };
  return pick(manifest.exports) || manifest.module || manifest.main || "";
}

/** Whether `folder` is an npm (or Yarn) workspace's root: its package.json names workspaces. */
function workspaceRoot(folder) {
  try {
    return Boolean(JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8")).workspaces);
  } catch {
    return false;
  }
}

/** The packages linked into a node_modules folder from outside it, each one's real folder. */
function linkedPackages(installed) {
  const folders = [];
  let realInstalled;
  try {
    realInstalled = realpathSync(installed);
  } catch {
    return folders;
  }
  const look = (folder) => {
    let entries = [];
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = path.join(folder, entry.name);
      if (entry.name.startsWith("@") && entry.isDirectory()) look(absolute);
      else if (entry.isSymbolicLink()) {
        try {
          const real = realpathSync(absolute);
          if (!within(realInstalled, real) && statSync(real).isDirectory()) folders.push(real);
        } catch {
          // A link to nothing: npm reinstalls it, and nothing reads it meanwhile.
        }
      }
    }
  };
  look(installed);
  return folders.sort();
}

/** The first input whose key differs between before and after the build: one either holds, but an input only bundled. */
function changedWhileBuilding(before, after) {
  const keys = [...new Set([...before.digests.keys(), ...after.digests.keys()])].sort();
  return keys.find((key) => {
    const both = before.digests.has(key) && after.digests.has(key);
    if (!both && (before.bundledOnly.has(key) || after.bundledOnly.has(key))) return false;
    return before.digests.get(key) !== after.digests.get(key);
  }) || "";
}

/** What an input's key in a fingerprint names, for a person. */
function inputName(key) {
  if (key === ">build") return "its build command";
  if (key === ">node") return "the version of its Node";
  if (key.startsWith("$")) return `the environment variable ${key.slice(1)}`;
  if (key.endsWith(path.sep)) return `the folder ${key}`;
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

/** The files the build bundled, relative to appRoot: modules that are files (not virtual, no query), outside node_modules. */
function bundledModules(appRoot, modulesFile) {
  let text = "";
  try {
    text = readFileSync(modulesFile, "utf8");
  } catch {
    return [];
  }
  const root = realpathSync(appRoot);
  const files = new Set();
  for (const id of text.split("\n")) {
    const file = id.split("?")[0];
    if (!path.isAbsolute(file)) continue;
    const relative = path.relative(root, file);
    if (segments(relative).includes("node_modules")) continue;
    try {
      if (statSync(file).isFile()) files.add(relative);
    } catch {
      // Gone, or virtual.
    }
  }
  return [...files].sort();
}

// The build running now: its own process group (npm, the shell and every command of the build script), which a
// launcher stopping (a signal, its stdin's end) stops whole before it gives the lock back, so no part of it writes
// dist/ after the next run took the lock.
let runningBuild = null;

/** Signals every process of the group `pid` leads; whether one was left to signal. */
function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Stops the build running now, if any: SIGTERM to its process group, and resolves once no process of it is left. */
async function stopFrontendBuild() {
  const pid = runningBuild?.pid;
  if (!pid || !signalGroup(pid, "SIGTERM")) return;
  while (signalGroup(pid, 0)) await new Promise((resolve) => setTimeout(resolve, 50));
}

function runToCompletion(command, appRoot, environment = {}) {
  const [program, ...args] = String(command).trim().split(/\s+/u);
  // The build a staging or production server serves, whatever NODE_ENV the launcher was given.
  const env = { ...process.env, ...environment, NODE_ENV: "production" };
  delete env[SETTINGS_VARIABLE];
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd: appRoot, env, stdio: ["ignore", "ignore", "inherit"], detached: true });
    runningBuild = child;
    child.once("error", (error) => {
      runningBuild = null;
      reject(error);
    });
    child.once("exit", (code, signal) => {
      // What the group still runs (a command the script started in the background) ends with it.
      signalGroup(child.pid, "SIGKILL");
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

/** The lock folder's generations: each entry's number, and whether it was released or is a draft. */
function generations(folder) {
  const found = [];
  let names = [];
  try {
    names = readdirSync(folder);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (const name of names) {
    const match = /^(\d+)(-released|\..+\.draft)?$/u.exec(name);
    if (match) found.push({ name, generation: Number(match[1]), released: match[2] === "-released", draft: Boolean(match[2]) && match[2] !== "-released" });
  }
  return found;
}

// The generations this process holds: one naming this process that it does not hold was left by an earlier process
// with the same id (a container's, or one that ended without giving it back).
const heldLocks = new Set();

/**
 * Takes the tree's build lock, waiting while another live run holds it. The lock is a folder of numbered generations:
 * the highest is the lock, held while it names a live process and has not been released. A run takes the next number
 * by linking a file it wrote whole to it, which only one run achieves; one that took a number below another run's (it
 * read the folder before that run took a higher one) gives it back and reads the folder again. A holder gives its own
 * generation back by renaming it released, never removing another's, and removes the lower ones. A lock whose holder
 * this user may not signal is waited on briefly, then reported. The lock is given back when this process exits, however
 * it exits, after the build it runs is stopped.
 */
async function lockBuild(folder) {
  const started = Date.now();
  let reported = false;
  while (true) {
    mkdirSync(folder, { recursive: true });
    const found = generations(folder).filter(({ draft }) => !draft);
    const top = found.reduce((highest, entry) => (entry.generation > highest.generation ? entry : highest), { generation: -1 });
    const live = found.find(({ generation, released }) => generation === top.generation && !released);
    if (live) {
      let holder = 0;
      try {
        holder = Number.parseInt(readFileSync(path.join(folder, live.name), "utf8"), 10) || 0;
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      const file = path.join(folder, live.name);
      const state = holder === process.pid ? heldLocks.has(file) : processState(holder);
      if (state) {
        if (state === "foreign" && Date.now() - started > FOREIGN_WAIT_MS) {
          throw new Error(`Process ${holder}, which this user may not signal, holds the frontend build's lock (${file}). ` +
            "Remove that file when no build runs there.");
        }
        if (Date.now() - started > BUILD_WAIT_MS) throw new Error(`Another run (process ${holder}) has been building the frontend for 10 minutes.`);
        if (!reported) console.log(`[browser-tests] Waiting for another run's frontend build (process ${holder}).`);
        reported = true;
        await new Promise((resolve) => setTimeout(resolve, 200));
        continue;
      }
    }
    const next = top.generation + 1;
    const mine = path.join(folder, String(next));
    const draft = `${mine}.${process.pid}.${randomBytes(4).toString("hex")}.draft`;
    writeFileSync(draft, String(process.pid));
    let taken = true;
    try {
      linkSync(draft, mine);
    } catch (error) {
      // Taken by another run, or the draft removed as a lower generation by the run that took a higher one.
      if (error.code !== "EEXIST" && error.code !== "ENOENT") throw error;
      taken = false;
    } finally {
      rmSync(draft, { force: true });
    }
    if (!taken) continue;
    const release = () => {
      try {
        renameSync(mine, `${mine}-released`);
      } catch {
        // Removed as a lower generation by the holder of a higher one.
      }
    };
    if (generations(folder).some(({ generation, draft: drafted }) => !drafted && generation > next)) {
      release();
      continue;
    }
    heldLocks.add(mine);
    for (const entry of generations(folder)) {
      if (entry.generation < next) rmSync(path.join(folder, entry.name), { force: true });
    }
    const unlock = () => {
      process.removeListener("exit", unlock);
      // An exit no stop awaited: the build it still runs ends now.
      if (runningBuild) signalGroup(runningBuild.pid, "SIGKILL");
      heldLocks.delete(mine);
      release();
    };
    process.once("exit", unlock);
    return unlock;
  }
}

/** Whether dist/ holds the build of the current inputs, and, when not, why. */
function currentBuild(appRoot, build, record, options) {
  const last = lastBuild(record);
  if (!last.builtAt) return { current: false, last, reason: "no earlier build of this tree is recorded" };
  if (!last.inputs) return { current: false, last, reason: "its last build was not kept for reuse" };
  const output = outputDigest(appRoot);
  if (output === null) return { current: false, last, reason: `${OUTPUT}/ changed while it was read` };
  if (last.output !== output) return { current: false, last, reason: `${OUTPUT}/ is no longer the build recorded` };
  const { inputs, entries } = buildFingerprint(appRoot, build, { ...options, salt: last.salt, modules: last.modules });
  if (last.inputs !== inputs) return { current: false, last, reason: changedInputs(last.entries, entries) };
  return { current: true, last, reason: "" };
}

/**
 * Builds the frontend with `build` unless dist/ already holds the build of the current inputs.
 * @param {object} [options]
 * @param {string} [options.appRoot]
 * @param {string} [options.build]
 * @param {(command: string, appRoot: string, environment: Record<string, string>) => Promise<void>} [options.run]
 * @param {string} [options.cacheRoot] the user's cache folder, where the record of the last build lives
 * @param {string[]} [options.testDirs] the Playwright config's test folders (each project's testDir)
 * @param {string[]} [options.outputDirs] the folders Playwright writes its results to
 * @returns {Promise<{ built: boolean }>}
 */
async function buildFrontend({
  appRoot = process.cwd(), build = "npm run build", run = runToCompletion, cacheRoot = defaultCacheRoot(), testDirs = [],
  outputDirs = ["test-results"]
} = {}) {
  const started = performance.now();
  const record = recordFile(appRoot, cacheRoot);
  const options = { testDirs, outputDirs, cacheRoot };
  try {
    rmSync(path.join(appRoot, EARLIER_RECORD), { force: true });
  } catch {
    // Read-only: an earlier release's record, which nothing reads.
  }
  const before = currentBuild(appRoot, build, record, options);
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
  const unlock = await lockBuild(path.join(appRoot, BUILD_LOCKS));
  try {
    // The run that held the lock may have just built these inputs.
    const waited = currentBuild(appRoot, build, record, options);
    if (waited.current) {
      console.log(`[browser-tests] Frontend built by another run, reused (${seconds(started)}).`);
      return { built: false };
    }
    const modulesFile = path.join(appRoot, "node_modules", ".cache", `jskit-browser-test-build-modules-${process.pid}.txt`);
    mkdirSync(path.dirname(modulesFile), { recursive: true });
    writeFileSync(modulesFile, "");
    const salt = randomBytes(16).toString("hex");
    const modulesBefore = waited.last.modules || [];
    const keyBefore = buildFingerprint(appRoot, build, { ...options, salt, modules: modulesBefore });
    await run(build, appRoot, { [BUILD_MODULES_VARIABLE]: modulesFile });
    const modules = bundledModules(appRoot, modulesFile);
    rmSync(modulesFile, { force: true });
    const output = outputDigest(appRoot);
    if (!output) throw new Error(`${build} made no ${path.join(OUTPUT, "index.html")}, which the app server serves.`);
    const key = buildFingerprint(appRoot, build, { ...options, salt, modules });
    // Compared as the key before was taken: a test folder it now holds a module of is no change made while it ran.
    const sameFolders = key.testFolders.join("\0") === keyBefore.testFolders.join("\0");
    const changed = changedWhileBuilding(keyBefore, sameFolders ? key : buildFingerprint(appRoot, build, {
      ...options, salt, modules: modulesBefore
    }));
    const every = key.everyVariable
      ? `; every environment variable is an input, as ${key.everyVariable} reads the environment by a computed name` : "";
    const note = `${every}${changed ? `; not kept for reuse, as ${inputName(changed)} changed while it ran` : ""}`;
    if (record) {
      try {
        writeRecord(record, {
          version: RECORD_VERSION, salt, inputs: changed ? "" : key.inputs, entries: key.entries, output, modules,
          builtAt: Date.now()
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
