import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  DEPENDENCY_FIELDS,
  assertNoOutsidePathDependencies,
  collectPatternPackageJsonPaths,
  collectPublishDependencies,
  collectVersionMismatches,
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
} from "./manifests.mjs";
import { REGISTRY_CONCURRENCY, assertGitModes, createPublicationInspection, fileState, inParallel, npmEnvironment, planPublication, snapshotFiles } from "./npm-publication.mjs";

// The release target is the working directory (or --cwd). Its publishable
// packages are every non-private package among the root, its workspaces and
// `file:` dependencies inside the repository; prepare and publish refuse one
// that depends on a local path outside it. Repository-specific behavior is
// declared in the root package.json `jskitRelease` field:
//   prepare          command that regenerates derived files during preparation
//   nestedManifests  package subdirectories whose package.json pins follow the release
//   manifests        further package directories (or `*` patterns) the repository owns without declaring them as
//                    npm workspaces (modules it composes itself); each must hold a package.json, and `pin` says which
//                    entries the workspaces already cover
//   afterPin         a command and its arguments (an array, run without a shell) that `pin` runs in the repository
//                    root once the released versions are installed, with its node_modules/.bin first on PATH; the
//                    files it changes join the pin commit (a generated copy that must follow a pinned package, say)
// and per package in its own `jskitRelease` field:
//   pack             command printing a custom tarball path (see npm-publication.mjs)
//   versionFiles     JSON files whose `version` must equal the package version
// `publish --trusted-publishing` is the publish workflow's mode: npm trusted publishing, where each upload authenticates
// with the GitHub Actions job's OIDC identity and carries provenance, never an npm token (see publishCommand).
const USAGE = "Usage: jskit-release <prepare|publish|pin> [--cwd <dir>] [--dry-run] [--registry <url>] [--from <repoDir>...] [--branch <name>] [--no-commit|--no-push] [--ci-override <reason>] [--trusted-publishing]";
const DEFAULT_REGISTRY = "https://registry.npmjs.org";
const CATALOG_PACKAGE = "@jskit-ai/jskit-catalog";

function parseArgs(argv = []) {
  const args = [...argv];
  const intent = String(args.shift() || "").trim();
  if (!["prepare", "publish", "pin"].includes(intent)) {
    throw new Error(USAGE);
  }

  const options = {
    intent,
    cwd: process.cwd(),
    dryRun: false,
    noCommit: false,
    noPush: false,
    branch: "main",
    registry: DEFAULT_REGISTRY,
    from: [],
    ciOverride: "",
    trustedPublishing: false
  };

  while (args.length > 0) {
    const argument = String(args.shift() || "");
    if (argument === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (argument === "--trusted-publishing" && intent === "publish") {
      options.trustedPublishing = true;
      continue;
    }
    if (argument === "--no-commit" && intent === "pin") {
      options.noCommit = true;
      continue;
    }
    if (argument === "--no-push" && intent === "pin") {
      options.noPush = true;
      continue;
    }
    const [name, inline] = argument.startsWith("--") && argument.includes("=")
      ? [argument.slice(0, argument.indexOf("=")), argument.slice(argument.indexOf("=") + 1)] : [argument, undefined];
    if (name === "--cwd" || (name === "--from" && intent === "pin")) {
      const value = String(inline ?? args.shift() ?? "").trim();
      if (!value) throw new Error(`${name} requires a directory.`);
      if (name === "--cwd") options.cwd = path.resolve(value);
      else options.from.push(path.resolve(value));
      continue;
    }
    if (name === "--branch" && intent === "pin") {
      const value = String(inline ?? args.shift() ?? "").trim();
      if (!value || value.startsWith("-")) throw new Error("--branch requires a branch name.");
      options.branch = value;
      continue;
    }
    if (name === "--registry") {
      options.registry = normalizeRegistryUrl(inline ?? args.shift() ?? "");
      continue;
    }
    if (name === "--ci-override" && intent === "publish") {
      const value = String(inline ?? args.shift() ?? "").trim();
      if (value.length < 10) throw new Error("--ci-override requires the reason, in words, for publishing while CI is not green.");
      options.ciOverride = value;
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }
  if (intent === "pin" && options.from.length === 0) {
    throw new Error("pin requires at least one --from <repoDir>.");
  }
  if (options.trustedPublishing && options.ciOverride) {
    throw new Error("--ci-override cannot be combined with --trusted-publishing: the publish workflow does not wait for CI, so " +
      "there is nothing to override.");
  }
  if (options.noCommit && options.noPush) {
    throw new Error("--no-commit and --no-push cannot be combined: --no-commit leaves the edits uncommitted, --no-push commits them without pushing.");
  }

  return options;
}

function normalizeRegistryUrl(value) {
  const registry = String(value || "").trim();
  if (!registry) {
    throw new Error("--registry requires a URL.");
  }
  const withScheme = /^[a-z]+:\/\//iu.test(registry) ? registry : `https://${registry}`;
  return withScheme.replace(/\/+$/u, "");
}

async function runNpm(args, { cwd } = {}) {
  await new Promise((resolve, reject) => {
    const child = spawn("npm", args, { cwd, env: npmEnvironment(), stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`npm ${args.join(" ")} failed (code=${code}, signal=${signal || "none"})`));
    });
  });
}

function compareVersions(left, right) {
  const a = left.split(".").map(part => parseInt(part, 10));
  const b = right.split(".").map(part => parseInt(part, 10));
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] - b[index];
  return 0;
}

// Returns each package's published versions, by name.
async function assertNoNewerVersions(records, inspection) {
  const histories = await inParallel(records, record => inspection.versions(record));
  for (const [index, record] of records.entries()) {
    const history = histories[index].filter(version => /^\d+\.\d+\.\d+$/u.test(version));
    const current = record.packageJson.version;
    const newer = history.filter(version => compareVersions(version, current) > 0).sort(compareVersions).at(-1);
    if (newer) throw new Error(`${record.name}: checkout version ${current} is behind published ${newer}. Update the checkout before preparing or publishing a release.`);
  }
  return new Map(records.map((record, index) => [record.name, histories[index]]));
}

async function lockfileNeedsUpdate(records, repoRoot) {
  const file = path.join(repoRoot, "package-lock.json");
  if (!await fileExists(file)) return true;
  const lock = await readJsonFile(file);
  const manifests = [path.join(repoRoot, "package.json"), ...records.map(record => record.packageJsonPath)];
  for (const manifestPath of manifests) {
    const manifest = await readJsonFile(manifestPath);
    const key = toPosixPath(path.relative(repoRoot, path.dirname(manifestPath)));
    const installed = lock.packages?.[key];
    if (!installed || installed.version !== manifest.version) return true;
    for (const field of DEPENDENCY_FIELDS) {
      const expected = Object.entries(manifest[field] || {});
      if (expected.length !== Object.keys(installed[field] || {}).length ||
          expected.some(([name, value]) => installed[field]?.[name] !== value)) return true;
    }
  }
  return false;
}

