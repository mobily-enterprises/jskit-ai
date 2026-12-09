// The production build of the frontend that every browser-test server serves, as a staging or production server
// does: a page then loads a few bundled files instead of every source module from a development server. The build goes
// where the app server serves it from (dist/), never a folder of its own: the server tells every page which build it
// serves from dist/index.html, and a page from any other build offers a reload over the screen.
//
// The last build is reused when nothing it could read changed, and every file of dist/ is still the one it made. No
// tool can list what a build reads, so the key is everything it could read, each file by its contents; anything
// uncertain rebuilds:
//
// - every file of the Git repository that holds the app (its top level, so a file above the app counts), tracked,
//   untracked or ignored, or, without Git, every file of the app; but node_modules folders, dist/, the app's folders a
//   test run writes (test-results, playwright-report, blob-report, coverage, each Playwright outputDir), .git, the
//   record below, and the app's test scripts: *.test.* and *.spec.* scripts (js, mjs, cjs, ts, mts, cts, jsx, tsx), and
//   the scripts under a Playwright testDir from which the build bundled nothing, unless the build bundled them. A build
//   that recorded no modules has no test scripts: every file counts. A tracked file is keyed by the blob `git ls-files -s`
//   gives, unless `git status` names it;
// - the installed packages: each package manager's record of what it installed, in every node_modules from the app's
//   folder up to its npm workspace's root (or the file system's), so a package hoisted to the workspace counts; the files
//   directly in node_modules' hidden folders but its caches (.cache, .vite, .vite-temp, .vitest), where a host records a
//   package it swapped in place; every installed file the last build bundled, and every one the build's config files
//   import, following the imports of each; and every file of each package linked into one of those node_modules from
//   outside them, keyed as the repository is. A build that recorded no modules adds every
//   installed file's size and modification time;
// - the environment variables the build can be seen to read: those Vite exposes to the app (VITE_, and its envPrefix),
//   the few that change what tools build (BUILD_VARIABLES below), and each variable, or prefix, the build's config files
//   (BUILD_CONFIGS below, and the file a build command names with --config) and the files they import name, following
//   their imports into the packages linked into node_modules (process.env.APP_BASE, an upper-case string such as
//   "APP_BASE", or, ending in _, "APP_"; loadEnv(mode, root, "APP_") and envPrefix: "APP" give prefixes). When one of
//   those files reads the environment by a computed name (process.env[name], { ...process.env }, a name or prefix made
//   with ${}, the env of `const { env } = process` or of node:process, loadEnv(mode, root, "")), every variable but
//   those a shell, a terminal, npm, Playwright or this harness sets anew each run (VOLATILE_VARIABLE below). A variable
//   read only inside an installed package, not linked, is not seen unless it is one of BUILD_VARIABLES;
// - the build command, and the version of the Node it runs.
//
// So an edit to a test script reuses the build; an edit to anything else, server code included, rebuilds it. The key
// is taken again after the build: a build during which it changed, or during which a keyed file was written (an edit
// reverted before the build ended), is not kept for reuse; but for a TypeScript declaration file, which holds nothing a
// bundle holds, and which plugins write afresh on every build. What it was made from is recorded outside
// the app, in the user's cache folder ($XDG_CACHE_HOME when it is absolute, else ~/.cache, under
// jskit/browser-test-builds/, readable by the user alone), under the app folder's real path, every digest salted by
// the record: `npm ci`, which empties node_modules, keeps it. A record no run used for 30 days is removed; a cache
// folder the run may not write to costs the reuse, not the run. Two runs in one tree build one at a time, under a lock
// in the tree: the second waits, then reuses the first one's build; one that takes the lock over from a launcher killed
// outright first ends the build that launcher left running. A build that runs says why.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync,
  realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync
} from "node:fs";
import { isBuiltin } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";

