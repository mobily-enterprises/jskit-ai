import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

// The release's packages and their versions: discovering the manifests a
// repository owns, ordering them for publication, and moving every pin on a
// released package to its new version.
const DEPENDENCY_FIELDS = Object.freeze([
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies"
]);
async function fileExists(absolutePath) {
  try {
    await stat(absolutePath);
    return true;
  } catch {
    return false;
  }
}

async function readJsonFile(absolutePath) {
  return JSON.parse(await readFile(absolutePath, "utf8"));
}

function serializeJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function toPosixPath(value) {
  return String(value || "").split(path.sep).join("/");
}

// Values written as an exact version or a ^/~ range follow released versions,
// keeping their prefix. Protocol specs (file:, workspace:, git, ...) and other
// ranges are left alone.
function followVersion(declared, version) {
  const match = /^([~^]?)\d+\.\d+\.\d+$/u.exec(String(declared || ""));
  return match ? `${match[1]}${version}` : null;
}

// The version a release gives a package at `version`: its next patch, or, with `newLine` (the release breaks the
// package's consumers), the first version of its next line, which a `^` range of the current one excludes: 0.y.z
// becomes 0.(y+1).0 and x.y.z (x >= 1) becomes (x+1).0.0.
function nextVersion(version, { newLine = false } = {}) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(String(version || "").trim());
  if (!match) {
    throw new Error(`Package versions must use x.y.z: ${version}`);
  }
  const [major, minor, patch] = match.slice(1).map(Number);
  if (!newLine) return `${major}.${minor}.${patch + 1}`;
  return major === 0 ? `0.${minor + 1}.0` : `${major + 1}.0.0`;
}

// Orders two x.y.z versions: negative when `left` is older, positive when newer, 0 when equal.
function compareVersions(left, right) {
  const a = left.split(".").map(part => parseInt(part, 10));
  const b = right.split(".").map(part => parseInt(part, 10));
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] - b[index];
  return 0;
}

// The folders a workspace or jskitRelease.manifests pattern can name, as jskit-catalog's project-manifests.mjs finds an
// app's modules, so the pin, jskit update and jskit check read one module set: every folder holding a package.json,
// relative to the root, never inside one of these folders or a dot folder.
const SKIPPED_DIRECTORY_NAMES = new Set([".git", ".cache", ".next", ".nuxt", ".output", ".turbo", "build", "coverage", "dist",
  "node_modules", "tmp"]);

async function packageFolders(root, directory = root, found = []) {
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || SKIPPED_DIRECTORY_NAMES.has(entry.name) || entry.name.startsWith(".")) continue;
    const child = path.join(directory, entry.name);
    if (existsSync(path.join(child, "package.json"))) found.push(toPosixPath(path.relative(root, child)));
    await packageFolders(root, child, found);
  }
  return found;
}

function workspacePatterns(rootJson) {
  return (Array.isArray(rootJson.workspaces) ? rootJson.workspaces : rootJson.workspaces?.packages || []).map(String);
}

