// The package browser test files, `*.browser.test.js`: Playwright specs (each imports tooling/testUtils/browserTest.mjs),
// which `npm run test:browser` (`playwright test`, the root playwright.config.mjs) runs, and each of which declares its
// CI group as a Playwright tag on its tests (`{ tag: "@shell-web-browser-integration" }`). A CI step names its tags
// (`npx playwright test --grep @tag`), never a list of files, so a new browser test file joins the step that selects its
// group; check:ci refuses a browser test file no CI step selects, one still written for node:test, and a spec that
// compares a JSKIT_* switch with "1" (a spec runs whenever Playwright selects it).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packageTestFiles } from "./test-sqlite.mjs";

const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const BROWSER_RUN = /\.browser\.test\.js$/u;
const SWITCH = /process\.env\.(JSKIT_[A-Z0-9_]+)\s*[!=]==\s*"1"/gu;
const NODE_TEST = /\bfrom\s+["']node:test["']/u;
// A Playwright tag that names a spec's CI group: `tag: "@name"`, or each name of `tag: ["@one", "@two"]`.
const TAG_LIST = /\btag:\s*(\[[^\]]*\]|["'][^"']*["'])/gu;
const TAG = /@[a-z0-9-]+/gu;

// The tags whose tests run only where their switch is "1" (playwright.config.mjs leaves them out of every other run):
// the Material 3 baselines, whose screenshots are taken on CI's Chromium, which `npm run test:material-baselines` checks
// and `npm run material-baselines:accept` rewrites.
const OPT_IN_TAGS = Object.freeze({ "@material-baselines": "JSKIT_MATERIAL_BASELINES" });

/**
 * The package test files `keep` keeps, relative to the repository and sorted, each with the JSKIT_* switches it compares
 * with "1", the Playwright tags it declares, and its runner: "node" for a file that imports node:test, else "playwright".
 */
function switchedFiles(keep, rootDir) {
  return packageTestFiles(keep, rootDir).map((file) => {
    const source = readFileSync(path.join(rootDir, file), "utf8");
    return {
      file,
      runner: NODE_TEST.test(source) ? "node" : "playwright",
      switches: [...new Set([...source.matchAll(SWITCH)].map((match) => match[1]))].sort(),
      tags: [...new Set([...source.matchAll(TAG_LIST)].flatMap((match) => match[1].match(TAG) ?? []))].sort()
    };
  });
}

/** Every package browser test file, relative to the repository and sorted, with its runner, switches and tags (switchedFiles). */
function browserTestFiles(rootDir = ROOT_DIR) {
  return switchedFiles((entry) => BROWSER_RUN.test(entry), rootDir);
}

/** The package test files that are not browser test files yet compare a JSKIT_* switch with "1": no run sets one. */
function switchedOtherTestFiles(rootDir = ROOT_DIR) {
  return switchedFiles((entry) => !BROWSER_RUN.test(entry), rootDir).filter(({ switches }) => switches.length > 0);
}

export { OPT_IN_TAGS, browserTestFiles, switchedOtherTestFiles };