// Where the record of each tree's last build lives, in the user's cache folder.
const RECORDS_FOLDER = path.join("jskit", "browser-test-builds");
// A record no run has used for this long belongs to a tree that is gone, or no longer runs its browser tests.
const RECORD_KEPT_MS = 30 * 24 * 60 * 60_000;
const RECORD_VERSION = 6;
// Where earlier releases kept the record, which `npm ci` removed with node_modules.
const EARLIER_RECORD = path.join("node_modules", ".cache", "jskit-browser-test-build.json");
// The tree's build lock: a folder of numbered generations, the highest of which is the lock (see lockBuild()).
const BUILD_LOCKS = path.join("node_modules", ".cache", "jskit-browser-test-build-lock");
const BUILD_WAIT_MS = 10 * 60_000;
// A lock whose holder this user may not signal (another user's process) is waited on this long, then reported.
const FOREIGN_WAIT_MS = 30_000;
// How long a run taking over an ended holder's lock waits for that holder's build to end once it is killed.
const ORPHAN_WAIT_MS = 10_000;
const OUTPUT = "dist";
// The file a build appends the ids of the modules it bundled to, one per line, when this variable names it
// (createJskitClientBootstrapPlugin in @jskit-ai/kernel/client/vite).
const BUILD_MODULES_VARIABLE = "JSKIT_BUILD_MODULES_FILE";
// The launcher's own settings, with this run's ports: never the build's.
const SETTINGS_VARIABLE = "JSKIT_BROWSER_TESTS";
// Set differently from one run to the next by a shell (PWD, OLDPWD, SHLVL, _), a terminal (TERM*, COLUMNS, LINES), npm
// (npm_*), Playwright (BROWSERSLIST_IGNORE_OLD_DATA, which it sets only when it compiles a file afresh, to silence a
// warning) or this harness (its settings, the free ports and the worker count a local run takes, the build's modules
// file): no input when a config reads the environment by a computed name. One a config names still counts.
const VOLATILE_VARIABLE = new RegExp("^(?:PWD|OLDPWD|SHLVL|_|COLUMNS|LINES|TERM.*|npm_.*|BROWSERSLIST_IGNORE_OLD_DATA|" +
  "JSKIT_BROWSER_TESTS.*|JSKIT_BUILD_MODULES_FILE|PLAYWRIGHT_PORT|PLAYWRIGHT_WORKERS)$", "u");