// A workspace pattern as a matcher of folders relative to the root: * is one path segment, ** any number of them.
function globMatcher(pattern) {
  const source = String(pattern).replace(/^\.\//u, "").replace(/\/$/u, "");
  const expression = source.split(/(\*\*\/?|\*|\?)/u).map(part => part === "**/" ? "(?:.*/)?" : part === "**" ? ".*"
    : part === "*" ? "[^/]*" : part === "?" ? "[^/]" : part.replace(/[.+^${}()|[\]\\]/gu, "\\$&")).join("");
  return new RegExp(`^${expression}$`, "u");
}

// Whether a folder (relative to the root) is one the patterns name: an include matches it and no `!` exclusion does.
function patternsMatcher(patterns) {
  const includes = patterns.filter(pattern => !pattern.startsWith("!")).map(globMatcher);
  const excludes = patterns.filter(pattern => pattern.startsWith("!")).map(pattern => globMatcher(pattern.slice(1)));
  return folder => includes.some(matcher => matcher.test(folder)) && !excludes.some(matcher => matcher.test(folder));
}

// The folders one jskitRelease.manifests entry names: the folder itself, or each package folder its `*` pattern matches.
const namedFolders = (entry, folders) => {
  const folder = String(entry).replace(/^\.\//u, "").replace(/\/$/u, "");
  return /[*?]/u.test(folder) ? folders.filter(each => globMatcher(folder).test(each)) : [folder];
};

// A root's `jskitRelease.manifests`: package folders (or `*` patterns) a repository owns and composes itself (into
// another app, say) rather than declaring as npm workspaces. Each folder it names is one of the repository's manifests,
// beside its workspaces. Returns its entries the workspaces already cover (each folder they name is a workspace),
// which are redundant, in the repository's order; a folder it names that holds no package.json is refused.
async function redundantReleaseManifests(repoRoot, rootJson) {
  const entries = rootJson.jskitRelease?.manifests;
  if (entries === undefined) return [];
  if (!Array.isArray(entries) || !entries.every(entry => typeof entry === "string" && entry.trim() !== "")) {
    throw new Error(`package.json jskitRelease.manifests must be a list of module folders; it is ${JSON.stringify(entries)}.`);
  }
  const root = path.resolve(repoRoot);
  const isWorkspace = patternsMatcher(workspacePatterns(rootJson));
  let folders = null;
  const redundant = [];
  const missing = [];
  for (const entry of entries.filter(value => !value.startsWith("!"))) {
    const folder = String(entry).replace(/^\.\//u, "").replace(/\/$/u, "");
    if (!/[*?]/u.test(folder) && path.resolve(root, folder) === root) {
      throw new Error(`package.json jskitRelease.manifests names ${entry}, which is the repository's root, not a module: the ` +
        "root is always read as the root. Remove the entry.");
    }
    if (!/[*?]/u.test(folder) && !existsSync(path.join(root, folder, "package.json"))) {
      missing.push(folder);
      continue;
    }
    if (/[*?]/u.test(folder)) folders ||= await packageFolders(root);
    const named = namedFolders(entry, folders || []);
    if (named.length > 0 && named.every(isWorkspace)) redundant.push(entry);
  }
  if (missing.length > 0) {
    throw new Error(`package.json jskitRelease.manifests names ${missing.join(", ")}, which holds no package.json: each folder ` +
      "it names is one of the repository's modules, whose @jskit-ai/* entries npm run jskit:update and the pin rewrite and " +
      "jskit check checks. Remove the entry, or restore the module's package.json.");
  }
  return redundant;
}

function formatRedundantReleaseManifests(entries) {
  return `package.json jskitRelease.manifests names ${entries.join(", ")}, which the root's workspaces already name: ` +
    "remove those entries; the workspaces find each module.";
}

// Every manifest the repository owns, the module set jskit-catalog's appManifests reads in an app: the root, its
// workspaces (with their ! exclusions), its declared `jskitRelease.manifests` (each a folder holding a package.json:
// redundantReleaseManifests) and `file:` dependency directories inside the repository (followed transitively).
async function discoverManifests(repoRoot) {
  const root = path.resolve(repoRoot);
  const rootJson = await readJsonFile(path.join(root, "package.json"));
  await redundantReleaseManifests(root, rootJson);
  const declared = Array.isArray(rootJson.jskitRelease?.manifests) ? rootJson.jskitRelease.manifests : [];
  const folders = await packageFolders(root);
  const queue = [root, ...folders.filter(patternsMatcher(workspacePatterns(rootJson))).sort()
    .map(folder => path.join(root, folder))];
  for (const entry of declared.filter(value => !String(value).startsWith("!"))) {
    queue.push(...namedFolders(entry, folders).sort().map(folder => path.join(root, folder)));
  }
  const seen = new Set();
  const manifests = [];
  while (queue.length > 0) {
    const dir = queue.shift();
    const packageJsonPath = path.join(dir, "package.json");
    if (seen.has(dir) || !(await fileExists(packageJsonPath))) continue;
    seen.add(dir);
    const packageJson = await readJsonFile(packageJsonPath);
    manifests.push({ dir, packageJsonPath, packageJson });
    for (const field of DEPENDENCY_FIELDS) {
      for (const spec of Object.values(packageJson[field] || {})) {
        if (!String(spec).startsWith("file:")) continue;
        const target = path.resolve(dir, String(spec).slice("file:".length));
        if (target === root || target.startsWith(`${root}${path.sep}`)) queue.push(target);
      }
    }
  }
  return manifests;
}

async function discoverReleasePackages(repoRoot) {
  const records = [];
  for (const manifest of await discoverManifests(repoRoot)) {
    const name = String(manifest.packageJson.name || "").trim();
    if (!name || manifest.packageJson.private === true) continue;
    if (records.some(record => record.name === name)) throw new Error(`${name} is declared by more than one package directory.`);
    records.push({ name, ...manifest });
  }
  const localNames = new Set(records.map(record => record.name));
  for (const record of records) record.localDependencies = collectPublishDependencies(record.packageJson, localNames);
  return records.sort((left, right) => left.name.localeCompare(right.name));
}

// The local path a dependency spec names, as npm reads it: after file:, link: or portal:, or a bare path (./, ../,
// /, ~/ or a drive letter); null for a registry, git, alias or workspace spec.
function localDependencyPath(spec) {
  const value = String(spec || "").trim();
  const protocol = /^(?:file|link|portal):/u.exec(value);
  if (protocol) return value.slice(protocol[0].length);
  return /^(?:\.|~[/\\]|[/\\]|[a-zA-Z]:)/u.test(value) ? value : null;
}

// npm publishes a manifest's dependency specs as written, so a local path outside the repository (a temporary
// file:/tmp/... pin, say) would reach every installer, where it names a directory they lack. A relative path inside
// the repository (a vendored package the release also publishes) is the repository's own; an absolute or home path
// names this machine wherever it points.
function assertNoOutsidePathDependencies(records, repoRoot) {
  const root = path.resolve(repoRoot);
  const problems = [];
  for (const record of records) {
    for (const field of DEPENDENCY_FIELDS) {
      for (const [dependencyName, spec] of Object.entries(record.packageJson[field] || {})) {
        const localPath = localDependencyPath(spec);
        if (localPath === null) continue;
        if (/^(?:[/\\~]|[a-zA-Z]:)/u.test(localPath)) {
          problems.push(`${record.name}: ${field}.${dependencyName} is ${spec}, an absolute path on this machine`);
          continue;
        }
        const target = path.resolve(record.dir, localPath);
        if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
          problems.push(`${record.name}: ${field}.${dependencyName} is ${spec}, a path outside the repository`);
        }
      }
    }
  }
  if (problems.length > 0) {
    throw new Error("Publishable packages depend on local paths that npm would publish as written:\n- " +
      `${problems.join("\n- ")}\nDepend on a released version (or a path inside the repository) before preparing or publishing.`);
  }
}

async function releaseConfig(repoRoot) {
  const config = (await readJsonFile(path.join(repoRoot, "package.json"))).jskitRelease || {};
  // A command and its arguments, run without a shell: anything else is refused before a release or pin changes a file.
  const afterPin = config.afterPin ?? [];
  if (!Array.isArray(afterPin) || (Object.hasOwn(config, "afterPin") && afterPin.length === 0)
    || !afterPin.every(part => typeof part === "string" && part.trim() !== "")) {
    throw new Error("package.json jskitRelease.afterPin must be a command and its arguments, a non-empty array of " +
      `non-empty strings run without a shell; it is ${JSON.stringify(config.afterPin)}.`);
  }
  return {
    prepare: String(config.prepare || ""),
    nestedManifests: Array.isArray(config.nestedManifests) ? config.nestedManifests.map(String) : [],
    afterPin: [...afterPin]
  };
}

function collectPublishDependencies(packageJson, localNames) {
  const dependencies = new Set();
  for (const field of DEPENDENCY_FIELDS) {
    for (const dependencyName of Object.keys(packageJson?.[field] || {})) {
      if (localNames.has(dependencyName)) {
        dependencies.add(dependencyName);
      }
    }
  }
  return dependencies;
}

function currentVersionMap(records) {
  return new Map(records.map((record) => {
    const version = String(record.packageJson.version || "").trim();
    if (!/^(\d+)\.(\d+)\.(\d+)$/u.test(version)) {
      throw new Error(`${record.name} must use an exact x.y.z version.`);
    }
    return [record.name, version];
  }));
}

function updatePackageDependencyVersions(packageJson, versions, changes = []) {
  let changed = false;
  for (const field of DEPENDENCY_FIELDS) {
    const dependencies = packageJson?.[field];
    if (!dependencies || typeof dependencies !== "object") {
      continue;
    }
    for (const dependencyName of Object.keys(dependencies)) {
      const declared = dependencies[dependencyName];
      const next = versions.has(dependencyName) ? followVersion(declared, versions.get(dependencyName)) : null;
      if (next === null || declared === next) {
        continue;
      }
      dependencies[dependencyName] = next;
      changes.push(`${field}.${dependencyName} ${declared} -> ${next}`);
      changed = true;
    }
  }

  return changed;
}

async function collectPatternPackageJsonPaths(packageRoot, nestedManifests = ["patterns", "examples"]) {
  const results = [];
  const directories = [];
  for (const name of nestedManifests) {
    const directory = path.join(packageRoot, name);
    if (await fileExists(directory)) directories.push(directory);
  }
  while (directories.length > 0) {
    const directory = directories.pop();
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory() && entry.name !== "node_modules") {
        directories.push(entryPath);
      } else if (entry.isFile() && entry.name === "package.json") {
        results.push(entryPath);
      }
    }
  }
  return results.sort();
}

