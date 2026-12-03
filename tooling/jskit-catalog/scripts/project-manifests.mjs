import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileExists, toPosixPath } from "./files.mjs";

// A JSKIT project's manifests: its root package.json and every workspace
// package.json it declares, read as records that keep their original text.
const SKIPPED_DIRECTORY_NAMES = new Set([
  ".git",
  ".cache",
  ".next",
  ".nuxt",
  ".output",
  ".turbo",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "tmp"
]);
const DEPENDENCY_FIELDS = Object.freeze(["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]);

function normalizeWorkspacePatterns(value) {
  if (Array.isArray(value)) {
    return value;
  }
  if (value && typeof value === "object" && Array.isArray(value.packages)) {
    return value.packages;
  }
  return [];
}

function globToRegExp(pattern = "") {
  const source = toPosixPath(pattern).replace(/^\.\//u, "").replace(/\/$/u, "");
  let expression = "^";

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === "*") {
      if (source[index + 1] === "*") {
        index += 1;
        if (source[index + 1] === "/") {
          index += 1;
          expression += "(?:.*/)?";
        } else {
          expression += ".*";
        }
      } else {
        expression += "[^/]*";
      }
      continue;
    }
    if (character === "?") {
      expression += "[^/]";
      continue;
    }
    expression += /[.+^${}()|[\]\\]/u.test(character) ? `\\${character}` : character;
  }

  return new RegExp(`${expression}$`, "u");
}

function createWorkspaceMatcher(workspaces) {
  const patterns = normalizeWorkspacePatterns(workspaces)
    .map((entry) => String(entry || "").trim())
    .filter(Boolean);
  const includes = patterns
    .filter((entry) => !entry.startsWith("!"))
    .map(globToRegExp);
  const excludes = patterns
    .filter((entry) => entry.startsWith("!"))
    .map((entry) => globToRegExp(entry.slice(1)));

  return function matchesWorkspace(relativeDirectory = "") {
    const normalized = toPosixPath(relativeDirectory).replace(/^\.\//u, "").replace(/\/$/u, "");
    return includes.some((matcher) => matcher.test(normalized)) &&
      !excludes.some((matcher) => matcher.test(normalized));
  };
}

async function readJsonRecord(absolutePath) {
  const contents = await readFile(absolutePath, "utf8");
  let value;
  try {
    value = JSON.parse(contents);
  } catch (error) {
    throw new Error(`${absolutePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${absolutePath} must contain a JSON object.`);
  }
  return { absolutePath, contents, value };
}

async function collectNestedPackageJsonPaths(directory, results = []) {
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || SKIPPED_DIRECTORY_NAMES.has(entry.name) || entry.name.startsWith(".")) {
      continue;
    }
    const childDirectory = path.join(directory, entry.name);
    const manifestPath = path.join(childDirectory, "package.json");
    if (await fileExists(manifestPath)) {
      results.push(manifestPath);
    }
    await collectNestedPackageJsonPaths(childDirectory, results);
  }
  return results;
}

async function discoverProjectManifests(projectRoot, additionalManifests = []) {
  const root = path.resolve(projectRoot);
  const rootManifestPath = path.join(root, "package.json");
  if (!(await fileExists(rootManifestPath))) {
    throw new Error(`JSKIT project root has no package.json: ${root}`);
  }
  const rootManifest = await readJsonRecord(rootManifestPath);
  const matchesWorkspace = createWorkspaceMatcher(rootManifest.value.workspaces);
  const nestedPaths = await collectNestedPackageJsonPaths(root);
  const workspacePaths = nestedPaths
    .filter((manifestPath) => matchesWorkspace(path.relative(root, path.dirname(manifestPath))))
    .sort((left, right) => left.localeCompare(right));
  const manifests = [rootManifest];
  for (const manifestPath of new Set([...workspacePaths, ...additionalManifests.map((file) => path.resolve(root, file))])) {
    if (manifestPath === rootManifestPath) continue;
    manifests.push(await readJsonRecord(manifestPath));
  }
  return Object.freeze(manifests);
}

