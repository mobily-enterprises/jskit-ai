import { spawn } from "node:child_process";
import { readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { capacitorMigrationSteps, checkCapacitor, formatCapacitorFinding } from "./capacitor.mjs";
import { fileExists, toPosixPath } from "./files.mjs";
import { readOptionalFile, restoreProjectFiles, runNpmInstall, writeManifestUpdates } from "./project-install.mjs";
import { installedPackageMigrations, packageMigrationChanges } from "./project-migrations.mjs";
import {
  discoverProjectManifests, linkedManifests, readJsonRecord, readReleaseManifests, serializePackageJson
} from "./project-manifests.mjs";

const JSKIT_SCOPE_PREFIX = "@jskit-ai/";
const CATALOG_PACKAGE_ID = "@jskit-ai/jskit-catalog";
const DEPENDENCY_FIELDS = Object.freeze([
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies"
]);
// The fields a root declares the catalog in: an ordinary dependency, never a peer.
const CATALOG_FIELDS = Object.freeze(["dependencies", "devDependencies", "optionalDependencies"]);
const UPDATE_SCRIPT = "npx --yes @jskit-ai/jskit-catalog@latest update";
const UPDATE_FIX = "Run npm run jskit:update, which moves every JSKIT pin to this catalog and installs it.";
// JSKIT packages a release retired, each with what replaced it. The updater removes their declarations itself, and
// refuses while the application's own code still imports one, naming the import to use instead.
const RETIRED_PACKAGES = Object.freeze({
  "@jskit-ai/json-rest-api-core": Object.freeze({
    packageId: "@jskit-ai/resource-runtime",
    importFrom: "@jskit-ai/resource-runtime/server (its types from @jskit-ai/resource-runtime/server/types)"
  })
});
// JSKIT packages with an install script, which the update approves in the root's allowScripts so that npm runs it and a
// strict install (npm's strict-allow-scripts) accepts it: material-web's patches Vuetify's idle loaders
// (vuetifyjs/vuetify#23393; its README, Upstream workarounds).
const INSTALL_SCRIPT_PACKAGES = Object.freeze(["@jskit-ai/material-web"]);
const SOURCE_FILE_PATTERN = /\.(?:[cm]?[jt]s|vue)$/u;
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "build", "coverage"]);
const CHECK_SCRIPT = "jskit check";
// Dependencies JSKIT's packages require at one exact version, of which an application must install one copy.
// json-rest-api knows its transactions by identity: beside a second copy (an app pinning another version than
// resource-runtime's), every write the app's api.transaction reaches inside JSKIT fails with "transaction must be an
// active transaction from api.transaction".
const SINGLE_COPY_DEPENDENCIES = Object.freeze(["json-rest-api"]);
// An exact version, or a caret or tilde range on one, as an app declares a JSKIT package.
const DECLARED_VERSION_PATTERN = /^[\^~]?(\d+)\.(\d+)\.(\d+)$/u;

function normalizeCatalog(catalog = {}) {
  const releasePackages = catalog?.release?.packages;
  if (!releasePackages || typeof releasePackages !== "object" || Array.isArray(releasePackages)) {
    throw new Error("JSKIT catalog does not contain release.packages; install a catalog that supports project updates.");
  }
  const versions = new Map();
  for (const [packageId, version] of Object.entries(releasePackages)) {
    const normalizedPackageId = String(packageId || "").trim();
    const normalizedVersion = String(version || "").trim();
    if (!normalizedPackageId.startsWith(JSKIT_SCOPE_PREFIX) || !/^\d+\.\d+\.\d+$/u.test(normalizedVersion)) {
      throw new Error(`JSKIT catalog contains an invalid release entry: ${packageId}@${version}`);
    }
    versions.set(normalizedPackageId, normalizedVersion);
  }
  const singletonPackages = new Set(
    (Array.isArray(catalog?.release?.singletonPackages) ? catalog.release.singletonPackages : [])
      .map((entry) => String(entry || "").trim())
      .filter((entry) => versions.has(entry))
  );
  return Object.freeze({ versions, singletonPackages, singleCopyDependencies: singleCopyDependencies(catalog?.packages) });
}

function versionParts(version) {
  const match = DECLARED_VERSION_PATTERN.exec(String(version || "").trim());
  return match ? match.slice(1).map(Number) : null;
}

function compareVersions(left, right) {
  const [a, b] = [versionParts(left), versionParts(right)];
  return (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
}

/**
 * A version's line: its major, or for 0.x its major.minor (0.2.245 is on "0.2", 1.4.2 on "1"). A JSKIT release that
 * breaks an app starts a new line, which an update crosses only when asked (--next-line).
 * @param {string} version an exact version, or a caret or tilde range on one
 * @returns {string | null} null for anything else, such as a file: dependency
 */
function versionLine(version) {
  const parts = versionParts(version);
  if (!parts) return null;
  return parts[0] === 0 ? `0.${parts[1]}` : String(parts[0]);
}

// The line the app's root declares the catalog on and the running catalog's, when they differ; null when they match or
// the root declares no catalog on a line, which leaves the update as it was.
async function catalogLineChange(root, catalog) {
  const manifestPath = path.join(root, "package.json");
  if (!(await fileExists(manifestPath))) return null;
  const manifest = (await readJsonRecord(manifestPath)).value;
  const field = CATALOG_FIELDS.find((name) => Object.hasOwn(manifest[name] || {}, CATALOG_PACKAGE_ID));
  const declared = field ? String(manifest[field][CATALOG_PACKAGE_ID]) : "";
  const running = normalizeCatalog(catalog).versions.get(CATALOG_PACKAGE_ID);
  const [appLine, runningLine] = [versionLine(declared), versionLine(running)];
  if (!appLine || !runningLine || appLine === runningLine) return null;
  return { declared, running, appLine, runningLine };
}

// Runs a command in the current directory: with `capture`, returns its standard output, else it shares this process's.
// Without the npm_config_package that `npx --package=...` or `npm exec --package=...` exports to the command it starts
// (npm reads it in any case): npx given a package runs its first argument, the catalog's spec, as a command through sh.
function runCatalogCommand(command, args, { capture }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_package$/iu.test(key)));
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["inherit", capture ? "pipe" : "inherit", "inherit"] });
    let stdout = "";
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code ?? 1, stdout }));
  });
}