function updatePatternPackageJsonContents(contents, versions) {
  const packageJson = JSON.parse(contents);
  const changed = updatePackageDependencyVersions(packageJson, versions);
  return { changed, contents: serializeJson(packageJson) };
}

async function prepareManifests(records, versions, repoRoot, config) {
  const changed = new Set();
  for (const record of records) {
    const dependenciesChanged = updatePackageDependencyVersions(record.packageJson, versions);
    const versionChanged = record.packageJson.version !== versions.get(record.name);
    record.packageJson.version = versions.get(record.name);
    if (dependenciesChanged || versionChanged) {
      await writeFile(record.packageJsonPath, serializeJson(record.packageJson), "utf8");
      changed.add(record.packageJsonPath);
    }
    for (const file of versionFilePaths(record)) {
      const json = await readJsonFile(file);
      if (json.version === record.packageJson.version) continue;
      json.version = record.packageJson.version;
      await writeFile(file, serializeJson(json), "utf8");
      changed.add(file);
    }
    for (const patternPath of await collectPatternPackageJsonPaths(record.dir, config.nestedManifests)) {
      const update = updatePatternPackageJsonContents(await readFile(patternPath, "utf8"), versions);
      if (update.changed) {
        await writeFile(patternPath, update.contents, "utf8");
        changed.add(patternPath);
      }
    }
  }
  const rootPackageJsonPath = path.join(repoRoot, "package.json");
  const rootPackageJson = await readJsonFile(rootPackageJsonPath);
  if (updatePackageDependencyVersions(rootPackageJson, versions)) {
    await writeFile(rootPackageJsonPath, serializeJson(rootPackageJson), "utf8");
    changed.add(rootPackageJsonPath);
  }
  return changed;
}

