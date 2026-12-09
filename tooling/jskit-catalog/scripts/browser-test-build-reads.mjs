// Loaded into every Node process of a browser run's frontend build (`--import` in NODE_OPTIONS, browser-test-build.mjs):
// notes each file the process reads and each folder it lists through node:fs, and appends them, as the process exits,
// to the file JSKIT_BUILD_MODULES_FILE names: a file's path alone on its line, a folder's after `listed:`. A plugin reads
// such files without making them modules, so Vite's own record of what it bundled lacks them: a style sheet's @import
// or Sass partial (Vite loads a partial for sass-embedded's compiler through node:fs), a small asset a style sheet names
// in url(), which Vite inlines, a settings or locale file, inside the app or outside it (../design-system/tokens.css).
// Rolldown reads modules itself, outside node:fs, and the JSKIT plugin records those; a native tool that reads files
// itself is not seen here. Left out: npm's own process, whose reads (its settings, the log folder it prunes on every
// run) build nothing; installed packages (any path through a node_modules folder, which Node's CommonJS loader reads
// through node:fs too), which the lockfile keys; and the system's /proc, /sys and /dev, which are no files.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const recordFile = String(process.env.JSKIT_BUILD_MODULES_FILE || "").trim();
const NPM = isNpm(process.argv[1]);
const NOT_NOTED = /(?:^|[/\\])node_modules(?:[/\\]|$)|^\/(?:proc|sys|dev)(?:\/|$)/u;
const noted = (absolute) => !NOT_NOTED.test(absolute);

/** Whether `script`, the process's main script, is npm's (or npx's), which a bin folder links to. */
function isNpm(script) {
  try {
    return /[/\\]npm[/\\]bin[/\\]np[mx]-cli\.js$/u.test(fs.realpathSync(String(script || "")));
  } catch {
    return false;
  }
}

/** The absolute path `target` names, or "" for a file descriptor or anything else that names no path. */
function pathOf(target) {
  try {
    if (typeof target === "string") return path.resolve(target);
    if (target instanceof URL) return target.protocol === "file:" ? fileURLToPath(target) : "";
    if (Buffer.isBuffer(target)) return path.resolve(target.toString());
  } catch {
    // Not a path.
  }
  return "";
}

/** Whether open()'s flags read: no flags, an "r" string, or numeric flags that are not write-only. */
function reads(flags) {
  if (flags === undefined || flags === null) return true;
  if (typeof flags === "string") return flags.startsWith("r");
  return typeof flags === "number" && (flags & 3) !== fs.constants.O_WRONLY;
}

if (recordFile && !NPM) {
  const files = new Set();
  const folders = new Set();
  const observe = (owner, name, onCall) => {
    const original = owner[name];
    if (typeof original !== "function") return;
    owner[name] = function observed(...args) {
      try {
        onCall(...args);
      } catch {
        // Noting a read never changes the read.
      }
      return original.apply(this, args);
    };
  };
  const file = (target) => {
    const absolute = pathOf(target);
    if (absolute && noted(absolute)) files.add(absolute);
  };
  const opened = (target, flags) => {
    if (reads(flags)) file(target);
  };
  const folder = (target) => {
    const absolute = pathOf(target);
    if (absolute && noted(absolute)) folders.add(absolute);
  };
  for (const [owner, name] of [[fs, "readFileSync"], [fs, "readFile"], [fs.promises, "readFile"], [fs, "createReadStream"]]) {
    observe(owner, name, file);
  }
  for (const [owner, name] of [[fs, "openSync"], [fs, "open"], [fs.promises, "open"]]) observe(owner, name, opened);
  for (const [owner, name] of [[fs, "readdirSync"], [fs, "readdir"], [fs.promises, "readdir"], [fs, "opendirSync"],
    [fs, "opendir"], [fs.promises, "opendir"]]) {
    observe(owner, name, folder);
  }
  // ES modules that imported node:fs's functions by name see the observed ones.
  syncBuiltinESMExports();
  process.once("exit", () => {
    const lines = [...files, ...[...folders].map((absolute) => `listed:${absolute}`)];
    if (lines.length === 0) return;
    try {
      fs.appendFileSync(recordFile, `${lines.join("\n")}\n`);
    } catch {
      // Nowhere to note them: the build's own writes fail the same way.
    }
  });
}