// A package's CHANGELOG.md lines and where its "## Unreleased" section's entries start and end (`start` is -1 without
// the section); null without a CHANGELOG.md.
async function unreleasedChangelog(dir) {
  let text;
  try {
    text = await readFile(path.join(dir, "CHANGELOG.md"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const lines = text.split("\n");
  const start = lines.findIndex(line => /^## Unreleased\s*$/iu.test(line));
  const next = start < 0 ? -1 : lines.findIndex((line, index) => index > start && /^## /u.test(line));
  return { lines, start, end: next < 0 ? lines.length : next };
}

// Whether a package's "## Unreleased" entries hold a breaking change, an entry starting `- **Breaking.**` (or
// `- **Breaking (...).**`): its release then moves it to its next line.
async function unreleasedBreaking(dir) {
  const changelog = await unreleasedChangelog(dir);
  return Boolean(changelog && changelog.start >= 0 &&
    changelog.lines.slice(changelog.start + 1, changelog.end).some(line => /^\s*[-*] \*\*Breaking\b/u.test(line)));
}

// Renames a package's CHANGELOG.md "## Unreleased" section, when it holds entries, to "## <version> - <date>" and opens
// an empty "## Unreleased" above it. Entries of published releases left under "Unreleased" read as the current contract
// beside the later entries that replace them. A package with no CHANGELOG.md, no such section or an empty one is left
// as it is, so preparing a prepared release again changes nothing.
async function closeUnreleasedChangelog(dir, version, date) {
  const changelog = await unreleasedChangelog(dir);
  if (!changelog || changelog.start < 0) return false;
  const { lines, start, end } = changelog;
  if (!lines.slice(start + 1, end).some(line => line.trim())) return false;
  lines.splice(start, 1, "## Unreleased", "", `## ${version} - ${date}`);
  await writeFile(path.join(dir, "CHANGELOG.md"), lines.join("\n"));
  return true;
}

// Refuses the packages whose new contents, compared with their published version (`[record, comparison]` pairs), remove
// an `exports` subpath or add a migration file while their CHANGELOG.md "## Unreleased" holds no **Breaking.** entry
// (`breaking` names those that do): such a release breaks its consumers, so only the package's next line may carry it.
function assertBreakingDeclared(comparisons, breaking) {
  const undeclared = comparisons.filter(([record, { removedExports = [], addedMigrations = [] }]) =>
    !breaking.has(record.name) && (removedExports.length || addedMigrations.length));
  if (!undeclared.length) return;
  const list = (word, items) => `${word}${items.length > 1 ? "s" : ""} ${items.join(", ")}`;
  throw new Error("Preparation refuses packages whose new contents break their published version while their CHANGELOG.md " +
    `"## Unreleased" holds no **Breaking.** entry:\n${undeclared.map(([record, { removedExports = [], addedMigrations = [] }]) =>
      `- ${record.name}@${record.packageJson.version}: ${[
        removedExports.length ? `removes the exports ${list("subpath", removedExports)}` : "",
        addedMigrations.length ? `adds the migration ${list("file", addedMigrations)}` : ""
      ].filter(Boolean).join("; ")}`).join("\n")}\n` +
    "For each, add a **Breaking.** entry under ## Unreleased naming it; the release then moves the package to its next line.");
}

// Runs the repository's declared prepare command in the staged source and
// returns the files it changed.
async function runPrepareCommand(source, config) {
  if (!config.prepare) return new Set();
  const before = await snapshotFiles(source);
  const result = spawnSync(config.prepare, { cwd: source, shell: true, encoding: "utf8", stdio: "pipe" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Release prepare command \`${config.prepare}\` failed with exit code ${result.status}. ${result.stderr || result.stdout || ""}`);
  }
  const after = await snapshotFiles(source);
  return new Set([...new Set([...before.keys(), ...after.keys()])]
    .filter(file => before.get(file) !== after.get(file)).map(file => path.join(source, file)));
}

// Whether the staged copy holds a path: all but Git, installed dependencies and
// root scratch/navigation data.
function stagedPath(relative) {
  const parts = relative.split(/[\\/]/u);
  return !parts.some(part => part === ".git" || part === "node_modules") && ![".tmp", ".genesis"].includes(parts[0]);
}

// Ignored outputs (builds, custom pack artifacts) produced while planning stay
// in the isolated source; only files Git would track are applied.
function withoutIgnored(repoRoot, files) {
  if (!files.length) return files;
  const result = spawnSync("git", ["check-ignore", "--stdin"], {
    cwd: repoRoot, input: files.join("\n"), encoding: "utf8"
  });
  if (result.status !== 0 && result.status !== 1) return files;
  const ignored = new Set(result.stdout.split("\n").filter(Boolean));
  return files.filter(file => !ignored.has(file));
}

// `carry` (a publish) keeps the planned tarballs for the publish after the release commit, with what they were packed
// from: the result's `carried`, until its `cleanup()`. `apply: false` (a publish off main) prepares as a real run does
// but leaves the checkout as it is: its `changedFiles` say whether HEAD already holds the prepared release.
async function prepareRelease({ cwd: repoRoot, dryRun, registry, report = false, carry = false, apply = true }) {
  const started = performance.now();
  const directory = await mkdtemp(path.join(tmpdir(), "jskit-prepare-"));
  const source = path.join(directory, "source");
  let kept = false;
  try {
    // Both modes plan in isolation. Included ignored files are copied too; only
    // Git, installed dependencies and root scratch/navigation data are omitted.
    await cp(repoRoot, source, {
      recursive: true, verbatimSymlinks: true,
      filter: file => stagedPath(path.relative(repoRoot, file))
    });
    const before = await snapshotFiles(source);
    const config = await releaseConfig(source);
    const staged = await discoverReleasePackages(source);
    assertNoOutsidePathDependencies(staged, source);
    if (await fileExists(path.join(repoRoot, "node_modules"))) {
      // A custom pack command builds from this copy. Linking node_modules would
      // resolve workspace links and dependencies outside the copy and change
      // the build, so it gets a real copy (workspace links stay relative).
      if (staged.some(record => record.packageJson.jskitRelease?.pack)) {
        await cp(path.join(repoRoot, "node_modules"), path.join(source, "node_modules"), { recursive: true, verbatimSymlinks: true });
      } else {
        await symlink(path.join(repoRoot, "node_modules"), path.join(source, "node_modules"), "dir");
      }
    }
    if (!staged.length) throw new Error(`No publishable packages found in ${repoRoot}.`);
    topologicalPublishOrder(staged);
    const current = currentVersionMap(staged);
    const versions = new Map(current);
    const selected = new Map();
    const configPath = String(process.env.NPM_TOKEN || "").trim() ? await createNpmUserConfig(registry, directory, staged) : "";
    const breakingEntries = await Promise.all(staged.map(record => unreleasedBreaking(record.dir)));
    // The staged copy packs with Git's modes, so a checkout's umask neither changes a package nor what it publishes.
    const inspection = createPublicationInspection({ directory, registry, configPath, gitModes: true });

    // The version histories are read while the first regeneration runs (it reads no registry); a refusal of theirs
    // comes before any failure of the prepare command.
    const histories = assertNoNewerVersions(staged, inspection);
    histories.catch(() => {});
    // The packages whose CHANGELOG.md "## Unreleased" holds a **Breaking.** entry: each is released on its next line.
    const breaking = new Set(staged.filter((record, index) => breakingEntries[index]).map(record => record.name));

    // Registry reads run several at a time; packing stays one package at a time. A package whose difference from npm
    // pinDifference() tells without a pack (only files the release rewrote changed since a pack that matched npm: its
    // pins, or files the prepare command regenerated) is not packed. `pinsOnly` selects only those and packs nothing.
    async function selectChanged(dependencyChanges, generatedChanges, { pinsOnly = false } = {}) {
      const pending = staged.filter(record => !selected.has(record.name));
      const metadata = await inParallel(pending, record => inspection.version(record));
      const published = pending.filter((record, index) => {
        if (metadata[index] === null) selected.set(record.name, "unpublished current version");
        return metadata[index] !== null;
      });
      const pinned = [];
      const rewritten = new Set([...dependencyChanges, ...generatedChanges]);
      for (const record of published) pinned.push(await inspection.pinDifference(record, rewritten));
      const packing = pinsOnly ? [] : published.filter((record, index) => !pinned[index]);
      await inspection.packAll(packing);
      const tarballs = [];
      for (const record of packing) tarballs.push(await inspection.pack(record));
      const packed = await inParallel(packing, (record, index) => inspection.compare(record, tarballs[index]));
      const compared = published.map((record, index) => pinned[index] ? { state: "conflict", difference: pinned[index] }
        : packing.includes(record) ? packed[packing.indexOf(record)] : { state: "skip", difference: "" });
      const changed = published.filter((record, index) => compared[index].state !== "skip");
      assertBreakingDeclared(changed.map(record => [record, compared[published.indexOf(record)]]), breaking);
      // A package with a Breaking entry moves to its next line, and the catalog with it whenever one in the release
      // does, so the catalog's version says the release breaks.
      const moving = staged.filter(record => breaking.has(record.name) && (selected.has(record.name) || changed.includes(record)))
        .map(record => record.name);
      const newLine = record => breaking.has(record.name) ? "a **Breaking.** entry under ## Unreleased"
        : record.name === CATALOG_PACKAGE && moving.length ? `the release moves ${moving.join(", ")} to a new line` : "";
      const next = changed.map(record => nextVersion(current.get(record.name), { newLine: Boolean(newLine(record)) }));
      const occupied = await inParallel(changed, (record, index) => inspection.version(record, next[index]));
      for (const [index, record] of changed.entries()) {
        if (occupied[index] !== null) {
          throw new Error(`${record.name}: chosen next version ${next[index]} is already published. Update the checkout before preparing a release.`);
        }
        const { difference } = compared[published.indexOf(record)];
        const file = path.join(record.dir, difference.replace(/^package\//u, ""));
        const reason = dependencyChanges.has(file) ? "dependency update"
          : generatedChanges.has(file) ? "generated artifact change" : "direct content change";
        versions.set(record.name, next[index]);
        selected.set(record.name, newLine(record) ? `${reason}; new line: ${newLine(record)}` : reason);
      }
      return changed.length;
    }

    // The repository's declared prepare command (for JSKIT: catalog self-version and pattern-owner versions), timed.
    const prepareCommand = { runs: 0, ms: 0 };
    async function regenerate() {
      const started = performance.now();
      const generated = await runPrepareCommand(source, config);
      if (config.prepare) { prepareCommand.runs++; prepareCommand.ms += performance.now() - started; }
      return generated;
    }

    // Selection only grows, and each published package can be bumped once. Each round regenerates, then selects the
    // packages that now differ from npm. A bump rewrites its dependents' pins, and a pin's change alone makes a dependent
    // differ from npm: those are bumped, without packing or regenerating, until the pins settle (the manifest files
    // changed since the round's selection then count as dependency updates), and the next round regenerates once.
    let changes = await prepareManifests(staged, versions, source, config);
    for (let round = 0; round <= staged.length; round++) {
      const generated = await regenerate().catch(async error => { await histories; throw error; });
      if (round === 0) await histories;
      if (!await selectChanged(changes, generated)) break;
      if (round === staged.length) throw new Error("Selective release preparation did not converge.");
      changes = new Set();
      do {
        for (const file of await prepareManifests(staged, versions, source, config)) changes.add(file);
      } while (await selectChanged(changes, new Set(), { pinsOnly: true }));
    }
    // Each package this release publishes closes its CHANGELOG.md's "## Unreleased" entries as the version it releases.
    const today = new Date().toISOString().slice(0, 10);
    for (const record of staged) {
      if (selected.has(record.name)) await closeUnreleasedChangelog(record.dir, versions.get(record.name), today);
    }
    await validateReleaseState(staged, source);
    // The lockfile is refreshed on the staged source, before its packages are packed, so every planned tarball,
    // a package holding the lockfile's included, is packed from exactly the files the release commits. A failed
    // refresh applies nothing.
    const updateLockfile = await lockfileNeedsUpdate(staged, source);
    if (!dryRun && updateLockfile) {
      await runNpm(["install", "--package-lock-only", "--ignore-scripts"], { cwd: source });
    }
    const order = topologicalPublishOrder(staged);
    const byName = new Map(staged.map(record => [record.name, record]));
    // A preparation that carries no tarballs to a publish packs only what it compares with npm.
    const plan = await planPublication(order.map(name => byName.get(name)), { inspection, report, packUnpublished: carry });
    const after = await snapshotFiles(source);
    const changedFiles = withoutIgnored(repoRoot, [...new Set([...before.keys(), ...after.keys()])]
      .filter(file => before.get(file) !== after.get(file)));
    for (const record of staged) {
      const old = current.get(record.name);
      const next = versions.get(record.name);
      const selection = selected.get(record.name);
      const state = !selection ? "Keep published" : old === next ? "Keep unpublished" : "New version";
      process.stdout.write(`${state}: ${record.name}@${old}${old !== next ? ` -> ${next}` : ""}${selection ? ` (${selection})` : ""}\n`);
    }
    const missing = plan.filter(entry => entry.state === "publish").length;
    process.stdout.write(`${missing}/${staged.length} packages need publication; ${changedFiles.length} source/generated files would change.\n`);
    if (updateLockfile) process.stdout.write("Lockfile refresh required (package-lock-only; no dependency reinstall).\n");
    if (!dryRun && apply && changedFiles.length) {
      // Fail before applying if another writer changed any of these paths.
      const live = await snapshotFiles(repoRoot);
      for (const file of changedFiles) {
        if (live.get(file) !== before.get(file)) throw new Error(`${file} changed during preparation. Retry after that work finishes.`);
      }
      for (const file of changedFiles) {
        const destination = path.join(repoRoot, file);
        if (!after.has(file)) await rm(destination, { force: true });
        else {
          await mkdir(path.dirname(destination), { recursive: true });
          const stagedFile = path.join(source, file);
          const info = await lstat(stagedFile);
          if (info.isSymbolicLink()) {
            await rm(destination, { force: true });
            await symlink(await readlink(stagedFile), destination);
          } else {
            // A file the checkout has keeps its mode there, as its umask made it, with the staged file's executable bits
            // (the one part of a mode Git records); a new one takes the staged one's.
            const kept = await lstat(destination).then(existing => existing.isFile() ? existing.mode & 0o7777 : null, () => null);
            const executable = (info.mode & 0o100) !== 0;
            await cp(stagedFile, destination);
            await chmod(destination, kept === null ? info.mode & 0o7777 : executable ? kept | (kept & 0o444) >> 2 : kept & ~0o111);
          }
        }
      }
    }
    process.stdout.write(`${dryRun ? "Prepare dry-run complete" : apply ? "Release source prepared" : "Release source checked"}. ${(performance.now() - started).toFixed(0)} ms; ` +
      `${inspection.stats.packed} packs, ${inspection.stats.lookups} registry lookups, ${inspection.stats.downloaded} downloads; ` +
      `${inspection.stats.packReused} packs, ${inspection.stats.metadataReused} lookups, ${inspection.stats.downloadReused} downloads reused.\n`);
    process.stdout.write(`Subprocess time: packing ${inspection.stats.packMs.toFixed(0)} ms, registry metadata ${inspection.stats.lookupMs.toFixed(0)} ms, verified downloads ${inspection.stats.downloadMs.toFixed(0)} ms, ` +
      `prepare command ${prepareCommand.ms.toFixed(0)} ms in ${prepareCommand.runs} runs.\n`);
    const result = { plan: plan.filter(entry => entry.state === "publish"), changedFiles, updateLockfile };
    if (!carry) return result;
    // Each planned tarball, with its package's directory, and the staged files it was packed from.
    result.carried = {
      entries: plan.map(entry => ({ ...entry, dir: toPosixPath(path.relative(source, byName.get(entry.name).dir)) })),
      staged: new Map([...after].map(([file, state]) => [toPosixPath(file), state]))
    };
    result.cleanup = () => rm(directory, { recursive: true, force: true });
    kept = true;
    await rm(source, { recursive: true, force: true });
    return result;
  } finally {
    if (!kept) await rm(directory, { recursive: true, force: true });
  }
}

async function createNpmUserConfig(registry, directory, records = []) {
  const token = String(process.env.NPM_TOKEN || "").trim();
  if (!token) {
    throw new Error("NPM_TOKEN is required for publish.");
  }
  const registryUrl = new URL(registry);
  const registryWithSlash = `${registryUrl.origin}${registryUrl.pathname}`.replace(/\/+$/u, "/");
  const authHost = `${registryUrl.host}${registryUrl.pathname}`.replace(/\/+$/u, "");
  const configPath = path.join(directory, "npmrc");
  const scopes = [...new Set(records.map(record => /^(@[^/]+)\//u.exec(record.name)?.[1]).filter(Boolean))].sort();
  await writeFile(
    configPath,
    `${scopes.map(scope => `${scope}:registry=${registryWithSlash}\n`).join("")}registry=${registryWithSlash}\n//${authHost}/:_authToken=${token}\n`,
    { encoding: "utf8", mode: 0o600 }
  );
  return configPath;
}

// The GitHub repository ("owner/name") origin names, or "" when origin is not on GitHub.
function githubRepository(url) {
  const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/u.exec(String(url || "").trim());
  return match ? match[1] : "";
}

// npm trusted publishing (GitHub Actions OIDC) needs npm 11.5.1 or later.
const TRUSTED_PUBLISHING_NPM = "11.5.1";

/**
 * Refuses a trusted publish anywhere but a GitHub Actions job that can ask for its OIDC identity (`permissions:
 * id-token: write`), with no npm token in its environment (npm would fall back to one) and an npm that publishes
 * through OIDC.
 */
function assertTrustedPublishingEnvironment(repoRoot, env = process.env) {
  for (const name of ["NPM_TOKEN", "NODE_AUTH_TOKEN"]) {
    if (String(env[name] || "").trim()) {
      throw new Error(`--trusted-publishing publishes with GitHub Actions OIDC, never an npm token, and ${name} is set: remove it from the job.`);
    }
  }
  if (env.GITHUB_ACTIONS !== "true") {
    throw new Error("--trusted-publishing runs only in a GitHub Actions job (the publish workflow), whose OIDC identity npm trusts; " +
      "from a maintainer's machine, run jskit-release publish logged in with `npm login`.");
  }
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new Error("--trusted-publishing needs the job's OIDC identity: give the job `permissions: id-token: write`.");
  }
  const version = execFileSync("npm", ["--version"], { cwd: repoRoot, env: npmEnvironment(env), encoding: "utf8", timeout: 120_000 }).trim();
  if (!/^\d+\.\d+\.\d+/u.test(version) || compareVersions(version, TRUSTED_PUBLISHING_NPM) < 0) {
    throw new Error(`npm trusted publishing needs npm ${TRUSTED_PUBLISHING_NPM} or later; this job has npm ${version}.`);
  }
}

// The GitHub repository ("owner/name") a package.json `repository` names, or "".
function manifestRepository(packageJson) {
  const value = typeof packageJson.repository === "string" ? packageJson.repository : packageJson.repository?.url;
  const shorthand = /^(?:github:)?([^/:@\s]+\/[^/:\s]+)$/u.exec(String(value || "").trim());
  return shorthand ? shorthand[1].replace(/\.git$/u, "") : githubRepository(value);
}

/**
 * Refuses, before any upload, packages whose provenance npm would reject: a trusted publish carries provenance, and npm
 * accepts it only when the package's repository.url names the repository the workflow runs in, exactly.
 */
function assertTrustedRepository(records, repoRoot, env = process.env) {
  const repository = String(env.GITHUB_REPOSITORY || "").trim()
    || githubRepository(spawnSync("git", ["remote", "get-url", "origin"], { cwd: repoRoot, encoding: "utf8" }).stdout);
  if (!repository) throw new Error("--trusted-publishing publishes from a GitHub repository, and neither GITHUB_REPOSITORY nor origin names one.");
  const wrong = records.map(record => [record.name, manifestRepository(record.packageJson)]).filter(([, named]) => named !== repository);
  if (wrong.length) {
    throw new Error(`npm trusted publishing publishes provenance, which needs each package's package.json repository.url to name ` +
      `github.com/${repository} exactly, and these do not:\n${wrong.map(([name, named]) => `- ${name} (${named ? `names ${named}` : "no repository"})`)
        .join("\n")}\nSet each one's "repository": { "type": "git", "url": "git+https://github.com/${repository}.git", "directory": "<its folder>" }, ` +
      "prepare and land that release, then publish again.");
  }
}

// One HTTP request of the trusted-publisher check: its status (0 when it never got an answer), its JSON body, and a
// reason to show.
async function requestJson(url, init) {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = null; }
    return { status: response.status, body, reason: `${response.status} ${body?.message || text.slice(0, 200) || response.statusText}` };
  } catch (error) {
    return { status: 0, body: null, reason: error.message };
  }
}

/**
 * Refuses the whole run, before any upload, when npm would not let this job publish one of `names`. npm's publish
 * trades the job's GitHub Actions OIDC token for a publish credential one package at a time (npm's lib/utils/oidc.js:
 * POST <registry>/-/npm/v1/oidc/token/exchange/package/<name>), and when a package's trusted publisher refuses that
 * trade (npm expires an entry no publish used within about two days of its creation) npm goes on without a credential
 * and that upload fails with ENEEDAUTH, after earlier packages were uploaded. The same exchange, made first for every
 * package, uploads nothing; the short-lived credentials it returns are left unused.
 */
async function assertTrustedPublishers(names, registry, env = process.env) {
  const audience = `npm:${new URL(registry).hostname}`;
  const request = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  request.searchParams.append("audience", audience);
  const identity = await requestJson(request, { headers: { Accept: "application/json", Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` } });
  if (!identity.body?.value) {
    throw new Error(`GitHub gave this job no OIDC token for ${audience} (${identity.reason}), so nothing was uploaded: run the publish workflow again.`);
  }
  const results = await Promise.all(names.map(async (name) => [name, await requestJson(
    new URL(`/-/npm/v1/oidc/token/exchange/package/${name.replace("/", "%2f")}`, registry),
    { method: "POST", headers: { Accept: "application/json", Authorization: `Bearer ${identity.body.value}` } })]));
  const failed = results.filter(([, result]) => !result.body?.token);
  if (!failed.length) return;
  throw new Error(`npm would not let this workflow publish ${failed.length} of the ${names.length} packages this release uploads, so nothing ` +
    `was uploaded:\n${failed.map(([name, result]) => `- ${name} (${result.reason}): ${result.status >= 400 && result.status < 500
      ? "recreate its trusted publisher on npmjs.com" : "npm could not be asked; run the publish workflow again"}`).join("\n")}\n`);
}

/**
 * What a commit's CI says, from its GitHub Actions runs on push: "green" when there is at least one and every one
 * completed as success, skipped or neutral; otherwise the reason it is not.
 * @param {{ name?: string, event?: string, status?: string, conclusion?: string | null }[]} runs
 */
function ciVerdict(runs) {
  const pushed = runs.filter((run) => run.event === "push");
  if (!pushed.length) return "no CI run on push has started for this commit yet";
  const running = pushed.filter((run) => run.status !== "completed");
  if (running.length) return `CI is still running (${running.map((run) => run.name).join(", ")})`;
  const red = pushed.filter((run) => !["success", "skipped", "neutral"].includes(run.conclusion));
  if (red.length) return `CI is ${red.map((run) => `${run.conclusion} in ${run.name}`).join(", ")}`;
  return "green";
}

/**
 * What one page of GitHub's runs for a commit says: ciVerdict of its runs, unless GitHub has more runs than the page
 * returned, whose verdict it cannot know (a red or running run may be past the page).
 * @param {{ total_count?: number, workflow_runs?: object[] }} response
 */
function ciRunsVerdict(response) {
  const runs = response?.workflow_runs || [];
  const total = Number(response?.total_count ?? runs.length);
  if (total > runs.length) return `CI has ${total} runs on push for this commit, more than the ${runs.length} one request returned`;
  return ciVerdict(runs);
}

/**
 * Publication refuses a commit whose CI is not green: main's GitHub Actions runs for HEAD must all have passed. A
 * repository with no workflows, or not on GitHub, has no CI to wait for. `override`, a reason in words, publishes
 * anyway and is recorded first as a Git note on HEAD (refs/notes/release-overrides), pushed to origin.
 */
function assertCiGreen(repoRoot, { override = "" } = {}) {
  const repository = githubRepository(git(repoRoot, ["remote", "get-url", "origin"]));
  if (!repository) return;
  const gh = (route) => JSON.parse(execFileSync("gh", ["api", route], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }));
  if (!gh(`repos/${repository}/actions/workflows`).total_count) return;
  const head = git(repoRoot, ["rev-parse", "HEAD"]);
  const verdict = ciRunsVerdict(gh(`repos/${repository}/actions/runs?head_sha=${head}&event=push&per_page=100`));
  if (verdict === "green") return;
  if (!override) {
    throw new Error(`Publish refuses ${head.slice(0, 9)}: ${verdict}. Wait for CI to pass, or publish anyway with ` +
      "--ci-override \"<reason>\", which records the reason on the commit.");
  }
  recordCiOverride(repoRoot, head, `Published while ${verdict}, at ${new Date().toISOString()}: ${override}`);
  process.stdout.write(`Publishing ${head.slice(0, 9)} while ${verdict}; the override is recorded in refs/notes/release-overrides.\n`);
}

// Appends `message` to `head`'s note in refs/notes/release-overrides and pushes the notes to origin. It first takes
// the notes origin holds: a fresh clone has none of them, and its own notes alone are refused as not a fast-forward.
function recordCiOverride(repoRoot, head, message) {
  const ref = "refs/notes/release-overrides";
  if (git(repoRoot, ["ls-remote", "origin", ref])) git(repoRoot, ["fetch", "origin", `+${ref}:${ref}`]);
  git(repoRoot, ["notes", "--ref=release-overrides", "append", "-m", message, head]);
  git(repoRoot, ["push", "origin", ref]);
}

function git(repoRoot, args) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000
  }).trim();
}

// The checkout a release writes from: on `branch` (main for every publish; a
// pin may name another with --branch), clean, and at origin's commit for that
// branch. The tool never switches or resets branches; the caller checks out.
// allowAhead is for a caller that pushes nothing: its local commits stay local,
// so only a checkout missing part of origin's branch is unsafe. anyBranch is for
// a publish that pushes nothing: any branch, or a detached HEAD, whose HEAD is
// origin's commit for `branch`. Returns the current branch ("" when detached).
// intent names the command in each refusal: a pin is refused as a pin, never as a publish.
function assertReleaseCheckout(repoRoot, { allowAhead = false, anyBranch = false, branch = "main", intent = "publish" } = {}) {
  const action = branch !== "main" ? `pin --branch ${branch}` : intent === "pin" ? "pin" : "Publish";
  const current = git(repoRoot, ["branch", "--show-current"]);
  if (!anyBranch && current !== branch) {
    throw new Error(`${action} requires the ${branch} branch.`);
  }
  if (git(repoRoot, ["status", "--porcelain", "--untracked-files=all"])) {
    throw new Error(`${action} requires a clean checkout; commit all release changes first.`);
  }
  const head = git(repoRoot, ["rev-parse", "HEAD"]);
  let remoteHead;
  try {
    remoteHead = git(repoRoot, ["ls-remote", "--exit-code", "origin", `refs/heads/${branch}`]).split(/\s+/u)[0];
  } catch (error) {
    // --exit-code makes a missing branch exit 2; anything else is git's own failure.
    throw new Error(error.status === 2 ? `${action} requires origin to have a ${branch} branch.`
      : `${action} could not read origin's ${branch} branch: ${String(error.stderr || error.message).trim()}`);
  }
  if (head === remoteHead) return current;
  if (!allowAhead) {
    throw new Error(`${action} requires HEAD to match origin's ${branch} branch; ${current === branch
      ? `reconcile and push ${branch} first` : `bring this release onto origin's ${branch} and update this checkout to it first`}.`);
  }
  // A commit this clone never fetched makes git fail, which is also a refusal.
  const contained = spawnSync("git", ["merge-base", "--is-ancestor", remoteHead, "HEAD"], { cwd: repoRoot, stdio: "ignore" });
  if (contained.status !== 0) {
    throw new Error(`pin --no-commit requires HEAD to contain origin's ${branch} branch; this checkout is behind or diverged, so reconcile it first.`);
  }
  return current;
}

function commitAll(repoRoot, message) {
  if (!git(repoRoot, ["status", "--porcelain"])) return false;
  git(repoRoot, ["add", "-A"]);
  git(repoRoot, ["commit", "--quiet", "-m", message]);
  return true;
}

// The branch can move while a release runs, so the commit is replayed on it
// and the push retried.
function commitAndPush(repoRoot, message, branch = "main") {
  if (!commitAll(repoRoot, message)) return false;
  for (let attempt = 1; ; attempt++) {
    const push = spawnSync("git", ["push", "--quiet", "origin", `HEAD:${branch}`], { cwd: repoRoot, encoding: "utf8" });
    if (push.status === 0) break;
    if (attempt >= 3) throw new Error(`git push failed in ${repoRoot}: ${push.stderr || push.stdout}`);
    process.stdout.write(`${path.basename(repoRoot)}: ${branch} moved; rebasing the release commit and retrying\n`);
    git(repoRoot, ["pull", "--quiet", "--rebase", "origin", branch]);
  }
  process.stdout.write(`${path.basename(repoRoot)}: pushed ${git(repoRoot, ["rev-parse", "--short", "HEAD"])} ${message.split("\n")[0]}\n`);
  return true;
}

const RELEASE_SUBJECT = /^Release [^ ]+@\d+\.\d+\.\d+/u;

// The release commit's message: its title names every package and version it releases, and its body lists them, then
// the subjects of the commits since the previous release commit, oldest first (none without a previous one: the
// release then holds the whole history). --grep matches any line of a message, so the subject is checked too.
function releaseCommitMessage(entries, repoRoot) {
  if (!entries.length) return "Refresh release metadata";
  const names = entries.map(entry => `${entry.name}@${entry.version}`);
  const previous = git(repoRoot, ["log", "--format=%H %s", "-E", "--grep=^Release [^ ]+@[0-9]+\\.[0-9]+\\.[0-9]+"])
    .split("\n").find(line => RELEASE_SUBJECT.test(line.slice(line.indexOf(" ") + 1)))?.split(" ")[0];
  const subjects = previous ? git(repoRoot, ["log", "--reverse", "--format=%s", `${previous}..HEAD`]) : "";
  return `Release ${names.join(", ")}\n\n${names.join("\n")}${subjects ? `\n\n${subjects}` : ""}`;
}


// The versions the catalog being published pins (its catalog/packages.json release), but its own.
async function catalogPins(record, entry) {
  const catalog = JSON.parse(await readFile(path.join(record.dir, "catalog", "packages.json"), "utf8"));
  return Object.entries(catalog?.release?.packages || {}).filter(([name]) => name !== entry.name);
}

// Waits until the registry serves every pinned version as its package's latest, as installReleasedPins waits for npm,
// reading several packages at a time, and refuses, naming each one, if it still does not.
// `trusted`: the catalog is not uploaded yet (trusted publishing uploads it under latest after this wait).
async function waitUntilServedAsLatest(pins, inspection, catalog, {
  attempts = Number(process.env.JSKIT_RELEASE_SERVE_ATTEMPTS || 120),
  delayMs = Number(process.env.JSKIT_RELEASE_RETRY_DELAY_MS || 5_000),
  trusted = false
} = {}) {
  let pending = pins;
  for (let attempt = 1; ; attempt++) {
    const serving = await inParallel(pending, ([name]) => inspection.serving(name));
    const unserved = pending.flatMap(([name, version], index) => {
      const { versions, latest } = serving[index];
      return versions.includes(version) && latest === version ? [] : [[name, version, versions.includes(version), latest]];
    });
    if (unserved.length === 0) return;
    if (attempt >= attempts) {
      throw new Error(`${catalog.name}@${catalog.version} ${trusted
        ? "is not uploaded yet: trusted publishing uploads it under latest" : "is published under next; latest moves to it"} once npm serves every ` +
        `version it pins as latest, and it does not serve these yet:\n${
        unserved.map(([name, version, served, latest]) => `- ${name}@${version} (${served ? "served" : "not served"}, latest ${latest ?? "none"})`)
          .join("\n")}\n${trusted
        ? "Run the publish workflow again once npm serves them: the published packages are skipped and the catalog is uploaded under latest."
        : "Rerun the publish once npm serves them: the published packages are skipped and latest then moves to the catalog."}`);
    }
    // Said when the count changes, and about once a minute while it does not.
    if (attempt === 1 || unserved.length !== pending.length || attempt % Math.max(1, Math.round(60_000 / (delayMs || 1))) === 0) {
      process.stdout.write(`npm does not serve ${unserved.length} pinned version(s) as latest yet; retrying in ${Math.round(delayMs / 1000)} s (${attempt}/${attempts})\n`);
    }
    pending = unserved.map(([name, version]) => [name, version]);
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
}

// `jskit update` installs the catalog npm calls latest, so latest names a catalog only once the registry serves every
// version it pins as that package's latest: the catalog goes up under next with the packages, and npm serves it by the
// time a consumer pins its exact version, while latest moves to it only after that wait. A publish whose wait failed
// left the catalog under next; a rerun, which uploads nothing, moves latest to it. A catalog this publish just uploaded
// under next is not yet latest, so only a rerun's asks npm first.
async function moveLatestToCatalog(entry, record, inspection, npmArgs) {
  if (entry.state === "skip" && (await inspection.serving(entry.name)).latest === entry.version) return;
  await waitUntilServedAsLatest(await catalogPins(record, entry), inspection, entry);
  await runNpm(["dist-tag", "add", `${entry.name}@${entry.version}`, "latest", ...npmArgs]);
}

// Trusted publishing moves no dist-tag (npm allows it only to a newer npm, and only where the package's trusted
// publisher allows it), so the catalog goes up under latest once npm serves every version it pins as latest: the same
// guarantee for `jskit update`, which installs the catalog npm calls latest. A catalog a token publish left under next
// is refused, naming the command that moves latest to it.
async function uploadCatalogAsLatest(entry, record, inspection, upload) {
  if (entry.state === "skip") {
    const { latest } = await inspection.serving(entry.name);
    if (latest === entry.version) return;
    throw new Error(`${entry.name}@${entry.version} is published under next and latest names ${latest ?? "no version"}: trusted publishing ` +
      `moves no dist-tag, so move it from a maintainer's machine: npm dist-tag add ${entry.name}@${entry.version} latest`);
  }
  await waitUntilServedAsLatest(await catalogPins(record, entry), inspection, entry, { trusted: true });
  await upload(entry, "latest");
}

// The tarballs preparation packed that this release commit publishes: a package's tarball only when every file under
// its directory is what preparation staged and packed it from (each file Git tracks there has the staged contents and
// mode, and the staged copy has no other file there that Git would track). The commit of an ordinary release is the
// staged tree; one rebased onto work that landed on main meanwhile can differ, and a package it differs in is packed
// again from the checkout, as every package was before. Installed dependencies are not compared: a release does not
// change them.
async function committedTarballs(repoRoot, records, { entries, staged }) {
  const byName = new Map(records.map(record => [record.name, record]));
  const carried = entries.filter(entry => byName.get(entry.name)?.packageJson.version === entry.version);
  const under = (file, dir) => dir === "" || file.startsWith(`${dir}/`);
  const relevant = file => stagedPath(file) && carried.some(entry => under(file, entry.dir));
  const tracked = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repoRoot, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
    .split("\0").filter(Boolean).filter(line => !line.startsWith("160000 ")).map(line => line.slice(line.indexOf("\t") + 1))
    .filter(relevant);
  const states = await inParallel(tracked, file => fileState(path.join(repoRoot, file)), 32);
  const trackedFiles = new Set(tracked);
  const differing = [
    ...tracked.filter((file, index) => states[index] !== staged.get(file)),
    ...withoutIgnored(repoRoot, [...staged.keys()].filter(file => !trackedFiles.has(file) && relevant(file)))
  ].sort();
  const tarballs = new Map();
  for (const entry of carried) {
    const difference = differing.find(file => under(file, entry.dir));
    if (!difference) tarballs.set(entry.name, entry.tarball);
    else process.stdout.write(`${entry.name}@${entry.version}: the release commit's ${difference} differs from what preparation packed; packing it again from the checkout\n`);
  }
  process.stdout.write(`Publishing the tarballs preparation packed for ${tarballs.size}/${records.length} packages: ` +
    "the release commit holds exactly the files they were packed from.\n");
  return tarballs;
}

// Uploads each entry once every entry it requires is up, several at a time: as in one-at-a-time dependency order, npm
// never serves a package before a version it requires. An entry starts as soon as the last entry it requires is up
// (entries are in dependency order, and start in it), not once every upload of an earlier level ended. After a failure
// no further entry starts; the in-flight ones finish and the failure of the earliest entry is thrown.
async function uploadInDependencyOrder(entries, recordsByName, upload) {
  const names = new Set(entries.map(entry => entry.name));
  const required = new Map(entries.map(entry =>
    [entry.name, [...recordsByName.get(entry.name).localDependencies].filter(name => names.has(name))]));
  const up = new Set();
  const waiting = [...entries];
  const running = new Set();
  const failures = [];
  for (;;) {
    while (!failures.length && running.size < REGISTRY_CONCURRENCY) {
      const index = waiting.findIndex(entry => required.get(entry.name).every(name => up.has(name)));
      if (index < 0) break;
      const [entry] = waiting.splice(index, 1);
      const uploading = upload(entry).then(() => { up.add(entry.name); },
        error => { failures.push({ index: entries.indexOf(entry), error }); })
        .finally(() => running.delete(uploading));
      running.add(uploading);
    }
    if (!running.size) break;
    await Promise.race(running);
  }
  if (failures.length) throw failures.sort((left, right) => left.index - right.index)[0].error;
  if (waiting.length) throw new Error(`No upload order puts every package after the packages it requires: ${waiting.map(entry => entry.name).join(", ")}.`);
}

// `carried` (from a publish's preparation) supplies tarballs already packed; publish still rechecks every exact
// version against npm before any upload.
// `trustedPublishing`: npm authenticates each upload with the job's OIDC identity and adds provenance; no token is read.
async function publishRelease(records, { cwd: repoRoot, registry, trustedPublishing = false }, carried = null) {
  // publishCommand holds the one-step path, which pushes, to main; uploading pushes nothing.
  assertReleaseCheckout(repoRoot, { anyBranch: true });
  assertNoOutsidePathDependencies(records, repoRoot);
  await validateReleaseState(records, repoRoot);
  const order = topologicalPublishOrder(records);
  const recordsByName = new Map(records.map((record) => [record.name, record]));
  const directory = await mkdtemp(path.join(tmpdir(), "jskit-release-"));
  try {
    // With NPM_TOKEN, a private configuration holding it; without, the maintainer's own npm login (`npm login`), and
    // npm asks for each upload's 2FA code itself, as packages whose Publishing access disallows tokens require.
    const token = String(process.env.NPM_TOKEN || "").trim();
    let configPath = trustedPublishing || !token ? "" : await createNpmUserConfig(registry, directory, records);
    // Trusted publishing has no login for whoami to show: assertTrustedPublishers checks its OIDC identity instead.
    if (!trustedPublishing && configPath) {
      // A token npm refuses (the packages disallow tokens, or it expired) gives way to the maintainer's own login.
      try {
        await runNpm(["whoami", "--registry", registry, "--userconfig", configPath]);
      } catch {
        process.stdout.write("npm refuses NPM_TOKEN; publishing with your own npm login instead.\n");
        configPath = "";
      }
    }
    const npmArgs = ["--registry", registry, "--workspaces=false", ...(configPath ? ["--userconfig", configPath] : [])];
    if (!trustedPublishing && !configPath) {
      try {
        await runNpm(["whoami", "--registry", registry]);
      } catch (error) {
        throw new Error(`You are not logged in to npm (${error.message}): run \`npm login\`, then publish again; npm asks for a 2FA code at each upload.`);
      }
    }
    const inspection = createPublicationInspection({ directory, registry, configPath });
    const histories = await assertNoNewerVersions(records, inspection);
    const tarballs = carried ? await committedTarballs(repoRoot, records, carried) : new Map();
    const plan = await planPublication(order.map(name => recordsByName.get(name)), { inspection, tarballs });
    const uploading = plan.filter(entry => entry.state !== "skip");
    if (trustedPublishing) {
      assertTrustedRepository(uploading.map(entry => recordsByName.get(entry.name)), repoRoot);
      const created = uploading.filter(entry => !histories.get(entry.name).length).map(entry => entry.name);
      if (created.length) {
        throw new Error(`npm trusted publishing cannot create a package, and npm has never had ${created.join(", ")}: publish its first ` +
          "version from a maintainer's machine (jskit-release publish), add its trusted publisher on npmjs.com, then run the publish workflow again.");
      }
      await assertTrustedPublishers(uploading.map(entry => entry.name), registry);
    }
    for (const entry of uploading) await assertGitModes(entry.tarball, `${entry.name}@${entry.version}`);
    const upload = (entry, tag) => runNpm(["publish", entry.tarball, "--access", "public", "--tag", tag,
      ...(trustedPublishing ? ["--provenance"] : []), ...npmArgs]);
    await uploadInDependencyOrder(uploading.filter(entry => entry.name !== CATALOG_PACKAGE), recordsByName,
      entry => upload(entry, "latest"));
    const catalog = plan.find(entry => entry.name === CATALOG_PACKAGE);
    if (catalog && trustedPublishing) await uploadCatalogAsLatest(catalog, recordsByName.get(CATALOG_PACKAGE), inspection, upload);
    else if (catalog) {
      if (catalog.state !== "skip") await upload(catalog, "next");
      await moveLatestToCatalog(catalog, recordsByName.get(CATALOG_PACKAGE), inspection, npmArgs);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  process.stdout.write("Publish complete.\n");
}

const branchName = branch => branch ? `the ${branch} branch` : "a detached HEAD";

// publish on main: prepare the clean, current checkout, commit and push the
// prepared release, then publish it. On any other branch, or a detached HEAD,
// whose HEAD is origin's main: publish the release HEAD already holds (one that
// `prepare` wrote and that then reached main), so preparing it again changes
// nothing; it bumps, commits and pushes nothing, and refuses a HEAD that still
// needs preparation. A dry run only reports the plan and which of the two runs.
// --trusted-publishing (the publish workflow) always takes the second path, on main too: the workflow pushes nothing,
// so it uploads only a release main already holds, through the job's OIDC identity, once CI passed on that commit.
async function publishCommand(options) {
  const trusted = options.trustedPublishing;
  if (trusted && !options.dryRun) assertTrustedPublishingEnvironment(options.cwd);
  if (options.dryRun) {
    const { plan, changedFiles, updateLockfile } = await prepareRelease({ ...options, report: true });
    if (trusted) {
      const records = new Map((await discoverReleasePackages(options.cwd)).map(record => [record.name, record]));
      assertTrustedRepository(plan.map(entry => records.get(entry.name)).filter(Boolean), options.cwd);
    }
    if (trusted && (changedFiles.length || updateLockfile)) {
      process.stdout.write("Trusted publishing would refuse: HEAD holds no prepared release. Run `jskit-release prepare` on main, commit " +
        "and push the release commit, and run the publish workflow again once its CI passes.\n");
    } else if (!changedFiles.length && !updateLockfile) {
      process.stdout.write("Publish would upload the release HEAD holds: nothing to bump, commit or push, so it runs on any branch " +
        "whose HEAD is origin's main.\n");
    } else {
      process.stdout.write("Publish would prepare, commit and push a release commit to main, then upload it; that runs only on the main branch.\n");
      // The dry run needs no Git checkout; without one there is no branch to name.
      const branch = spawnSync("git", ["branch", "--show-current"], { cwd: options.cwd, encoding: "utf8" });
      if (branch.status === 0 && branch.stdout.trim() !== "main") {
        process.stdout.write(`This checkout is on ${branchName(branch.stdout.trim())}, so publish would refuse: run \`jskit-release prepare\`, bring its changes ` +
          "onto main, update this checkout to origin's main and publish again.\n");
      }
    }
    process.stdout.write("Publish dry-run complete.\n");
    return;
  }
  const branch = assertReleaseCheckout(options.cwd, { anyBranch: true });
  // The publish workflow (--trusted-publishing) publishes without waiting for CI, as the owner asked (17 Dec 2026);
  // a maintainer's own publish still waits for it, or records its --ci-override.
  if (!trusted) assertCiGreen(options.cwd, { override: options.ciOverride });
  const held = branch !== "main" || trusted;
  const prepared = await prepareRelease({ ...options, carry: true, apply: !held });
  try {
    if (held) {
      const { changedFiles } = prepared;
      const shown = changedFiles.slice(0, 5).join(", ") + (changedFiles.length > 5 ? ` and ${changedFiles.length - 5} more` : "");
      if (changedFiles.length && trusted) {
        throw new Error(`Trusted publishing uploads only a release HEAD already holds, and preparing it would change ${changedFiles.length} ` +
          `file(s) (${shown}): run \`jskit-release prepare\` on main, commit and push the release commit, and run the publish workflow ` +
          "again once its CI passes.");
      }
      if (changedFiles.length) {
        throw new Error(`Publish on ${branchName(branch)} uploads only a release HEAD already holds, and preparing it would change ` +
          `${changedFiles.length} file(s) (${shown}): run \`jskit-release prepare\`, bring its changes onto main, update this checkout to ` +
          "origin's main and publish again; or publish from the main branch, which prepares, commits and pushes the release itself.");
      }
    } else commitAndPush(options.cwd, releaseCommitMessage(prepared.plan, options.cwd));
    await publishRelease(await discoverReleasePackages(options.cwd), options, prepared.carried);
  } finally {
    await prepared.cleanup();
  }
}

// npm cannot move exactly pinned packages that require each other in
// lockstep (assistant-core and assistant-runtime, say): the locked old
// versions still demand the old peers, and install stops with ERESOLVE.
// Forgetting only the pinned packages' lock entries lets npm resolve them
// afresh while every other locked dependency stays as it was.
async function forgetPinnedLockEntries(repoRoot, names) {
  const lockPath = path.join(repoRoot, "package-lock.json");
  let lock;
  try {
    lock = JSON.parse(await readFile(lockPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const key of Object.keys(lock.packages || {})) {
    const name = key.split("node_modules/").at(-1);
    if (key.includes("node_modules/") && names.has(name)) delete lock.packages[key];
  }
  await writeFile(lockPath, serializeJson(lock), "utf8");
}

// npm can take minutes to serve a just-published version everywhere. A retry reads the registry through a throwaway
// cache: --prefer-online still reuses a cached package list that predates the release (observed in a real deploy),
// and cleaning the operator's own cache instead made every later install download everything again.
async function installReleasedPins(repoRoot, { attempts = 20, delayMs = Number(process.env.JSKIT_RELEASE_RETRY_DELAY_MS || 10_000) } = {}) {
  for (let attempt = 1; ; attempt++) {
    const cache = attempt > 1 ? await mkdtemp(path.join(tmpdir(), "jskit-pin-cache-")) : "";
    let result;
    try {
      result = spawnSync("npm", ["install", "--no-audit", "--no-fund", "--prefer-online", ...(cache ? ["--cache", cache] : [])],
        { cwd: repoRoot, encoding: "utf8", env: npmEnvironment() });
    } finally {
      if (cache) await rm(cache, { recursive: true, force: true });
    }
    if (result.status === 0) return;
    const output = `${result.stdout || ""}${result.stderr || ""}`;
    if (!/ETARGET|notarget|E404/u.test(output) || attempt >= attempts) {
      process.stderr.write(output);
      throw new Error(`npm install failed in ${repoRoot}.`);
    }
    process.stdout.write(`npm does not serve the new versions yet; retrying in ${Math.round(delayMs / 1000)} s (${attempt}/${attempts})\n`);
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
}

const PIN_COMMIT_MESSAGE = "Consume released packages";

const CATALOG = "@jskit-ai/jskit-catalog";

/** Whether the repository's own manifest declares the JSKIT catalog, whose block its AGENTS.md carries. */
async function declaresCatalog(repoRoot) {
  const manifest = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
  return Boolean(manifest.dependencies?.[CATALOG] || manifest.devDependencies?.[CATALOG] || manifest.optionalDependencies?.[CATALOG]);
}

// A catalog app's JSKIT version is one value, its root's exact @jskit-ai/jskit-catalog version, and every other
// @jskit-ai/* entry copies that catalog's version of its package. The pin of a release that publishes the catalog writes
// them with the released catalog's own writer, the planProjectUpdate that its jskit update runs, from the --from
// checkout's catalog, so the two never disagree: the root's catalog and each entry in the root and its workspace modules
// become that catalog's exact versions, and what the update refuses (an unknown or private JSKIT package, an import of a
// retired one) stops the pin before any change.
async function planCatalogPins(repoRoot, catalogRecord, versions) {
  const catalog = JSON.parse(await readFile(path.join(catalogRecord.dir, "catalog", "packages.json"), "utf8"));
  const stale = Object.entries(catalog?.release?.packages || {}).filter(([name, version]) => versions.get(name) !== version);
  if (stale.length) {
    throw new Error(`${catalogRecord.dir}/catalog/packages.json lists ${stale.map(([name, version]) => `${name}@${version}`).join(", ")}, ` +
      "which the release's packages do not have: the checkout's catalog was not regenerated for this release, so the pin moved nothing.");
  }
  const writer = path.join(catalogRecord.dir, "scripts", "project-packages.mjs");
  const { planProjectUpdate } = await import(pathToFileURL(writer).href);
  if (typeof planProjectUpdate !== "function") {
    throw new Error(`${writer} has no planProjectUpdate, the writer of an app's JSKIT versions that jskit update runs, so the pin moved nothing.`);
  }
  const plan = await planProjectUpdate({ projectRoot: repoRoot, catalog });
  if (!Array.isArray(plan.manifests)) {
    throw new Error(`${writer}'s planProjectUpdate names no app modules (manifests), the set jskit update and jskit check read, ` +
      "so the pin moved nothing: pin from a JSKIT checkout whose catalog writer names them.");
  }
  return plan;
}

/** Runs a step of the pin on the installed versions, showing its output; a failure stops the pin before its commit. */
function runPinStep(repoRoot, name, argv, env = process.env) {
  const ran = spawnSync(argv[0], argv.slice(1), { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env });
  const output = `${ran.stdout || ""}${ran.stderr || ""}`.trim();
  if (ran.error || ran.status !== 0) {
    throw new Error(`${name} ${ran.error ? `could not start (${ran.error.message})`
      : `failed with exit code ${ran.status ?? ran.signal}`}, so the pin was not committed.${output ? ` ${output}` : ""}`);
  }
  if (output) process.stdout.write(`${output}\n`);
}

/** The installed catalog's `jskit agents`, so the pin commit carries the block its `jskit check` asks AGENTS.md for. */
async function writeInstalledAgentsBlock(repoRoot) {
  const catalogRoot = path.join(repoRoot, "node_modules", ...CATALOG.split("/"));
  const manifest = await readFile(path.join(catalogRoot, "package.json"), "utf8").catch(error => {
    throw new Error(`${CATALOG} is not installed in ${repoRoot} (${error.message}), so the pin was not committed.`);
  });
  const { bin } = JSON.parse(manifest);
  process.stdout.write(`${path.basename(repoRoot)}: writing the installed catalog's JSKIT block in AGENTS.md (jskit agents)\n`);
  runPinStep(repoRoot, "jskit agents", [process.execPath, path.join(catalogRoot, typeof bin === "string" ? bin : bin.jskit), "agents"]);
}

// pin: make every dependency on a package published from the given
// repositories follow that package's current version, keeping ^/~ (in a
// catalog app, every @jskit-ai/* entry the released catalog's exact version
// instead: planCatalogPins), then
// install, write the installed catalog's JSKIT block in AGENTS.md when the
// repository declares @jskit-ai/jskit-catalog (jskit agents), commit and push.
// --branch <name> pins that branch instead of main (a project starter kept on
// its own branch, say): the checkout must be on it and current with origin's,
// and the commit is pushed to it.
// --no-commit stops after the install, leaving the edits for the caller to
// build from and discard (a deploy rehearsal, or a release clone proving
// unpushed commits on the new versions). It pushes nothing, so it also accepts
// a checkout ahead of origin's branch; a real pin would push those commits.
// --no-push commits the pin but pushes nothing, for a caller that pushes the
// commit elsewhere first (a deploy proves it on a candidate branch, then moves
// the branch to it). Its commit sits directly on origin's branch, so the
// checkout must match origin's branch exactly.
async function pinCommand({ cwd: repoRoot, from, dryRun, noCommit, noPush, branch }) {
  const versions = new Map();
  let catalogRecord = null;
  for (const dir of from) {
    for (const record of await discoverReleasePackages(dir)) {
      versions.set(record.name, record.packageJson.version);
      if (record.name === CATALOG) catalogRecord = record;
    }
  }
  const { afterPin } = await releaseConfig(repoRoot);
  if (!dryRun) assertReleaseCheckout(repoRoot, { allowAhead: noCommit, branch, intent: "pin" });
  const redundant = await redundantReleaseManifests(repoRoot, await readJsonFile(path.join(repoRoot, "package.json")));
  if (redundant.length) process.stdout.write(`${path.basename(repoRoot)}: ${formatRedundantReleaseManifests(redundant)}\n`);
  // A catalog app's modules are the catalog writer's (its plan's manifests), the set its jskit update and jskit check
  // read, and its @jskit-ai/* entries are that writer's alone; the other released packages follow below.
  const plan = catalogRecord && await declaresCatalog(repoRoot) ? await planCatalogPins(repoRoot, catalogRecord, versions) : null;
  const discovered = plan
    ? await Promise.all(plan.manifests.map(async file => ({ packageJsonPath: file, packageJson: await readJsonFile(file) })))
    : await discoverManifests(repoRoot);
  const manifests = new Map(discovered.map(manifest => [path.resolve(manifest.packageJsonPath), { ...manifest, contents: null, changes: [] }]));
  let followed = versions;
  if (plan) {
    for (const update of plan.updates) {
      const file = path.resolve(update.manifest.absolutePath);
      const manifest = manifests.get(file) || { packageJsonPath: file, changes: [] };
      manifests.set(file, { ...manifest, packageJson: JSON.parse(update.contents), contents: update.contents,
        changes: [...manifest.changes, ...update.changes] });
    }
    followed = new Map([...versions].filter(([name]) => !name.startsWith("@jskit-ai/")));
  }
  const changes = [];
  for (const manifest of manifests.values()) {
    if (updatePackageDependencyVersions(manifest.packageJson, followed, manifest.changes)) manifest.contents = serializeJson(manifest.packageJson);
    if (manifest.contents === null) continue;
    const relative = toPosixPath(path.relative(repoRoot, manifest.packageJsonPath));
    changes.push(...manifest.changes.map(change => `${relative}: ${change}`));
    if (!dryRun) await writeFile(manifest.packageJsonPath, manifest.contents, "utf8");
  }
  if (!changes.length) {
    process.stdout.write(`${path.basename(repoRoot)}: pins already match the released versions\n`);
    return;
  }
  for (const change of changes) process.stdout.write(`${path.basename(repoRoot)}: ${change}\n`);
  // Shown as its argv, one line however its arguments are written.
  const after = JSON.stringify(afterPin);
  const catalog = await declaresCatalog(repoRoot);
  if (dryRun) {
    if (catalog) {
      process.stdout.write(`${path.basename(repoRoot)}: would write the installed catalog's JSKIT block in AGENTS.md (jskit agents) after the install\n`);
    }
    if (afterPin.length) process.stdout.write(`${path.basename(repoRoot)}: would run ${after} after the install (jskitRelease.afterPin)\n`);
    process.stdout.write("Pin dry-run complete.\n");
    return;
  }
  await forgetPinnedLockEntries(repoRoot, new Set(versions.keys()));
  await installReleasedPins(repoRoot);
  if (catalog) await writeInstalledAgentsBlock(repoRoot);
  if (afterPin.length) {
    // The repository's own step on the versions just installed; whatever it changes is committed with the pins.
    process.stdout.write(`${path.basename(repoRoot)}: running ${after} (jskitRelease.afterPin)\n`);
    const bin = path.join(repoRoot, "node_modules", ".bin");
    runPinStep(repoRoot, `jskitRelease.afterPin ${after}`, afterPin,
      { ...process.env, PATH: process.env.PATH ? `${bin}${path.delimiter}${process.env.PATH}` : bin });
  }
  if (noCommit) {
    process.stdout.write(`${path.basename(repoRoot)}: pins installed; not committed\n`);
    return;
  }
  if (noPush) {
    commitAll(repoRoot, PIN_COMMIT_MESSAGE);
    process.stdout.write(`${path.basename(repoRoot)}: committed ${git(repoRoot, ["rev-parse", "--short", "HEAD"])} ${PIN_COMMIT_MESSAGE} on ${branch}; not pushed\n`);
    return;
  }
  commitAndPush(repoRoot, PIN_COMMIT_MESSAGE, branch);
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.intent === "prepare") {
    const { plan, changedFiles } = await prepareRelease(options);
    // What the commit of the prepared files is called, as publish's own release commit would be.
    if (!options.dryRun && changedFiles.length) process.stdout.write(`Release commit message:\n${releaseCommitMessage(plan, options.cwd)}\n`);
  }
  else if (options.intent === "publish") await publishCommand(options);
  else await pinCommand(options);
}

export {
  assertNoOutsidePathDependencies,
  ciVerdict,
  recordCiOverride,
  assertReleaseCheckout,
  collectPublishDependencies,
  collectPatternPackageJsonPaths,
  collectVersionMismatches,
  commitAndPush,
  discoverManifests,
  discoverReleasePackages,
  main,
  nextVersion,
  parseArgs,
  topologicalPublishOrder,
  updatePackageDependencyVersions,
  updatePatternPackageJsonContents,
  validateReleaseState
};