function versionFilePaths(record) {
  const files = record.packageJson.jskitRelease?.versionFiles || [];
  return files.map(file => path.join(record.dir, String(file)));
}

function topologicalPublishOrder(records) {
  const names = new Set(records.map((record) => record.name));
  const inDegree = new Map([...names].map((name) => [name, 0]));
  const consumers = new Map([...names].map((name) => [name, new Set()]));

  for (const record of records) {
    for (const dependencyName of record.localDependencies) {
      if (!names.has(dependencyName)) {
        continue;
      }
      consumers.get(dependencyName).add(record.name);
      inDegree.set(record.name, inDegree.get(record.name) + 1);
    }
  }

  const queue = [...inDegree]
    .filter(([, degree]) => degree === 0)
    .map(([name]) => name)
    .sort();
  const ordered = [];
  while (queue.length > 0) {
    const name = queue.shift();
    ordered.push(name);
    for (const consumer of [...consumers.get(name)].sort()) {
      const degree = inDegree.get(consumer) - 1;
      inDegree.set(consumer, degree);
      if (degree === 0) {
        queue.push(consumer);
        queue.sort();
      }
    }
  }

  if (ordered.length !== records.length) {
    const cycleMembers = [...inDegree]
      .filter(([, degree]) => degree > 0)
      .map(([name]) => name)
      .sort();
    throw new Error(`Package dependencies must be acyclic: ${cycleMembers.join(", ")}`);
  }
  return ordered;
}