// Runs the same jskit command with the latest published catalog of the app's line, resolved to its exact version first:
// npx given a range would run any copy the app or npx's cache holds that satisfies it, such as the app's own older one.
async function runLineCatalog({ appLine, runningLine, running }, commandArgs, runCommand) {
  const spec = `${CATALOG_PACKAGE_ID}@${appLine}`;
  const viewed = await runCommand("npm", ["view", spec, "version", "--json", "--prefer-online"], { capture: true });
  let versions = [];
  try {
    versions = [JSON.parse(viewed.stdout || "null")].flat().filter((entry) => versionLine(entry) === appLine);
  } catch {
    versions = [];
  }
  if (viewed.status !== 0 || versions.length < 1) {
    throw new Error(`npm view ${spec} found no published catalog on the app's JSKIT ${appLine}; nothing was changed. ` +
      `Run the update again once npm answers, or pass --next-line to move the app to ${runningLine}.`);
  }
  const version = versions.sort(compareVersions).at(-1);
  const { status } = await runCommand("npx", ["--yes", `${CATALOG_PACKAGE_ID}@${version}`, ...commandArgs], { capture: false });
  return Object.freeze({
    line: appLine,
    version,
    nextLine: runningLine,
    status,
    message: `Stayed on JSKIT ${appLine}: ran ${CATALOG_PACKAGE_ID}@${version}, the latest of the app's line, since this ` +
      `catalog (${running}) starts the breaking line ${runningLine}; npm run jskit:update -- --next-line moves the app to ` +
      `${runningLine}.`
  });
}

// The **Breaking** entries of a CHANGELOG.md in the released versions after `from`, up to `to`, newest first.
function breakingEntries(changelog, from, to) {
  const entries = [];
  let version = null;
  let entry = null;
  for (const line of changelog.split("\n")) {
    if (/^#{1,2} /u.test(line)) {
      const heading = /^## (\d+\.\d+\.\d+)\b/u.exec(line)?.[1];
      version = heading && compareVersions(heading, from) > 0 && compareVersions(heading, to) <= 0 ? heading : null;
      entry = null;
    } else if (line.startsWith("#") || !line.trim()) {
      entry = null;
    } else if (version && line.startsWith("- ")) {
      entry = line.startsWith("- **Breaking") ? { version, text: line.slice(2).trim() } : null;
      if (entry) entries.push(entry);
    } else if (entry) {
      entry.text += ` ${line.trim()}`;
    }
  }
  return entries;
}

// What breaks for the app in each JSKIT package an update moved to another line, read from the CHANGELOG.md npm
// installed with it; "" when none moved.
async function formatBreakingChanges(root, updates, catalog) {
  const moves = new Map();
  for (const { manifest } of updates) {
    for (const field of DEPENDENCY_FIELDS) {
      for (const [packageId, from] of Object.entries(manifest.value?.[field] || {})) {
        const to = catalog.release.packages[packageId];
        const fromLine = versionLine(from);
        if (!to || !fromLine || fromLine === versionLine(to)) continue;
        if (!moves.has(packageId) || compareVersions(from, moves.get(packageId).from) < 0) moves.set(packageId, { from, to });
      }
    }
  }
  if (moves.size < 1) return "";
  const lines = ["The update moved these JSKIT packages to another line; the Breaking entries of their CHANGELOG.md since the app's versions:"];
  for (const [packageId, { from, to }] of [...moves].sort(([a], [b]) => a.localeCompare(b))) {
    const changelog = await readOptionalFile(path.join(root, "node_modules", packageId, "CHANGELOG.md"));
    const entries = changelog.exists ? breakingEntries(changelog.contents, from, to) : [];
    lines.push(`${packageId} ${from} -> ${to}`, ...(!changelog.exists
      ? [`- node_modules/${packageId}/CHANGELOG.md is missing`]
      : entries.length < 1 ? ["- no Breaking entries"] : entries.map(({ version, text }) => `- ${version}: ${text}`)));
  }
  return lines.join("\n");
}

// Each single-copy dependency the catalog's packages require: its one version, and every catalog package that needs it,
// directly or through another JSKIT package it depends on.
function singleCopyDependencies(catalogPackages) {
  const entries = Array.isArray(catalogPackages) ? catalogPackages : [];
  const result = new Map();
  for (const name of SINGLE_COPY_DEPENDENCIES) {
    const versions = new Set();
    const requiredBy = new Set();
    for (const entry of entries) {
      const version = entry?.packageJson?.dependencies?.[name];
      if (!version) continue;
      versions.add(version);
      requiredBy.add(entry.packageId);
    }
    if (versions.size > 1) {
      throw new Error(`JSKIT catalog requires ${name} at several versions: ${[...versions].sort().join(", ")}.`);
    }
    if (versions.size < 1) continue;
    for (let grew = true; grew;) {
      grew = false;
      for (const entry of entries) {
        const dependencies = Object.keys({ ...entry?.packageJson?.dependencies, ...entry?.packageJson?.peerDependencies });
        if (!requiredBy.has(entry?.packageId) && dependencies.some((dependency) => requiredBy.has(dependency))) {
          requiredBy.add(entry.packageId);
          grew = true;
        }
      }
    }
    result.set(name, Object.freeze({ version: [...versions][0], requiredBy }));
  }
  return result;
}

// The single-copy dependencies that some of these JSKIT packages need.
function requiredSingleCopies(normalizedCatalog, packageIds) {
  return [...normalizedCatalog.singleCopyDependencies]
    .filter(([, { requiredBy }]) => [...requiredBy].some((packageId) => packageIds.has(packageId)));
}

function collectManifestDeclarations(manifests, projectRoot) {
  const declarations = [];
  for (const manifest of manifests) {
    const source = toPosixPath(path.relative(projectRoot, manifest.absolutePath)) || "package.json";
    for (const field of DEPENDENCY_FIELDS) {
      for (const [packageId, declaredVersion] of Object.entries(manifest.value?.[field] || {})) {
        if (!packageId.startsWith(JSKIT_SCOPE_PREFIX)) {
          continue;
        }
        declarations.push(Object.freeze({
          manifest,
          source,
          field,
          packageId,
          declaredVersion: String(declaredVersion || "")
        }));
      }
    }
  }
  return Object.freeze(declarations);
}

