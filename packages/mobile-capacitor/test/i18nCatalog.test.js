import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateI18nCatalogContract } from "../../../tooling/test-support/i18nCatalogContract.mjs";

const TEST_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIRECTORY, "..", "..", "..");

test("mobile-capacitor English catalog matches its source", () => {
  const { problems } = evaluateI18nCatalogContract({
    repoRoot: REPO_ROOT,
    packageDir: path.join(REPO_ROOT, "packages", "mobile-capacitor"),
    // The fetch-restore symbol and the app shortcuts' storage key share the jskit.mobile prefix but are not message
    // keys.
    nonMessageLiterals: ["jskit.mobile.capacitor.restoreFetch", "jskit.mobile.appShortcuts.paths"]
  });
  assert.deepEqual(problems, []);
});
