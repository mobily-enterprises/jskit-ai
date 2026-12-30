import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkAgentsBlock, formatAgentsBlockReport } from "./agents-block.mjs";
import { checkCapacitor, formatCapacitorReport } from "./capacitor.mjs";
import { checkDataAccess, formatDataAccessReport } from "./data-access.mjs";
import { checkManifestCapabilities, formatManifestCapabilitiesReport } from "./manifest-capabilities.mjs";
import { checkMaterial3, formatMaterial3Report } from "./material3.mjs";
import { checkMissingImports, formatMissingImportsReport } from "./missing-imports.mjs";
import { checkPackageNix, formatPackageNixReport } from "./package-nix.mjs";
import { checkProject } from "./project-packages.mjs";
import { checkServerPaths, formatServerPathsReport } from "./server-paths.mjs";
import { checkServerSetup, formatServerSetupReport } from "./server-setup.mjs";
import { checkTestRuns, formatTestRunsReport } from "./testing/runs.mjs";
import { checkTestSources, formatTestSourcesReport } from "./testing/sources.mjs";

// Plain `jskit check`, the app's JSKIT check: every rule, on the catalog this copy of JSKIT carries. `jskit verify` runs
// it first.

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CATALOG_PATH = path.join(PACKAGE_ROOT, "catalog", "packages.json");

/** The check as a pass records it: the command and the catalog whose rules and versions it checked. */
export const PROJECT_CHECK = Object.freeze({
  command: "jskit check",
  catalog: JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")).version
});

/**
 * Runs every rule of plain `jskit check` on the app.
 * @param {{ projectRoot: string, additionalManifests?: string[] }} options
 * @returns {Promise<{ ok: boolean, report: string }>} whether it passed, and its report: each rule's line, a failing
 *   rule's findings with their fixes
 */
export async function runProjectCheck({ projectRoot, additionalManifests }) {
  const catalog = JSON.parse(await readFile(CATALOG_PATH, "utf8"));
  const result = await checkProject({ projectRoot, additionalManifests, checkInstalled: true, catalog });
  const ui = await checkMaterial3({ projectRoot });
  const tests = await checkTestRuns({ projectRoot, manifests: result.manifests });
  const sources = await checkTestSources({ projectRoot });
  const data = await checkDataAccess({ projectRoot });
  const imports = await checkMissingImports({ projectRoot });
  const capabilities = await checkManifestCapabilities({ projectRoot, manifests: result.manifests });
  const nixPackage = await checkPackageNix({ projectRoot });
  const agents = await checkAgentsBlock({ projectRoot });
  const server = await checkServerSetup({ projectRoot });
  const pages = await checkServerPaths({ projectRoot });
  const capacitor = await checkCapacitor({
    projectRoot,
    catalog,
    manifests: result.manifests,
    declaredPackageIds: new Set(result.declarations.map((entry) => entry.packageId))
  });
  // The data rules first: a graph that fails on many pin versions would otherwise bury them.
  const reports = [
    formatDataAccessReport(data),
    result.ok
      ? `JSKIT project graph is coordinated across ${result.manifests.length} manifest(s) and ` +
        `${result.installations.length} resolved package installation(s).`
      : `JSKIT project graph is inconsistent:\n- ${result.issues.join("\n- ")}`,
    formatMissingImportsReport(imports),
    formatMaterial3Report(ui),
    formatTestRunsReport(tests),
    formatTestSourcesReport(sources),
    formatManifestCapabilitiesReport(capabilities),
    formatPackageNixReport(nixPackage),
    formatAgentsBlockReport(agents),
    formatServerSetupReport(server),
    formatServerPathsReport(pages),
    formatCapacitorReport(capacitor)
  ].filter(Boolean);
  const ok = [result, imports, ui, tests, sources, data, capabilities, nixPackage, agents, server, pages, capacitor].every(({ ok: passed }) => passed);
  return { ok, report: reports.join("\n") };
}
