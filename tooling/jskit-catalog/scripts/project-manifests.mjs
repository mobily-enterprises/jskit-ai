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

// A root's jskitRelease.manifests, the hand list of module folders the update and the pin read before they found an
// app's modules from its npm workspaces alone. Read for one release more, so that no module an app listed there is
// silently left out: a folder it names that the root's workspaces do not (a literal entry the workspaces do not match,
// or a folder holding a package.json that a `*` entry matches) is refused, and an entry the workspaces cover is
// redundant. Returns those entries, in the app's order; a later release stops reading the field.
async function redundantReleaseManifests(projectRoot, rootManifest) {
  const entries = rootManifest.value?.jskitRelease?.manifests;
  if (entries === undefined) return [];
  if (!Array.isArray(entries) || !entries.every((entry) => typeof entry === "string" && entry.trim() !== "")) {
    throw new Error(`package.json jskitRelease.manifests must be a list of folders; it is ${JSON.stringify(entries)}.`);
  }
  const root = path.resolve(projectRoot);
  const matchesWorkspace = createWorkspaceMatcher(rootManifest.value.workspaces);
  const folders = (await collectNestedPackageJsonPaths(root)).map((file) => toPosixPath(path.relative(root, path.dirname(file))));
  const uncovered = new Set();
  const included = entries.filter((entry) => !entry.startsWith("!"));
  for (const entry of included) {
    const pattern = toPosixPath(entry).replace(/^\.\//u, "").replace(/\/$/u, "");
    const named = /[*?]/u.test(pattern) ? folders.filter((folder) => globToRegExp(pattern).test(folder)) : [pattern];
    for (const folder of named) if (!matchesWorkspace(folder)) uncovered.add(folder);
  }
  if (uncovered.size > 0) {
    throw new Error(`package.json jskitRelease.manifests names ${[...uncovered].sort().join(", ")}, which the root's workspaces do ` +
      "not: an app's JSKIT modules are its npm workspaces, and npm run jskit:update and the pin rewrite the @jskit-ai/* " +
      "entries of the root and of those modules only. To keep a module, add each to the root's workspaces (and run npm " +
      "install); then remove jskitRelease.manifests.");
  }
  return included;
}

function formatRedundantReleaseManifests(entries) {
  return `package.json jskitRelease.manifests is redundant: the root's workspaces already name ${entries.join(", ")}. ` +
    "Remove it; a later JSKIT release stops reading it.";
}

function serializePackageJson(value, originalContents = "") {
  const indentMatch = /\n([ \t]+)"/u.exec(String(originalContents || ""));
  const indentation = indentMatch?.[1] || "  ";
  return `${JSON.stringify(value, null, indentation)}\n`;
}

export { discoverProjectManifests, formatRedundantReleaseManifests, readJsonRecord, redundantReleaseManifests, serializePackageJson };