function collectLocalPackageNames(manifests) {
  return new Set(
    manifests
      .map((manifest) => String(manifest.value?.name || "").trim())
      .filter(Boolean)
  );
}

function resolveLockPackageName(packagePath = "", record = {}) {
  const explicitName = String(record?.name || "").trim();
  if (explicitName.startsWith(JSKIT_SCOPE_PREFIX)) {
    return explicitName;
  }
  const normalizedPath = toPosixPath(packagePath);
  const match = /(?:^|\/)node_modules\/(@jskit-ai\/[^/]+)$/u.exec(normalizedPath);
  return match?.[1] || "";
}

function collectLockInstallations(packageLock = {}) {
  const installations = [];
  if (packageLock?.packages && typeof packageLock.packages === "object") {
    for (const [packagePath, record] of Object.entries(packageLock.packages)) {
      if (!record || typeof record !== "object" || record.link === true) {
        continue;
      }
      const packageId = resolveLockPackageName(packagePath, record);
      if (!packageId) {
        continue;
      }
      installations.push(Object.freeze({
        packageId,
        version: String(record.version || "").trim(),
        path: toPosixPath(packagePath)
      }));
    }
    return Object.freeze(installations);
  }

  function visitDependencies(dependencies = {}, parentPath = "") {
    for (const [packageId, record] of Object.entries(dependencies || {})) {
      const packagePath = parentPath ? `${parentPath}/node_modules/${packageId}` : `node_modules/${packageId}`;
      if (packageId.startsWith(JSKIT_SCOPE_PREFIX)) {
        installations.push(Object.freeze({
          packageId,
          version: String(record?.version || "").trim(),
          path: packagePath
        }));
      }
      visitDependencies(record?.dependencies, packagePath);
    }
  }
  visitDependencies(packageLock?.dependencies);
  return Object.freeze(installations);
}

function collectJskitOverridePaths(value, currentPath = "overrides", results = []) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return results;
  }
  for (const [key, child] of Object.entries(value)) {
    const nextPath = `${currentPath}.${key}`;
    if (key.startsWith(JSKIT_SCOPE_PREFIX)) {
      results.push(nextPath);
    }
    if (child && typeof child === "object" && !Array.isArray(child)) {
      collectJskitOverridePaths(child, nextPath, results);
    }
  }
  return results;
}

// The manifests beside the root's workspaces: the given ones, the modules the root's jskitRelease.manifests names
// outside the workspaces, which the app composes itself (readReleaseManifests), and the modules the app installs
// through file: dependencies inside it (`linked`, linkedManifests). A composed module has no root lockfile entry.
async function composedManifests(root, additionalManifests) {
  const releaseManifests = await readReleaseManifests(root, await readJsonRecord(path.join(root, "package.json")));
  const named = [...new Set([...additionalManifests.map((file) => path.resolve(root, file)), ...releaseManifests.composed])];
  const linked = await linkedManifests(root, await discoverProjectManifests(root, named));
  return { releaseManifests, linked, additionalManifests: [...named, ...linked] };
}

/**
 * An app's modules, the one set jskit check, jskit update and jskit-release pin read: the root, its workspaces, the
 * folders its jskitRelease.manifests names, the files given, and the folders its file: dependencies name inside it.
 * @param {string} [projectRoot]
 * @param {string[]} [givenManifests] package.json files given beside them (`--manifest`)
 * @returns {Promise<readonly string[]>} each module's package.json path, the root's first
 */
async function appManifests(projectRoot = process.cwd(), givenManifests = []) {
  const root = path.resolve(projectRoot);
  const { additionalManifests } = await composedManifests(root, givenManifests);
  return Object.freeze((await discoverProjectManifests(root, additionalManifests)).map(({ absolutePath }) => absolutePath));
}