// Read by the tools a build runs, and so inputs whatever the app's own files say: NODE_ENV (production, as the build
// runs), APP_ENV (@jskit-ai/kernel's client build reads it), BABEL_ENV and Browserslist's (which browsers to build for).
const BUILD_VARIABLES = Object.freeze(["NODE_ENV", "APP_ENV", "BABEL_ENV", "BROWSERSLIST", "BROWSERSLIST_ENV", "BROWSERSLIST_CONFIG"]);
// The config files at the app's root that a build loads, besides the one its command names with --config.
const BUILD_CONFIGS = /^(?:(?:vite|postcss|tailwind|babel)\.config\.(?:js|mjs|cjs|ts|mts|cts|json)|\.babelrc(?:\..+)?|\.postcssrc(?:\..+)?)$/u;
const SCRIPT_EXTENSIONS = Object.freeze([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"]);
const SCRIPT = /\.(?:js|mjs|cjs|ts|mts|cts|jsx|tsx)$/u;
const TEST_SCRIPT = /\.(?:test|spec)\.(?:js|mjs|cjs|ts|mts|cts|jsx|tsx)$/u;
const DECLARATION = /\.d\.(?:ts|mts|cts)$/u;
// The folders of the app a test run writes, besides each Playwright project's outputDir.
const TEST_OUTPUT = Object.freeze(["test-results", "playwright-report", "blob-report", "coverage"]);
// What a file imports: from "x", import "x", import("x"), require("x").
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`]([^"'`\s]+)["'`]/gu;
// process.env.NAME, process.env["NAME"] (a template string with ${} is a computed name).
const ENV_MEMBER = /\bprocess\.env\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*(?:"([^"]+)"|'([^']+)'|`([^`$]+)`)\s*\])/gu;
// The environment read whole or by a computed name.
const ENV_COMPUTED = [
  // process.env[name], process.env[`APP_${name}`], { ...process.env }, Object.entries(process.env), const env = process.env
  /\bprocess\.env\b(?!\s*(?:\.\s*[A-Za-z_$]|\[\s*(?:"[^"]*"|'[^']*'|`[^`$]*`)\s*\]))/u,
  // process["env"], const { env } = process
  /\bprocess\s*\[\s*["'`]env["'`]\s*\]/u,
  /\{[^{}]*\benv\b[^{}]*\}\s*=\s*(?:globalThis\.)?process\b/u,
  // node:process imported or required under any name but process itself: import { env } from "node:process",
  // import * as proc from "process", require("process").env, import("node:process")
  /\bimport\s+(?!process\s+from\b)[^;'"`]*?\bfrom\s*["'`](?:node:)?process["'`]/u,
  /\bimport\s*\(\s*["'`](?:node:)?process["'`]\s*\)/u,
  /(?<!\b(?:const|let|var)\s+process\s*=\s*)\brequire\s*\(\s*["'`](?:node:)?process["'`]\s*\)/u,
  // A variable's name made with ${}: `APP_${mode}`, `${prefix}_URL`
  /`[A-Z][A-Z0-9_]*\$\{/u,
  /\}[A-Z_][A-Z0-9_]*`/u
];
// An upper-case string: a variable's name, and, ending in _, the prefix of the variables it names ("APP_").
const UPPER_CASE_STRING = /["'`]([A-Z][A-Z0-9_]*)["'`]/gu;
// loadEnv(mode, root, prefixes): its arguments, up to the call's closing parenthesis.
const LOAD_ENV = /\bloadEnv\s*\(((?:[^()]|\([^()]*\))*)\)/gu;
// Vite's envPrefix setting: a string, or an array of them.
const ENV_PREFIX = /\benvPrefix\s*:\s*(\[[^\]]*\]|["'`][^"'`]*["'`]|[^,}\n]+)/gu;
// What each package manager writes into node_modules about what it installed.
const INSTALLED_RECORDS = Object.freeze([".package-lock.json", ".modules.yaml", ".yarn-state.yml", ".yarn-integrity"]);
// Caches in node_modules, which a build rewrites: no part of an installed package.
const INSTALLED_CACHES = new Set([".cache", ".vite", ".vite-temp", ".vitest"]);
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
const realOf = (file) => {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
};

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

/** Runs git in `folder`, with no GIT_* variable of the caller's (a hook's GIT_DIR); its output, or null when it fails. */
function git(folder, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const result = spawnSync("git", ["-C", folder, ...args], { env, encoding: "buffer", maxBuffer: 1024 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : null;
}

/** The top level of the Git repository holding `folder`, or "". */
function repositoryOf(folder) {
  const top = git(folder, ["rev-parse", "--show-toplevel"]);
  return top ? realOf(top.toString("utf8").trim()) : "";
}

/** The files of a NUL-separated git listing. */
const listed = (output) => output.toString("utf8").split("\0").filter(Boolean);

/**
 * The build's key: every input (see the top of this file) by its contents, salted, and the inputs together.
 * @param {string} appRoot
 * @param {string} build
 * @param {object} options
 * @param {string} options.salt the record's own salt, which every digest starts from
 * @param {string[] | null} [options.modules] the files the build bundled, relative to appRoot (the last build's, before
 *   one): none, or null, leaves no test script out
 * @param {string[]} [options.testDirs] the Playwright config's test folders
 * @param {string[]} [options.outputDirs] the folders Playwright writes its results to
 * @param {string} [options.cacheRoot] the user's cache folder, whose record is no input
 * @param {Record<string, string | undefined>} [options.env] the launcher's environment, which the build runs with
 * @returns {{ inputs: string, entries: Record<string, string>, digests: Map<string, string>, bundledOnly: Set<string>,
 *   files: Map<string, string>, everyVariable: string }} bundledOnly: the inputs that are inputs only because the build
 *   bundled them; files: each file keyed, by its key, which a build must not see written; everyVariable: the file that
 *   reads the environment by a computed name, or ""
 */
function buildFingerprint(appRoot, build, {
  salt, modules = null, testDirs = [], outputDirs = ["test-results"], cacheRoot = "", env = process.env
}) {
  const realRoot = realpathSync(appRoot);
  const digests = new Map();
  const bundledOnly = new Set();
  const files = new Map();
  const visited = new Set();
  const salted = (content) => sha256(`${salt}\0${content}`);
  const relativeOf = (absolute) => path.relative(realRoot, absolute);
  const resolved = (file) => path.resolve(realRoot, file);
  const bundled = new Set((modules || []).map((file) => resolved(file)));
  const exceptTests = bundled.size > 0;
  // A test folder holds no input unless the build bundled a module from it; never the app's folder or one holding it.
  const testFolders = testDirs.map(resolved).map(realOf).filter((folder) => !within(folder, realRoot))
    .filter((folder) => ![...bundled].some((file) => within(folder, file)));
  const neverInputs = [OUTPUT, ...TEST_OUTPUT, ...outputDirs].map(resolved).map(realOf).filter((folder) => !within(folder, realRoot));
  if (cacheRoot && path.isAbsolute(cacheRoot)) neverInputs.push(path.join(realOf(cacheRoot), RECORDS_FOLDER));
  // The repository holding the app, or, without Git, the app's folder.
  const repositoryTop = repositoryOf(realRoot);
  const scopeTop = repositoryTop || realRoot;

  // A file's contents; a link's target, and what it links to; a folder it may not read, as such.
  const keyFile = (absolute, base = scopeTop) => {
    const key = relativeOf(absolute);
    if (digests.has(key)) return;
    files.set(key, absolute);
    let stats;
    try {
      stats = lstatSync(absolute);
    } catch (error) {
      digests.set(key, salted(error.code === "ENOENT" ? "(missing)" : `(unreadable ${error.code})`));
      return;
    }
    if (stats.isSymbolicLink()) {
      let linked = `(link) ${readlinkSync(absolute)}`;
      try {
        const target = realpathSync(absolute);
        if (statSync(target).isFile()) linked += ` ${contentsDigest(target, salt)}`;
        else if (!within(scopeTop, target)) keyTree(target);
      } catch (error) {
        linked += ` (${error.code})`;
      }
      digests.set(key, salted(linked));
      return;
    }
    if (stats.isDirectory()) {
      walk(absolute, base, (file) => keyFile(file, base));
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
  // Whether a file or folder of the tree at `base` is no input (see the top of this file).
  const leftOut = (absolute, base) => {
    const names = segments(path.relative(base, absolute));
    if (names.includes("node_modules") || names.includes(".git")) return true;
    if (neverInputs.some((folder) => within(folder, absolute))) return true;
    if (!exceptTests || bundled.has(absolute)) return false;
    if (TEST_SCRIPT.test(absolute)) return true;
    return SCRIPT.test(absolute) && testFolders.some((folder) => within(folder, absolute));
  };
  // Each file of a folder but those left out, through links to folders, no folder twice (a cycle of links), and a
  // folder it may not read keyed as such.
  function walk(root, base, onFile) {
    const seen = new Set();
    const visit = (folder) => {
      const real = realOf(folder);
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
        if (leftOut(absolute, base)) continue;
        let folderEntry = entry.isDirectory();
        if (entry.isSymbolicLink()) {
          try {
            folderEntry = statSync(absolute).isDirectory();
          } catch {
            folderEntry = false;
          }
        }
        if (folderEntry) visit(absolute);
        else onFile(absolute);
      }
    };
    visit(root);
  }
  // Every file of a tree but those left out: through Git when Git holds it, tracked, untracked and ignored.
  function keyTree(root, { repository = false } = {}) {
    const real = realOf(root);
    if (visited.has(real)) return;
    visited.add(real);
    // The app's whole repository; a linked package's own files, through its repository's Git when one holds it.
    const top = repository ? repositoryTop : repositoryOf(real);
    const scope = repository && top ? top : real;
    const tracked = top ? git(scope, ["ls-files", "-z", "-s", "-v", "--", "."]) : null;
    const changed = top ? git(scope, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."]) : null;
    const ignored = top ? git(scope, ["ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory", "--", "."]) : null;
    if (tracked === null || changed === null || ignored === null) {
      walk(scope, scope, (file) => keyFile(file, scope));
      return;
    }
    // The files git status names (changed, added, untracked) are read; a renamed one's old path follows its new one.
    const read = new Set();
    const fields = changed.toString("utf8").split("\0");
    for (let index = 0; index < fields.length; index += 1) {
      const field = fields[index];
      if (field.length < 4) continue;
      read.add(path.join(top, field.slice(3)));
      if (/[RC]/u.test(field.slice(0, 2))) index += 1;
    }
    for (const line of listed(tracked)) {
      const match = /^(\S) (\d+) ([0-9a-f]+) \d+\t(.+)$/su.exec(line);
      if (!match) continue;
      const [, tag, mode, blob, file] = match;
      const absolute = path.join(scope, file);
      if (leftOut(absolute, scope)) continue;
      // Read: a file Git holds otherwise than plainly (H): skip-worktree, assume-unchanged (a lower-case tag); a link
      // or a submodule, whose blob says nothing of what they hold.
      if (read.has(absolute) || tag !== "H" || mode === "120000" || mode === "160000") {
        read.add(absolute);
        continue;
      }
      const key = relativeOf(absolute);
      files.set(key, absolute);
      digests.set(key, salted(`(git) ${blob}`));
    }
    for (const absolute of [...read].sort()) {
      if (within(scope, absolute) && !leftOut(absolute, scope)) keyFile(absolute, scope);
    }
    for (const entry of listed(ignored)) {
      const absolute = path.join(scope, entry.replace(/\/$/u, ""));
      if (!leftOut(absolute, scope)) keyFile(absolute, scope);
    }
  }

  digests.set(">build", salted(build));
  const launcherEnv = { ...env, NODE_ENV: "production" };
  const steadyEnv = Object.fromEntries(Object.entries(launcherEnv)
    .filter(([name, value]) => value !== undefined && !VOLATILE_VARIABLE.test(name)));
  const node = spawnSync("node", ["--version"], { cwd: realRoot, env: steadyEnv, encoding: "utf8", timeout: 30_000 });
  digests.set(">node", salted(node.status === 0 ? node.stdout.trim() : `(no node: ${node.error?.code || node.status})`));
  const read = configGraph(realRoot, build);
  for (const name of Object.keys(launcherEnv).sort()) {
    const named = read.names.has(name) || [...read.prefixes].some((prefix) => name.startsWith(prefix));
    if (launcherEnv[name] !== undefined && (named || (read.everyVariable && name in steadyEnv))) {
      digests.set(`$${name}`, salted(`=${launcherEnv[name]}`));
    }
  }

  keyTree(realRoot, { repository: true });
  // The installed packages, from the app's folder up to its workspace's root, and the packages linked into them.
  for (let folder = realRoot; ; folder = path.dirname(folder)) {
    const installed = path.join(folder, "node_modules");
    if (existsSync(installed)) {
      for (const name of INSTALLED_RECORDS) {
        if (existsSync(path.join(installed, name))) keyFile(path.join(installed, name));
      }
      keyHiddenFolders(installed, (file) => keyFile(file));
      for (const linked of linkedPackages(installed)) {
        if (!within(scopeTop, linked)) keyTree(linked);
      }
      if (!exceptTests) digests.set(`${relativeOf(installed)}${path.sep}`, salted(installedFiles(installed)));
    }
    if (workspaceRoot(folder) || path.dirname(folder) === folder) break;
  }
  for (const file of read.files) keyFile(file);
  // A test script, or an installed file, the build bundled.
  for (const absolute of [...bundled].sort()) {
    const key = relativeOf(absolute);
    if (digests.has(key)) continue;
    keyFile(absolute);
    if (digests.has(key)) bundledOnly.add(key);
  }

  const hash = createHash("sha256");
  const entries = {};
  for (const key of [...digests.keys()].sort()) {
    hash.update(`${key}\0${digests.get(key)}\n`);
    entries[key] = digests.get(key).slice(0, 16);
  }
  return { inputs: hash.digest("hex"), entries, digests, bundledOnly, files, everyVariable: read.everyVariable };
}

/** Calls `onFile(file)` for each file, or link, directly in node_modules' hidden folders but its caches. */
function keyHiddenFolders(installed, onFile) {
  let entries = [];
  try {
    entries = readdirSync(installed, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.name.startsWith(".") || !entry.isDirectory() || INSTALLED_CACHES.has(entry.name)) continue;
    const folder = path.join(installed, entry.name);
    let inside = [];
    try {
      inside = readdirSync(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of inside.sort((left, right) => left.name.localeCompare(right.name))) {
      if (file.isSymbolicLink() || file.isFile()) onFile(path.join(folder, file.name));
    }
  }
}

/** Every installed file's path, size and modification time, but caches': what a build that records no modules gets. */
function installedFiles(installed) {
  const hash = createHash("sha256");
  const visit = (folder) => {
    let entries = [];
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const absolute = path.join(folder, entry.name);
      if (folder === installed && INSTALLED_CACHES.has(entry.name)) continue;
      if (entry.isDirectory()) {
        visit(absolute);
        continue;
      }
      try {
        const stats = lstatSync(absolute);
        hash.update(`${path.relative(installed, absolute)}\0${stats.size}\0${stats.mtimeMs}\n`);
      } catch {
        // Removed meanwhile.
      }
    }
  };
  visit(installed);
  return hash.digest("hex");
}

/** The config files the build loads: those at the app's root, and the one its command (or its npm script) names. */
function buildConfigFiles(realRoot, build) {
  let names = [];
  try {
    names = readdirSync(realRoot).filter((name) => BUILD_CONFIGS.test(name));
  } catch {
    // An app folder it may not list.
  }
  const commands = [build];
  const script = /^(?:npm\s+run(?:-script)?|pnpm(?:\s+run)?|yarn(?:\s+run)?)\s+(\S+)/u.exec(build.trim());
  if (script) {
    try {
      commands.push(String(JSON.parse(readFileSync(path.join(realRoot, "package.json"), "utf8")).scripts?.[script[1]] || ""));
    } catch {
      // No package.json, or none it may read.
    }
  }
  for (const command of commands) {
    for (const [, file] of command.matchAll(/(?:--config|\s-c)(?:\s+|=)["']?([^\s"';&|]+)/gu)) names.push(file);
  }
  return [...new Set(names.map((name) => path.resolve(realRoot, name)))];
}

/**
 * What the build's config files, and the files they import, show of the build's inputs (see the top of this file): the
 * environment variables they name, and the prefixes; in everyVariable, the first of them that reads the environment by
 * a computed name, relative to the app; and in files, every one of them, the installed ones included, whose own imports
 * are followed for the files they hold, not for the variables they read.
 */
function configGraph(realRoot, build) {
  const names = new Set(BUILD_VARIABLES);
  const prefixes = new Set(["VITE_"]);
  const files = new Set();
  let everyVariable = "";
  const visit = (file, inPackage = false) => {
    if (!file || files.has(file)) return;
    files.add(file);
    if (!SCRIPT.test(file) && inPackage) return;
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return;
    }
    if (inPackage) {
      for (const [, specifier] of text.matchAll(SPECIFIER)) visit(importedFile(specifier, path.dirname(file)).file, true);
      return;
    }
    const computed = () => {
      if (!everyVariable) everyVariable = path.relative(realRoot, file);
    };
    if (ENV_COMPUTED.some((pattern) => pattern.test(text))) computed();
    for (const [, member, double, single, template] of text.matchAll(ENV_MEMBER)) names.add(member || double || single || template);
    for (const [, name] of text.matchAll(UPPER_CASE_STRING)) {
      names.add(name);
      if (name.endsWith("_")) prefixes.add(name);
    }
    // Prefixes as written: strings only; an empty one, one made with ${}, or one computed, reads every variable.
    const prefixesOf = (written) => {
      const literals = [...written.matchAll(/["'`]([^"'`]*)["'`]/gu)].map(([, value]) => value);
      const onlyLiterals = written.replace(/["'`][^"'`]*["'`]/gu, "").replace(/[\s,[\]]/gu, "") === "";
      if (!onlyLiterals || literals.length === 0 || literals.some((literal) => literal === "" || literal.includes("${"))) {
        computed();
        return;
      }
      for (const literal of literals) prefixes.add(literal);
    };
    for (const [, args] of text.matchAll(LOAD_ENV)) {
      const prefix = topLevelArguments(args)[2];
      if (prefix !== undefined) prefixesOf(prefix);
    }
    for (const [, written] of text.matchAll(ENV_PREFIX)) prefixesOf(written);
    for (const [, specifier] of text.matchAll(SPECIFIER)) {
      const { file: imported, linked } = importedFile(specifier, path.dirname(file));
      visit(imported, !linked);
    }
  };
  for (const file of buildConfigFiles(realRoot, build)) visit(file);
  return { names, prefixes, files, everyVariable };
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

/**
 * The file a script imports with `specifier`, and whether it is to be read as one of the app's (relative, or in a package
 * linked into node_modules) rather than an installed package's; { file: "" } for a built-in module or one not found.
 */
function importedFile(specifier, folder) {
  const asFile = (base) => [base, ...SCRIPT_EXTENSIONS.map((extension) => `${base}${extension}`),
    ...SCRIPT_EXTENSIONS.map((extension) => path.join(base, `index${extension}`))].find((candidate) => {
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  }) || "";
  if (specifier.startsWith(".") || path.isAbsolute(specifier)) return { file: asFile(path.resolve(folder, specifier)), linked: true };
  if (specifier.startsWith("node:") || isBuiltin(specifier)) return { file: "" };
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  const subpath = parts.slice(specifier.startsWith("@") ? 2 : 1).join("/");
  for (let current = folder; ; current = path.dirname(current)) {
    const installed = path.join(current, "node_modules");
    const candidate = path.join(installed, name);
    if (existsSync(candidate)) {
      const packageRoot = realOf(candidate);
      const linked = !within(realOf(installed), packageRoot);
      let manifest = {};
      try {
        manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
      } catch {
        // No manifest: its index file, or the subpath's own.
      }
      if (subpath) {
        const exports = manifest.exports && typeof manifest.exports === "object" ? manifest.exports : {};
        const exported = entryOf({ exports: exports[`./${subpath}`] });
        return { file: asFile(path.join(packageRoot, exported || subpath)), linked };
      }
      return { file: asFile(path.join(packageRoot, entryOf(manifest) || "index")), linked };
    }
    if (path.dirname(current) === current) return { file: "" };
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
  const realInstalled = realOf(installed);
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

/**
 * The first input whose key differs between before and after the build, which either holds: but an input only bundled,
 * and a TypeScript declaration file. A declaration file holds types alone, which no bundle holds: plugins write theirs
 * afresh on every build (vue-router's typed-router.d.ts, unplugin's components.d.ts), and one written while a build ran
 * changes nothing it made. Between runs, it counts like any other file.
 */
function changedWhileBuilding(before, after) {
  const keys = [...new Set([...before.digests.keys(), ...after.digests.keys()])].sort();
  return keys.find((key) => {
    if (DECLARATION.test(key)) return false;
    const both = before.digests.has(key) && after.digests.has(key);
    if (!both && (before.bundledOnly.has(key) || after.bundledOnly.has(key))) return false;
    return before.digests.get(key) !== after.digests.get(key);
  }) || "";
}

/**
 * The first file the keys after the build hold that was written while it ran (after `from` and by `until`, by the file
 * system's own clock): an edit, even one reverted before it ended, which the build may have read. Not a file whose time
 * was set ahead (an archive's, a copy from a machine whose clock runs ahead), and not a TypeScript declaration file (see
 * changedWhileBuilding()).
 */
function writtenWhileBuilding(keys, from, until) {
  const during = (time) => time > from && time <= until;
  const files = new Map(keys.flatMap(({ files: keyed }) => [...keyed]));
  for (const [key, absolute] of [...files].sort(([left], [right]) => left.localeCompare(right))) {
    if (DECLARATION.test(key)) continue;
    let stats;
    try {
      stats = statSync(absolute);
    } catch {
      continue;
    }
    if (!stats.isDirectory() && (during(stats.mtimeMs) || during(stats.ctimeMs))) return key;
  }
  return "";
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

/** The files the build bundled, relative to appRoot: modules that are files (not virtual, no query), installed or not. */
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
    try {
      if (statSync(file).isFile()) files.add(path.relative(root, file));
    } catch {
      // Gone, or virtual.
    }
  }
  return [...files].sort();
}

// The build running now: its own process group (npm, the shell and every command of the build script), which a
// launcher stopping (a signal, its stdin's end) stops whole before it gives the lock back, so no part of it writes
// dist/ after the next run took the lock. Its group's id is in the lock's generation, so a run that takes the lock
// over from a launcher that was killed outright ends that build first.
let runningBuild = null;
let heldGeneration = "";

/** Signals every process of the group `pid` leads; whether one was left to signal. */
function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether process group `group` is still the build that started at `startedAt` (ms): a group id is reused once its
 * processes end, so it must be younger than BUILD_WAIT_MS, and, where ps can say, no process of it older than the build.
 */
function sameBuild(group, startedAt) {
  const since = (Date.now() - startedAt) / 1000;
  if (!startedAt || since < -2 || since > BUILD_WAIT_MS / 1000) return false;
  const listing = spawnSync("ps", ["-A", "-o", "pid=", "-o", "pgid=", "-o", "etime="], { encoding: "utf8", timeout: 10_000 });
  // No ps (a slim container): the build's age alone.
  if (listing.status !== 0) return true;
  return listing.stdout.split("\n").every((line) => {
    const [, pgid, elapsed] = line.trim().split(/\s+/u);
    if (Number(pgid) !== group) return true;
    // [[dd-]hh:]mm:ss
    const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/u.exec(elapsed || "");
    if (!match) return false;
    const [, days = 0, hours = 0, minutes, secondsOf] = match;
    return ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(secondsOf) <= since + 2;
  });
}

/** Waits, at most `ms`, until no process of the group `pid` leads is left. */
async function groupGone(pid, ms) {
  const deadline = Date.now() + ms;
  while (signalGroup(pid, 0) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
}

/** Stops the build running now, if any: SIGTERM to its process group, and resolves once no process of it is left. */
async function stopFrontendBuild() {
  const pid = runningBuild?.pid;
  if (!pid || !signalGroup(pid, "SIGTERM")) return;
  while (signalGroup(pid, 0)) await new Promise((resolve) => setTimeout(resolve, 50));
}

/** Writes this process's id, its build's process group and when that started into the generation of the lock it holds. */
function noteBuildGroup(group) {
  if (!heldGeneration) return;
  const draft = `${heldGeneration}.${process.pid}.${randomBytes(4).toString("hex")}.draft`;
  try {
    writeFileSync(draft, `${process.pid} ${group} ${Date.now()}`);
    renameSync(draft, heldGeneration);
  } catch {
    rmSync(draft, { force: true });
  }
}

function runToCompletion(command, appRoot, environment = {}) {
  const [program, ...args] = String(command).trim().split(/\s+/u);
  // The build a staging or production server serves, whatever NODE_ENV the launcher was given.
  const env = { ...process.env, ...environment, NODE_ENV: "production" };
  delete env[SETTINGS_VARIABLE];
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd: appRoot, env, stdio: ["ignore", "ignore", "inherit"], detached: true });
    runningBuild = child;
    if (child.pid) noteBuildGroup(child.pid);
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

/**
 * Makes `file` with `contents`, whole, unless it exists: by linking a draft to it, or, where the file system cannot link,
 * by creating it exclusively. Whether this call made it.
 */
function makeExclusively(file, contents) {
  const draft = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.draft`;
  writeFileSync(draft, contents);
  try {
    linkSync(draft, file);
    return true;
  } catch (error) {
    // Taken by another run, or the draft removed as a lower generation by the run that took a higher one.
    if (error.code === "EEXIST" || error.code === "ENOENT") return false;
    try {
      const descriptor = openSync(file, "wx");
      writeSync(descriptor, contents);
      closeSync(descriptor);
      return true;
    } catch (created) {
      if (created.code === "EEXIST") return false;
      throw created;
    }
  } finally {
    rmSync(draft, { force: true });
  }
}

// The generations this process holds: one naming this process that it does not hold was left by an earlier process
// with the same id (a container's, or one that ended without giving it back).
const heldLocks = new Set();

/**
 * Takes the tree's build lock, waiting while another live run holds it. The lock is a folder of numbered generations:
 * the highest is the lock, held while it names a live process and has not been released. A run takes the next number
 * by making it whole and exclusively, which only one run achieves; one that took a number already released, or below
 * another run's (it read the folder before that run took a higher one), gives it back and reads the folder again. A run
 * that takes over from a holder that ended first ends the build it left running (its process group, which the
 * generation names). A holder gives its own generation back by renaming it released, never removing another's, and
 * removes the lower ones. A lock whose holder this user may not signal is waited on briefly, then reported. The lock is
 * given back when this process exits, however it exits, after the build it runs is stopped.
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
      const file = path.join(folder, live.name);
      let holder = 0;
      let group = 0;
      let startedAt = 0;
      try {
        [holder, group, startedAt] = readFileSync(file, "utf8").trim().split(/\s+/u).map((value) => Number.parseInt(value, 10) || 0);
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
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
      // Its holder ended, perhaps killed outright: the build it started may still write dist/.
      if (group && signalGroup(group, 0) && sameBuild(group, startedAt) && signalGroup(group, "SIGKILL")) {
        await groupGone(group, ORPHAN_WAIT_MS);
      }
    }
    const next = top.generation + 1;
    const mine = path.join(folder, String(next));
    if (!makeExclusively(mine, String(process.pid))) continue;
    const release = () => {
      try {
        renameSync(mine, `${mine}-released`);
      } catch {
        // Removed as a lower generation by the holder of a higher one.
      }
    };
    const after = generations(folder);
    if (after.some(({ generation, released }) => generation === next && released) ||
      after.some(({ generation, draft }) => !draft && generation > next)) {
      // A number another run took and released, or one below another run's: a view of the folder that was out of date.
      rmSync(mine, { force: true });
      continue;
    }
    heldLocks.add(mine);
    heldGeneration = mine;
    for (const entry of generations(folder)) {
      if (entry.generation < next) rmSync(path.join(folder, entry.name), { force: true });
    }
    const unlock = () => {
      process.removeListener("exit", unlock);
      // An exit no stop awaited: the build it still runs ends now.
      if (runningBuild) signalGroup(runningBuild.pid, "SIGKILL");
      heldLocks.delete(mine);
      if (heldGeneration === mine) heldGeneration = "";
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
    // Made empty as the build starts: its modification time is the start by the file system's own clock.
    writeFileSync(modulesFile, "");
    const from = statSync(modulesFile).mtimeMs;
    const salt = randomBytes(16).toString("hex");
    const modulesBefore = waited.last.modules || [];
    const keyBefore = buildFingerprint(appRoot, build, { ...options, salt, modules: modulesBefore });
    let until;
    let modules;
    try {
      await run(build, appRoot, { [BUILD_MODULES_VARIABLE]: modulesFile });
      // Written as the build ends: its modification time is the end, by the same clock.
      writeFileSync(`${modulesFile}.end`, "");
      until = statSync(`${modulesFile}.end`).mtimeMs;
      modules = bundledModules(appRoot, modulesFile);
    } finally {
      rmSync(modulesFile, { force: true });
      rmSync(`${modulesFile}.end`, { force: true });
    }
    const output = outputDigest(appRoot);
    if (!output) throw new Error(`${build} made no ${path.join(OUTPUT, "index.html")}, which the app server serves.`);
    const key = buildFingerprint(appRoot, build, { ...options, salt, modules });
    // Compared as the key before was taken: the test scripts this build's modules leave out are no change.
    const keyAfter = JSON.stringify(modules) === JSON.stringify(modulesBefore) ? key
      : buildFingerprint(appRoot, build, { ...options, salt, modules: modulesBefore });
    const changed = changedWhileBuilding(keyBefore, keyAfter);
    const written = changed ? "" : writtenWhileBuilding([keyAfter, key], from, until);
    const every = key.everyVariable
      ? `; every environment variable is an input, as ${key.everyVariable} reads the environment by a computed name` : "";
    let note = every;
    if (changed) note += `; not kept for reuse, as ${inputName(changed)} changed while it ran`;
    else if (written) note += `; not kept for reuse, as ${written} was written while it ran`;
    if (record) {
      try {
        writeRecord(record, {
          version: RECORD_VERSION, salt, inputs: changed || written ? "" : key.inputs, entries: key.entries, output, modules,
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
