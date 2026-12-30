import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

// A package's CHANGELOG.md "## Unreleased" section, as a release reads it: whether it declares a breaking change, which
// moves the package to its next line, and its closing as the version the release publishes.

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

export { assertBreakingDeclared, closeUnreleasedChangelog, unreleasedBreaking };