// A root's jskitRelease.manifests: the module folders an app composes itself (into another app, say) rather than
// installing as npm workspaces, each a folder or a `*` pattern. An app's modules are its workspaces and these folders:
// the update and the pin rewrite the JSKIT entries of all of them, and the check checks all of them, a composed module
// as a separately composed manifest, without an entry in the root's lockfile. Returns `composed`, the package.json of
// each folder it names that no workspace pattern matches, and `redundant`, its entries the workspaces already cover
// (each folder they name is a workspace), in the app's order. A folder it names that holds no package.json is refused.
async function readReleaseManifests(projectRoot, rootManifest) {
  const entries = rootManifest.value?.jskitRelease?.manifests;
  if (entries === undefined) return Object.freeze({ composed: Object.freeze([]), redundant: Object.freeze([]) });
  if (!Array.isArray(entries) || !entries.every((entry) => typeof entry === "string" && entry.trim() !== "")) {
    throw new Error(`package.json jskitRelease.manifests must be a list of module folders; it is ${JSON.stringify(entries)}.`);
  }
  const root = path.resolve(projectRoot);
  const matchesWorkspace = createWorkspaceMatcher(rootManifest.value.workspaces);
  let folders = null;
  const composed = new Set();
  const redundant = [];
  const missing = [];
  for (const entry of entries.filter((value) => !value.startsWith("!"))) {
    const pattern = toPosixPath(entry).replace(/^\.\//u, "").replace(/\/$/u, "");
    if (!/[*?]/u.test(pattern) && path.resolve(root, pattern) === root) {
      throw new Error(`package.json jskitRelease.manifests names ${entry}, which is the app's root, not a module: the root ` +
        "is always read as the root. Remove the entry.");
    }
    let named;
    if (/[*?]/u.test(pattern)) {
      folders ||= (await collectNestedPackageJsonPaths(root)).map((file) => toPosixPath(path.relative(root, path.dirname(file))));
      named = folders.filter((folder) => globToRegExp(pattern).test(folder));
    } else if (await fileExists(path.join(root, pattern, "package.json"))) {
      named = [pattern];
    } else {
      missing.push(pattern);
      continue;
    }
    if (named.length > 0 && named.every((folder) => matchesWorkspace(folder))) redundant.push(entry);
    for (const folder of named) if (!matchesWorkspace(folder)) composed.add(path.join(root, folder, "package.json"));
  }
  if (missing.length > 0) {
    throw new Error(`package.json jskitRelease.manifests names ${missing.join(", ")}, which holds no package.json: each folder ` +
      "it names is one of the app's modules, whose @jskit-ai/* entries npm run jskit:update and the pin rewrite and jskit " +
      "check checks. Remove the entry, or restore the module's package.json.");
  }
  return Object.freeze({ composed: Object.freeze([...composed].sort()), redundant: Object.freeze(redundant) });
}

// The modules an app installs through `file:` dependencies inside it, followed from module to module, beside the given
// manifests (records): each one's package.json path, sorted. A `file:` outside the app, or one naming no folder with a
// package.json (a tarball, say), names none.
async function linkedManifests(projectRoot, records) {
  const root = path.resolve(projectRoot);
  const seen = new Set(records.map(({ absolutePath }) => absolutePath));
  const queue = [...records];
  const linked = [];
  while (queue.length > 0) {
    const { absolutePath, value } = queue.shift();
    for (const field of DEPENDENCY_FIELDS) {
      for (const spec of Object.values(value?.[field] || {})) {
        if (!String(spec).startsWith("file:")) continue;
        const folder = path.resolve(path.dirname(absolutePath), String(spec).slice("file:".length));
        const file = path.join(folder, "package.json");
        if (!folder.startsWith(`${root}${path.sep}`) || seen.has(file) || !(await fileExists(file))) continue;
        seen.add(file);
        linked.push(file);
        queue.push(await readJsonRecord(file));
      }
    }
  }
  return Object.freeze(linked.sort());
}

function formatRedundantReleaseManifests(entries) {
  return `package.json jskitRelease.manifests names ${entries.join(", ")}, which the root's workspaces already name: ` +
    "remove those entries; the workspaces find each module.";
}

function serializePackageJson(value, originalContents = "") {
  const indentMatch = /\n([ \t]+)"/u.exec(String(originalContents || ""));
  const indentation = indentMatch?.[1] || "  ";
  return `${JSON.stringify(value, null, indentation)}\n`;
}

export {
  discoverProjectManifests, formatRedundantReleaseManifests, linkedManifests, readJsonRecord, readReleaseManifests, serializePackageJson
};
