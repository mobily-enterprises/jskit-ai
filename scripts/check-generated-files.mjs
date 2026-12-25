import { readFile, readdir, stat } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_DOCS_OUTPUT_PATHS } from "./agent-docs-outputs.mjs";
import { validateGeneratedReferencePaths } from "./check-generated-reference-paths.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GENERATED_PATHS = Object.freeze([
  ...AGENT_DOCS_OUTPUT_PATHS.map((outputPath) => path.relative(REPO_ROOT, outputPath).split(path.sep).join("/")),
  "tooling/jskit-catalog/catalog/packages.json"
]);
const GENERATORS = Object.freeze([
  "tooling/jskit-catalog/scripts/build-catalog.mjs",
  "scripts/build-agent-docs.mjs"
]);

async function collectFiles(absolutePath, relativePath, files) {
  let entryStat;
  try {
    entryStat = await stat(absolutePath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return;
    }
    throw error;
  }

  if (entryStat.isFile()) {
    files.set(relativePath, await readFile(absolutePath));
    return;
  }
  if (!entryStat.isDirectory()) {
    return;
  }

  for (const entry of await readdir(absolutePath, { withFileTypes: true })) {
    await collectFiles(
      path.join(absolutePath, entry.name),
      path.posix.join(relativePath.split(path.sep).join("/"), entry.name),
      files
    );
  }
}

async function snapshotGeneratedFiles(repoRoot = REPO_ROOT) {
  const files = new Map();
  for (const relativePath of GENERATED_PATHS) {
    await collectFiles(path.join(repoRoot, relativePath), relativePath, files);
  }
  return files;
}

function changedGeneratedPaths(before, after) {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths]
    .filter((relativePath) => {
      const previous = before.get(relativePath);
      const current = after.get(relativePath);
      return !previous || !current || !previous.equals(current);
    })
    .sort();
}

// A release closes a package's "## Unreleased" entries as "## <version> - <date>" (tooling/jskit-release's
// closeUnreleasedChangelog), so between releases a package's version is its newest heading and Unreleased holds only what
// is not released yet. A version newer than the newest heading while Unreleased holds entries means a release left
// them open: they would read as the next release's notes beside the entries that replaced them.
const VERSION_HEADING = /^## (\d+)\.(\d+)\.(\d+)(?:\s|$)/u;

function compareVersions(left, right) {
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

function changelogVersionProblem({ name, version, changelog }) {
  const lines = changelog.split("\n");
  const start = lines.findIndex((line) => /^## Unreleased\s*$/iu.test(line));
  if (start < 0) return null;
  const next = lines.findIndex((line, index) => index > start && /^## /u.test(line));
  if (!lines.slice(start + 1, next < 0 ? lines.length : next).some((line) => line.trim())) return null;
  const current = /^(\d+)\.(\d+)\.(\d+)/u.exec(String(version || ""));
  if (!current) return null;
  const newest = lines
    .map((line) => VERSION_HEADING.exec(line))
    .filter(Boolean)
    .map((match) => match.slice(1, 4).map(Number))
    .sort(compareVersions)
    .at(-1);
  const released = current.slice(1, 4).map(Number);
  if (newest && compareVersions(released, newest) <= 0) return null;
  return `${name}: version ${version} is newer than its newest CHANGELOG heading, ${newest ? newest.join(".") : "none"}, ` +
    `while "## Unreleased" holds entries. Move the entries ${version} already released under "## ${version} - <date>" ` +
    `below "## Unreleased", and keep only the entries not released yet under "## Unreleased".`;
}

async function changelogProblems(repoRoot = REPO_ROOT) {
  const problems = [];
  for (const parent of ["packages", "tooling"]) {
    let entries;
    try {
      entries = await readdir(path.join(repoRoot, parent), { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      const directory = path.join(repoRoot, parent, entry.name);
      let changelog;
      let manifest;
      try {
        changelog = await readFile(path.join(directory, "CHANGELOG.md"), "utf8");
        manifest = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        throw error;
      }
      const problem = changelogVersionProblem({ name: `${parent}/${entry.name}`, version: manifest.version, changelog });
      if (problem) problems.push(problem);
    }
  }
  return problems;
}

function runGenerators(repoRoot = REPO_ROOT, { quiet = false } = {}) {
  for (const scriptPath of GENERATORS) {
    const result = spawnSync(process.execPath, [scriptPath], {
      cwd: repoRoot,
      stdio: quiet ? "pipe" : "inherit",
      encoding: "utf8"
    });
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      throw new Error(`${scriptPath} failed with exit code ${result.status}. ${result.stderr || result.stdout || ""}`);
    }
  }
}

async function main() {
  const before = await snapshotGeneratedFiles();
  runGenerators();
  await validateGeneratedReferencePaths({ repoRoot: REPO_ROOT });
  const changedPaths = changedGeneratedPaths(before, await snapshotGeneratedFiles());
  const changelogs = await changelogProblems();
  if (changelogs.length > 0) {
    process.stderr.write("CHANGELOG entries a release left under \"## Unreleased\":\n");
    for (const problem of changelogs) {
      process.stderr.write(`- ${problem}\n`);
    }
    process.exitCode = 1;
  }

  if (changedPaths.length === 0) {
    process.stdout.write("Generated files are deterministic and current.\n");
    return;
  }

  process.stderr.write("Generated files changed during deterministic regeneration:\n");
  for (const relativePath of changedPaths) {
    process.stderr.write(`- ${relativePath}\n`);
  }
  process.stderr.write("Review and commit the refreshed generated outputs.\n");
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // `--regenerate` is the release prepare command (package.json jskitRelease.prepare):
  // it rebuilds the catalog and agent docs for the prepared version graph.
  if (process.argv.includes("--regenerate")) runGenerators(REPO_ROOT, { quiet: true });
  else await main();
}

export {
  changedGeneratedPaths,
  changelogProblems,
  changelogVersionProblem,
  runGenerators,
  snapshotGeneratedFiles
};