function collectVersionMismatches(packageJson, versions, source) {
  const mismatches = [];
  for (const field of DEPENDENCY_FIELDS) {
    for (const [dependencyName, declaredVersion] of Object.entries(packageJson?.[field] || {})) {
      const expected = versions.has(dependencyName) ? followVersion(declaredVersion, versions.get(dependencyName)) : null;
      if (expected !== null && declaredVersion !== expected) {
        mismatches.push(`${source}#${field}.${dependencyName} is ${declaredVersion}; expected ${expected}`);
      }
    }
  }
  return mismatches;
}

async function validateReleaseState(records, repoRoot) {
  const config = await releaseConfig(repoRoot);
  const versions = currentVersionMap(records);
  const mismatches = [];
  for (const record of records) {
    mismatches.push(...collectVersionMismatches(record.packageJson, versions, record.name));
    for (const file of versionFilePaths(record)) {
      const { version } = await readJsonFile(file);
      if (version !== record.packageJson.version) {
        mismatches.push(`${toPosixPath(path.relative(repoRoot, file))} has version ${version}; expected ${record.packageJson.version}`);
      }
    }
    for (const patternPath of await collectPatternPackageJsonPaths(record.dir, config.nestedManifests)) {
      const contents = await readFile(patternPath, "utf8");
      if (updatePatternPackageJsonContents(contents, versions).changed) {
        mismatches.push(`${toPosixPath(path.relative(repoRoot, patternPath))} has stale package versions`);
      }
    }
  }

  const rootPackageJson = await readJsonFile(path.join(repoRoot, "package.json"));
  mismatches.push(...collectVersionMismatches(rootPackageJson, versions, "package.json"));
  if (mismatches.length > 0) {
    throw new Error(`Release source is not coordinated:\n- ${mismatches.join("\n- ")}`);
  }
  return versions;
}

export {
  DEPENDENCY_FIELDS,
  assertNoOutsidePathDependencies,
  collectPatternPackageJsonPaths,
  collectPublishDependencies,
  collectVersionMismatches,
  compareVersions,
  currentVersionMap,
  discoverManifests,
  discoverReleasePackages,
  fileExists,
  formatRedundantReleaseManifests,
  nextVersion,
  prepareManifests,
  readJsonFile,
  redundantReleaseManifests,
  releaseConfig,
  serializeJson,
  toPosixPath,
  topologicalPublishOrder,
  updatePackageDependencyVersions,
  updatePatternPackageJsonContents,
  validateReleaseState
};