async function checkProject({ projectRoot = process.cwd(), catalog, additionalManifests: givenManifests = [], checkInstalled = false, sourcePackages = {} } = {}) {
  const root = path.resolve(projectRoot);
  const normalizedCatalog = normalizeCatalog(catalog);
  const { additionalManifests, releaseManifests, linked } = await composedManifests(root, givenManifests);
  const manifests = await discoverProjectManifests(root, additionalManifests);
  // A module only jskitRelease.manifests or a file: dependency names loads only through the app, so the app's other
  // checks, which read the returned manifests, read the root, its workspaces and the files --manifest names, as before.
  const given = new Set(givenManifests.map((file) => path.resolve(root, file)));
  const modulesOnly = new Set([...releaseManifests.composed, ...linked]);
  const checkedManifests = manifests.filter((manifest) => !modulesOnly.has(manifest.absolutePath) || given.has(manifest.absolutePath));
  const localPackageNames = collectLocalPackageNames(manifests);
  const declarations = collectManifestDeclarations(manifests, root)
    .filter((entry) => !localPackageNames.has(entry.packageId) && !Object.hasOwn(sourcePackages, entry.packageId));
  const issues = [];
  const catalogVersion = normalizedCatalog.versions.get(CATALOG_PACKAGE_ID);

  // The app's JSKIT version is the one exact catalog version its root declares; every other JSKIT entry copies it. A
  // project that declares no JSKIT package has no version to keep.
  const rootManifest = manifests[0].value;
  const declaresCatalog = CATALOG_FIELDS.some((field) => Object.hasOwn(rootManifest?.[field] || {}, CATALOG_PACKAGE_ID));
  if (declarations.length > 0 && !declaresCatalog) {
    issues.push(
      `package.json declares no ${CATALOG_PACKAGE_ID}: an app's JSKIT version is that package's exact version in its root ` +
      `manifest, and each other @jskit-ai/* entry is that catalog's version of its package. ${UPDATE_FIX}`
    );
  }

  for (const declaration of declarations) {
    const expectedVersion = normalizedCatalog.versions.get(declaration.packageId);
    if (!expectedVersion) {
      issues.push(
        `${declaration.source}#${declaration.field}.${declaration.packageId} is not in JSKIT catalog ${catalogVersion || "(unversioned)"}. ` +
        `Run npm run jskit:update, which moves every JSKIT pin to the latest catalog; if that catalog does not list ` +
        `${declaration.packageId} either, remove it.`
      );
      continue;
    }
    if (declaration.declaredVersion !== expectedVersion) {
      issues.push(
        `${declaration.source}#${declaration.field}.${declaration.packageId} is ${declaration.declaredVersion}; ` +
        `expected ${expectedVersion}. ${UPDATE_FIX}`
      );
    }
  }

  for (const manifest of manifests) {
    const source = toPosixPath(path.relative(root, manifest.absolutePath)) || "package.json";
    for (const overridePath of collectJskitOverridePaths(manifest.value?.overrides)) {
      issues.push(`${source}#${overridePath} must be removed; coordinated JSKIT versions cannot be overridden privately.`);
    }
  }

  const packageLockPath = path.join(root, "package-lock.json");
  let installations = [];
  let lockPackages = {};
  if (!(await fileExists(packageLockPath))) {
    issues.push("package-lock.json is missing; run npm install after aligning the JSKIT release cohort.");
  } else {
    const packageLock = (await readJsonRecord(packageLockPath)).value;
    lockPackages = packageLock.packages || {};
    installations = collectLockInstallations(packageLock);
    if (checkInstalled) {
      for (const [packagePath, record] of Object.entries(packageLock.packages || {})) {
        if (!packagePath || record.link || !packagePath.includes("node_modules/")) continue;
        if (Object.hasOwn(sourcePackages, resolveLockPackageName(packagePath, record))) continue;
        const installedPath = path.join(root, packagePath, "package.json");
        if (!(await fileExists(installedPath))) {
          if (!record.optional) issues.push(`${packagePath} is missing; lockfile requires ${record.version}. Run npm ci.`);
          continue;
        }
        const installed = (await readJsonRecord(installedPath)).value;
        if (installed.version !== record.version) {
          // The catalog that runs comes from a newer JSKIT copy (a source under development); npm ci would put the old one back.
          const ahead = installed.version === normalizedCatalog.versions.get(resolveLockPackageName(packagePath, record));
          issues.push(`${packagePath} installed ${installed.version}; lockfile requires ${record.version}. ${ahead ? `${installed.version} is the version this catalog names, so the project's pins are behind it. ${UPDATE_FIX}` : "Run npm ci."}`);
        }
      }
      for (const manifest of manifests) {
        const directory = toPosixPath(path.relative(root, path.dirname(manifest.absolutePath)));
        const record = packageLock.packages?.[directory];
        // Separately composed manifests deliberately have no entry in this root lockfile.
        if (!record && additionalManifests.some((file) => path.resolve(root, file) === manifest.absolutePath)) continue;
        for (const field of DEPENDENCY_FIELDS) {
          const declared = manifest.value[field] || {};
          const locked = record?.[field] || {};
          for (const name of new Set([...Object.keys(declared), ...Object.keys(locked)])) {
            if (Object.hasOwn(sourcePackages, name)) continue;
            if (declared[name] === locked[name]) continue;
            // npm install would lock a hand-changed JSKIT entry in; the update puts the catalog's version back and installs it.
            const fix = normalizedCatalog.versions.has(name) ? UPDATE_FIX : "Run npm install and commit the lockfile.";
            issues.push(`${manifest.absolutePath}#${field}.${name} is ${declared[name] || "absent"}; lockfile records ${locked[name] || "absent"}. ${fix}`);
          }
        }
      }
    }
    const byPackageId = new Map();
    for (const installation of installations) {
      // Selected sources replace these installations in the composed graph,
      // where their exact paths and singleton identity are checked separately.
      if (Object.hasOwn(sourcePackages, installation.packageId)) continue;
      const expectedVersion = normalizedCatalog.versions.get(installation.packageId);
      if (!expectedVersion) {
        issues.push(`${installation.path} resolves unknown JSKIT package ${installation.packageId}@${installation.version}.`);
        continue;
      }
      if (installation.version !== expectedVersion) {
        issues.push(
          `${installation.path} resolves ${installation.packageId}@${installation.version}; expected ${expectedVersion}. ${UPDATE_FIX}`
        );
      }
      const entries = byPackageId.get(installation.packageId) || [];
      entries.push(installation);
      byPackageId.set(installation.packageId, entries);
    }

    for (const [packageId, entries] of byPackageId) {
      const versions = [...new Set(entries.map((entry) => entry.version))].sort();
      if (versions.length > 1) {
        issues.push(`${packageId} resolves multiple release versions: ${versions.join(", ")}.`);
      }
      if (normalizedCatalog.singletonPackages.has(packageId) && entries.length > 1) {
        issues.push(
          `${packageId} is a singleton client runtime but resolves at ${entries.length} private install paths: ` +
          `${entries.map((entry) => entry.path).join(", ")}.`
        );
      }
    }

    const resolvedPackageIds = new Set(installations.map((entry) => entry.packageId));
    for (const packageId of new Set(declarations
      .filter((entry) => !additionalManifests.some((file) => path.resolve(root, file) === entry.manifest.absolutePath))
      .map((entry) => entry.packageId))) {
      if (!resolvedPackageIds.has(packageId)) {
        issues.push(`${packageId} is declared but has no resolved package-lock installation.`);
      }
    }
  }

  const appPackageIds = new Set([...declarations, ...installations].map((entry) => entry.packageId));
  for (const [name, { version }] of requiredSingleCopies(normalizedCatalog, appPackageIds)) {
    const fix = `Pin ${name} to ${version}`;
    for (const manifest of manifests) {
      const source = toPosixPath(path.relative(root, manifest.absolutePath)) || "package.json";
      for (const field of DEPENDENCY_FIELDS) {
        const declared = manifest.value?.[field]?.[name];
        if (declared !== undefined && declared !== version) {
          issues.push(
            `${source}#${field}.${name} is ${declared}; JSKIT's packages require ${name} ${version}, and beside a second ` +
            `copy every write an api.transaction reaches inside them fails. ${fix} (npm run jskit:update does it).`
          );
        }
      }
    }
    const copies = Object.entries(lockPackages)
      .filter(([packagePath, record]) => record && !record.link &&
        (packagePath === `node_modules/${name}` || packagePath.endsWith(`/node_modules/${name}`)));
    if (copies.length > 1) {
      issues.push(
        `${name} is installed ${copies.length} times (${copies.map(([packagePath, record]) => `${record.version} at ${packagePath}`)
          .join(", ")}); JSKIT's packages need the one copy an app's api.transaction comes from. ${fix} and run npm install.`
      );
    }
  }

  return Object.freeze({
    ok: issues.length < 1,
    issues: Object.freeze(issues),
    manifests: checkedManifests,
    declarations,
    installations: Object.freeze(installations)
  });
}

// Resolve package manifests without relying on a package exporting package.json.
// Following real paths matches Node's normal symlink resolution.
async function resolveInstalledPackage(consumerDirectory, packageId) {
  let directory = await realpath(consumerDirectory);
  while (true) {
    const candidate = path.join(directory, "node_modules", packageId, "package.json");
    if (await fileExists(candidate)) return realpath(candidate);
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

async function checkInstalledGraph({ catalog, manifestPaths = [], sourcePackages = {} } = {}) {
  const { versions, singletonPackages } = normalizeCatalog(catalog);
  const issues = [];
  const installations = new Map();
  const visited = new Set();
  const pending = [...manifestPaths];
  const sourceManifests = new Map();
  for (const [name, directory] of Object.entries(sourcePackages)) {
    const file = await realpath(path.join(directory, "package.json"));
    const manifest = (await readJsonRecord(file)).value;
    if (manifest.name !== name) throw new Error(`Selected source ${directory} must provide ${name}.`);
    sourceManifests.set(name, file);
    pending.push(file);
  }
  while (pending.length) {
    const manifestPath = await realpath(pending.pop());
    if (visited.has(manifestPath)) continue;
    visited.add(manifestPath);
    const manifest = (await readJsonRecord(manifestPath)).value;
    const selectedSource = sourceManifests.get(manifest.name);
    if (selectedSource && manifestPath !== selectedSource) {
      issues.push(`${manifest.name} resolves at ${manifestPath}, not its selected source ${selectedSource}.`);
    }
    if (manifest.name?.startsWith(JSKIT_SCOPE_PREFIX)) {
      const expected = versions.get(manifest.name);
      if (!selectedSource && manifest.version !== expected) issues.push(`${manifestPath} provides ${manifest.name}@${manifest.version}; catalog requires ${expected || "no such package"}.`);
      const paths = installations.get(manifest.name) || new Map();
      paths.set(manifestPath, manifest.version);
      installations.set(manifest.name, paths);
    }
    for (const [name, required] of Object.entries({ ...manifest.peerDependencies, ...manifest.dependencies, ...manifest.optionalDependencies })) {
      const resolved = await resolveInstalledPackage(path.dirname(manifestPath), name);
      const optional = Object.hasOwn(manifest.optionalDependencies || {}, name)
        || (manifest.peerDependenciesMeta?.[name]?.optional === true && !Object.hasOwn(manifest.dependencies || {}, name));
      if (!resolved) {
        if (!optional) issues.push(`${manifestPath} requires ${name}@${required}, but it is unavailable from that consumer.`);
        continue;
      }
      if (sourceManifests.has(name) && resolved !== sourceManifests.get(name)) {
        issues.push(`${manifestPath} requires ${name}, but resolves ${resolved}, not its selected source ${sourceManifests.get(name)}.`);
      }
      // Check the consumer's JSKIT contract as well as the installed version.
      if (!sourceManifests.has(name) && name.startsWith(JSKIT_SCOPE_PREFIX) && !String(required).startsWith("file:") && required !== versions.get(name)) {
        issues.push(`${manifestPath} requires ${name}@${required}; catalog requires ${versions.get(name) || "no such package"}.`);
      }
      pending.push(resolved);
    }
  }
  for (const [name, paths] of installations) {
    const distinctVersions = new Set(paths.values());
    if (distinctVersions.size > 1 || (singletonPackages.has(name) && paths.size > 1)) {
      issues.push(`${name} has ${singletonPackages.has(name) ? "duplicate singleton" : "conflicting"} installations: ${[...paths].map(([file, version]) => `${version} at ${file}`).join(", ")}.`);
    }
  }
  return { ok: issues.length === 0, issues, installations };
}

function removeJskitDependencyRecords(dependencies = {}, localPackageNames = new Set()) {
  for (const [packageId, record] of Object.entries(dependencies || {})) {
    if (packageId.startsWith(JSKIT_SCOPE_PREFIX) && !localPackageNames.has(packageId)) {
      delete dependencies[packageId];
      continue;
    }
    if (record && typeof record === "object" && !Array.isArray(record)) {
      removeJskitDependencyRecords(record.dependencies, localPackageNames);
    }
  }
}

function alignLockManifestRecord(lockRecord, manifest, localPackageNames) {
  if (!lockRecord || typeof lockRecord !== "object" || Array.isArray(lockRecord)) {
    return;
  }
  for (const field of DEPENDENCY_FIELDS) {
    const nextDeclarations = {
      ...(lockRecord[field] && typeof lockRecord[field] === "object" ? lockRecord[field] : {})
    };
    for (const packageId of Object.keys(nextDeclarations)) {
      if (packageId.startsWith(JSKIT_SCOPE_PREFIX) && !localPackageNames.has(packageId)) {
        delete nextDeclarations[packageId];
      }
    }
    for (const [packageId, version] of Object.entries(manifest.value?.[field] || {})) {
      if (packageId.startsWith(JSKIT_SCOPE_PREFIX) && !localPackageNames.has(packageId)) {
        nextDeclarations[packageId] = version;
      }
    }
    if (Object.keys(nextDeclarations).length > 0) {
      lockRecord[field] = nextDeclarations;
    } else {
      delete lockRecord[field];
    }
  }
}

async function preparePackageLockForInstall(projectRoot, manifests, packageLockPath) {
  if (!(await fileExists(packageLockPath))) {
    return;
  }
  const packageLock = await readJsonRecord(packageLockPath);
  const next = structuredClone(packageLock.value);
  const localPackageNames = collectLocalPackageNames(manifests);
  if (next.packages && typeof next.packages === "object" && !Array.isArray(next.packages)) {
    const removedPaths = Object.entries(next.packages)
      .filter(([packagePath, record]) => {
        const packageId = resolveLockPackageName(packagePath, record);
        return packageId && record?.link !== true && !localPackageNames.has(packageId);
      })
      .map(([packagePath]) => packagePath);
    // A removed package's nested dependencies go with it. Left behind without
    // their parent, npm install drops them from the lock it writes while the
    // new version still needs them nested, and npm ci then refuses that lock.
    for (const packagePath of Object.keys(next.packages)) {
      if (removedPaths.some((removed) => packagePath === removed || packagePath.startsWith(`${removed}/`))) {
        delete next.packages[packagePath];
      }
    }
    for (const manifest of manifests) {
      const relativeDirectory = toPosixPath(
        path.relative(projectRoot, path.dirname(manifest.absolutePath))
      );
      alignLockManifestRecord(next.packages[relativeDirectory], manifest, localPackageNames);
    }
  }
  removeJskitDependencyRecords(next.dependencies, localPackageNames);
  const temporaryPath = `${packageLockPath}.jskit-${process.pid}-install.tmp`;
  try {
    await writeFile(temporaryPath, serializePackageJson(next, packageLock.contents), "utf8");
    await rename(temporaryPath, packageLockPath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

/**
 * The application's files, outside node_modules and build output, that import one of the packages.
 * @param {string} root
 * @param {string[]} packageIds
 * @returns {Promise<Map<string, string[]>>} The importing files, relative to root, by package.
 */
async function findImports(root, packageIds) {
  const imports = new Map();
  const patterns = packageIds.map((packageId) => {
    const name = packageId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return [packageId, new RegExp(`["']${name}(?:/[^"']*)?["']`, "u")];
  });
  const visit = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && !SKIPPED_DIRECTORIES.has(entry.name)) {
          await visit(absolutePath);
        }
      } else if (entry.isFile() && SOURCE_FILE_PATTERN.test(entry.name)) {
        const source = await readFile(absolutePath, "utf8");
        for (const [packageId, pattern] of patterns) {
          if (pattern.test(source)) {
            imports.set(packageId, [...(imports.get(packageId) || []), toPosixPath(path.relative(root, absolutePath))]);
          }
        }
      }
    }
  };
  await visit(root);
  return imports;
}

/**
 * Approves, in the root manifest's allowScripts, the install script of each JSKIT package in `declared` that has one,
 * unless the app already allows it by name or denies it in any entry.
 * @param {Record<string, any>} manifest the root manifest, changed in place
 * @param {Set<string>} declared
 * @returns {boolean} whether it changed
 */
function approveInstallScripts(manifest, declared) {
  const allowScripts = manifest.allowScripts && typeof manifest.allowScripts === "object" ? manifest.allowScripts : {};
  const denied = (packageId) => Object.entries(allowScripts)
    .some(([entry, allowed]) => allowed === false && (entry === packageId || entry.startsWith(`${packageId}@`)));
  const approve = INSTALL_SCRIPT_PACKAGES.filter((packageId) => declared.has(packageId) && allowScripts[packageId] !== true &&
    !denied(packageId));
  for (const packageId of approve) allowScripts[packageId] = true;
  if (approve.length > 0) manifest.allowScripts = allowScripts;
  return approve.length > 0;
}

/**
 * The one writer of an app's JSKIT versions, which `jskit update` and `jskit-release pin` both run: it sets the root's
 * @jskit-ai/jskit-catalog to the catalog's exact version and every other @jskit-ai/* entry, in the root and in each
 * of its modules (appManifests: its workspaces, its jskitRelease.manifests folders, its file: dependencies' folders and
 * each additional manifest), to that catalog's version of the package. `addPackageIds` (jskit add) are JSKIT packages to
 * put in the root's dependencies at the catalog's version when the root declares them in no dependency field. It changes
 * no file: it refuses what it cannot write (an unknown or private JSKIT package, an import of a retired one, a
 * jskitRelease.manifests folder without a package.json, a package to add that is outside JSKIT, retired or missing from
 * the catalog) and returns each manifest's new contents.
 * @param {object} options
 * @returns {Promise<object>} `updates` ({ manifest, contents, changes }, each change `field.name old -> new`),
 *   `catalogVersion`, `addedPackages` ({ packageId, version } of each package added), `retiredPackageIds`, `additionalManifests` (the given ones, the composed modules and the file:
 *   ones), `manifests` (every module's package.json path, appManifests' set) and `redundantReleaseManifests` (the
 *   jskitRelease.manifests entries the workspaces cover)
 */
async function planProjectUpdate({
  projectRoot = process.cwd(),
  catalog,
  additionalManifests: givenManifests = [],
  addPackageIds = []
} = {}) {
  const root = path.resolve(projectRoot);
  const normalizedCatalog = normalizeCatalog(catalog);
  const toAdd = [...new Set(addPackageIds)];
  const outsideJskit = toAdd.filter((packageId) => !packageId.startsWith(JSKIT_SCOPE_PREFIX));
  if (outsideJskit.length > 0) {
    throw new Error(`jskit add adds JSKIT packages only (${JSKIT_SCOPE_PREFIX}...): ${outsideJskit.join(", ")}; ` +
      "install others with npm install.");
  }
  const retiredToAdd = toAdd.filter((packageId) => Object.hasOwn(RETIRED_PACKAGES, packageId));
  if (retiredToAdd.length > 0) {
    throw new Error(retiredToAdd.map((packageId) =>
      `${packageId} was retired: ${RETIRED_PACKAGES[packageId].packageId} replaced it.`).join("\n"));
  }
  const unknownToAdd = toAdd.filter((packageId) => !normalizedCatalog.versions.has(packageId));
  if (unknownToAdd.length > 0) {
    throw new Error(`Cannot add JSKIT packages missing from the coordinated catalog: ${unknownToAdd.join(", ")}.`);
  }
  const { releaseManifests, additionalManifests } = await composedManifests(root, givenManifests);
  const manifests = await discoverProjectManifests(root, additionalManifests);
  const localPackageNames = collectLocalPackageNames(manifests);
  const declarations = collectManifestDeclarations(manifests, root)
    .filter((entry) => !localPackageNames.has(entry.packageId));
  const retiredPackageIds = [...new Set(
    declarations.map((entry) => entry.packageId).filter((packageId) => Object.hasOwn(RETIRED_PACKAGES, packageId))
  )].sort();
  const retiredImports = retiredPackageIds.length > 0 ? await findImports(root, retiredPackageIds) : new Map();
  if (retiredImports.size > 0) {
    throw new Error(`Cannot update while the application imports retired JSKIT packages:\n${[...retiredImports]
      .map(([packageId, files]) => `- ${packageId} (in ${files.sort().join(", ")}): ${RETIRED_PACKAGES[packageId].packageId} ` +
        `replaced it; import from ${RETIRED_PACKAGES[packageId].importFrom} instead.`)
      .join("\n")}`);
  }
  const unknownPackageIds = [...new Set(
    declarations
      .map((entry) => entry.packageId)
      .filter((packageId) => !normalizedCatalog.versions.has(packageId) && !retiredPackageIds.includes(packageId))
  )].sort();
  if (unknownPackageIds.length > 0) {
    throw new Error(`Cannot update JSKIT packages missing from the coordinated catalog: ${unknownPackageIds.join(", ")}.`);
  }

  const overrideLocations = manifests.flatMap((manifest) => {
    const source = toPosixPath(path.relative(root, manifest.absolutePath)) || "package.json";
    return collectJskitOverridePaths(manifest.value?.overrides)
      .map((overridePath) => `${source}#${overridePath}`);
  });
  if (overrideLocations.length > 0) {
    throw new Error(
      "Cannot update while private JSKIT overrides are present; remove these entries first: " +
      `${overrideLocations.sort().join(", ")}.`
    );
  }

  const declaredPackageIds = new Set(
    declarations.map((entry) => entry.packageId).filter((packageId) => !retiredPackageIds.includes(packageId))
  );
  // jskit add: a package the root declares in no dependency field goes in its dependencies at the catalog's version.
  const rootDeclares = (packageId) => DEPENDENCY_FIELDS.some((field) => Object.hasOwn(manifests[0]?.value?.[field] || {}, packageId));
  const addedPackages = toAdd.filter((packageId) => !rootDeclares(packageId))
    .map((packageId) => Object.freeze({ packageId, version: normalizedCatalog.versions.get(packageId) }));
  for (const { packageId } of addedPackages) declaredPackageIds.add(packageId);
  // An app on another Capacitor major than its JSKIT packages need moves with Capacitor's own migration first: its native
  // projects are its own source, which no package install changes. The update waits only for what that major's upgrade
  // guide requires; the rest, such as a second @capacitor/core inside a JSKIT package this update replaces, jskit check
  // names after it.
  const capacitor = await checkCapacitor({ projectRoot: root, catalog, manifests, declaredPackageIds });
  if (capacitor.applies && capacitor.required.length > 0) {
    const { major, range } = capacitor.requirement;
    const others = capacitor.findings.length - capacitor.required.length;
    throw new Error(
      `Cannot update while the application is not on Capacitor ${major}, which ${capacitor.needing.join(", ")} ` +
      `need${capacitor.needing.length > 1 ? "" : "s"} (@capacitor/core ${range}); nothing was changed:\n` +
      `${capacitor.required.map((finding) => `- ${formatCapacitorFinding(finding)}`).join("\n")}\n` +
      (others > 0 ? `jskit check also names ${others} item(s) that do not stop the update.\n` : "") +
      capacitorMigrationSteps(capacitor.requirement, capacitor.fromMajor)
    );
  }
  const catalogVersion = normalizedCatalog.versions.get(CATALOG_PACKAGE_ID);
  if (!catalogVersion) {
    throw new Error(`Coordinated catalog is missing ${CATALOG_PACKAGE_ID}.`);
  }
  // A direct pin of a dependency the declared JSKIT packages need as one copy moves with the catalog.
  const singleCopies = requiredSingleCopies(normalizedCatalog, declaredPackageIds);

  const updates = [];
  for (const [index, manifest] of manifests.entries()) {
    const next = structuredClone(manifest.value);
    const changes = [];
    let changed = false;
    const set = (field, name, version) => {
      changes.push(`${field}.${name} ${next[field][name] ?? "(absent)"} -> ${version ?? "(removed)"}`);
      if (version === undefined) delete next[field][name];
      else next[field][name] = version;
      changed = true;
    };
    for (const field of DEPENDENCY_FIELDS) {
      for (const packageId of Object.keys(next?.[field] || {})) {
        if (!packageId.startsWith(JSKIT_SCOPE_PREFIX) || localPackageNames.has(packageId)) {
          continue;
        }
        if (retiredPackageIds.includes(packageId)) {
          set(field, packageId, undefined);
          continue;
        }
        const expectedVersion = normalizedCatalog.versions.get(packageId);
        if (next[field][packageId] !== expectedVersion) {
          set(field, packageId, expectedVersion);
        }
      }
      for (const [name, { version }] of singleCopies) {
        if (Object.hasOwn(next?.[field] || {}, name) && next[field][name] !== version) {
          set(field, name, version);
        }
      }
    }

    if (index === 0) {
      if (addedPackages.length > 0) {
        next.dependencies = next.dependencies && typeof next.dependencies === "object" ? next.dependencies : {};
        for (const { packageId, version } of addedPackages) set("dependencies", packageId, version);
      }
      // The app's one JSKIT version: kept in whichever ordinary field the root declares it, else a development one.
      const catalogField = CATALOG_FIELDS.find((field) => Object.hasOwn(next[field] || {}, CATALOG_PACKAGE_ID)) || "devDependencies";
      next[catalogField] = next[catalogField] && typeof next[catalogField] === "object" ? next[catalogField] : {};
      if (next[catalogField][CATALOG_PACKAGE_ID] !== catalogVersion) {
        set(catalogField, CATALOG_PACKAGE_ID, catalogVersion);
      }
      next.scripts = next.scripts && typeof next.scripts === "object" ? next.scripts : {};
      if (!next.scripts["jskit:update"]) {
        next.scripts["jskit:update"] = UPDATE_SCRIPT;
        changes.push("scripts.jskit:update added");
        changed = true;
      }
      if (!next.scripts["jskit:check"]) {
        next.scripts["jskit:check"] = CHECK_SCRIPT;
        changes.push("scripts.jskit:check added");
        changed = true;
      }
      if (approveInstallScripts(next, declaredPackageIds)) {
        changes.push("allowScripts approves a JSKIT package's install script");
        changed = true;
      }
    }

    if (changed) {
      updates.push(Object.freeze({
        manifest,
        contents: serializePackageJson(next, manifest.contents),
        changes: Object.freeze(changes)
      }));
    }
  }

  return Object.freeze({
    root,
    updates: Object.freeze(updates),
    catalogVersion,
    addedPackages: Object.freeze(addedPackages),
    retiredPackageIds: Object.freeze(retiredPackageIds),
    additionalManifests: Object.freeze(additionalManifests),
    manifests: Object.freeze(manifests.map(({ absolutePath }) => absolutePath)),
    redundantReleaseManifests: releaseManifests.redundant
  });
}

/**
 * Pins a project's JSKIT dependencies to the catalog (planProjectUpdate), with `addPackageIds` added first (jskit add),
 * and installs them; a failed install or check restores the manifests, lockfile and node_modules. When the root
 * declares its catalog on an earlier line than this catalog's (versionLine), it changes nothing and runs `commandArgs`
 * with the latest catalog of the app's line instead (`stayedOnLine`), unless `nextLine`; it refuses a catalog on an
 * earlier line than the app's, with `nextLine` too. After an install, `breakingReport` names the Breaking entries of each package that moved line.
 * An install whose packages no longer export a name the app imports (checkMissingImports) is rolled back too.
 * @param {object} options
 * @param {typeof runNpmInstall} [options.installProject] installs the project and returns the transaction that commits or rolls back its node_modules
 * @param {typeof runCatalogCommand} [options.runCommand] runs npm view and npx for the app's line's catalog
 */
async function updateProject({
  projectRoot = process.cwd(),
  catalog,
  install = true,
  installProject = runNpmInstall,
  additionalManifests: givenManifests = [],
  addPackageIds = [],
  nextLine = false,
  commandArgs = [],
  runCommand = runCatalogCommand
} = {}) {
  const lineChange = await catalogLineChange(path.resolve(projectRoot), catalog);
  if (lineChange && compareVersions(lineChange.running, lineChange.declared) < 0) {
    throw new Error(`This catalog, ${lineChange.running}, is on JSKIT ${lineChange.runningLine}, older than the app's ` +
      `${lineChange.appLine} (package.json's ${CATALOG_PACKAGE_ID} is ${lineChange.declared}); nothing was changed. ` +
      "Run npm run jskit:update, which runs the latest catalog.");
  }
  if (lineChange && !nextLine) {
    return Object.freeze({ stayedOnLine: await runLineCatalog(lineChange, commandArgs, runCommand) });
  }
  const plan = await planProjectUpdate({ projectRoot, catalog, additionalManifests: givenManifests, addPackageIds });
  const {
    root, updates, catalogVersion, addedPackages, retiredPackageIds, additionalManifests,
    redundantReleaseManifests: releaseManifests
  } = plan;
  const packageLockPath = path.join(root, "package-lock.json");
  const packageLockSnapshot = install ? await readOptionalFile(packageLockPath) : null;
  // npm install replaces node_modules, so the migrations the packages shipped are read before it.
  const migrationsBefore = install ? await installedPackageMigrations(root) : new Map();
  await writeManifestUpdates(updates);
  let installTransaction = null;
  let migrationChanges = { addedMigrations: [], uncomparedPackages: [] };
  try {
    if (install) {
      const updatedManifests = await discoverProjectManifests(root, additionalManifests);
      await preparePackageLockForInstall(root, updatedManifests, packageLockPath);
      installTransaction = await installProject(root);
      const result = await checkProject({ projectRoot: root, catalog, additionalManifests });
      if (!result.ok) {
        throw new Error(`JSKIT graph remains inconsistent after npm install:\n- ${result.issues.join("\n- ")}`);
      }
      // A release that no longer exports a name the app imports installs and passes the graph, then fails at load.
      // Loaded here, after the install it judges: the pin plans updates with this module and never reads imports.
      const { checkMissingImports, formatMissingImportFinding } = await import("./missing-imports.mjs");
      const imports = await checkMissingImports({ projectRoot: root });
      if (!imports.ok) {
        throw new Error("JSKIT update refused: the installed packages no longer export what the application imports, so " +
          "it would fail at load; the previous manifests, lockfile and node_modules are restored:\n" +
          imports.findings.map((finding) => `- ${formatMissingImportFinding(finding)}`).join("\n"));
      }
      // The previous lock's top-level JSKIT versions, for packages node_modules did not hold before.
      const previousLock = packageLockSnapshot.exists ? JSON.parse(packageLockSnapshot.contents) : {};
      const previousVersions = new Map(collectLockInstallations(previousLock)
        .filter((entry) => entry.path === `node_modules/${entry.packageId}`)
        .map((entry) => [entry.packageId, entry.version]));
      migrationChanges = packageMigrationChanges(migrationsBefore, await installedPackageMigrations(root), previousVersions);
      await installTransaction.commit();
    }
  } catch (error) {
    const rollbackErrors = [];
    try {
      if (installTransaction) {
        await installTransaction.rollback();
      }
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    try {
      await restoreProjectFiles(updates, packageLockPath, packageLockSnapshot);
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [error, ...rollbackErrors],
        "JSKIT update failed and its previous project state could not be fully restored.\n" +
        rollbackErrors.map((rollbackError) => rollbackError.message).join("\n")
      );
    }
    throw error;
  }

  return Object.freeze({
    breakingReport: install ? await formatBreakingChanges(root, updates, catalog) : "",
    changedFiles: Object.freeze(
      updates.map((update) => toPosixPath(path.relative(root, update.manifest.absolutePath)))
    ),
    catalogVersion,
    addedPackages,
    redundantReleaseManifests: releaseManifests,
    addedMigrations: Object.freeze(migrationChanges.addedMigrations),
    uncomparedPackages: Object.freeze(migrationChanges.uncomparedPackages),
    retiredPackages: Object.freeze(retiredPackageIds.map((packageId) => Object.freeze({
      packageId,
      replacedBy: RETIRED_PACKAGES[packageId].packageId
    })))
  });
}

export {
  CATALOG_PACKAGE_ID,
  CHECK_SCRIPT,
  DEPENDENCY_FIELDS,
  UPDATE_SCRIPT,
  appManifests,
  checkProject,
  checkInstalledGraph,
  resolveInstalledPackage,
  collectLockInstallations,
  discoverProjectManifests,
  normalizeCatalog,
  planProjectUpdate,
  updateProject
};
