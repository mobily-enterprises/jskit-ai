// The package browser test files, `*.browser.test.js`. Each is a Playwright spec (it imports
// tooling/testUtils/browserTest.mjs), which `npm run test:browser` (`playwright test`, the root playwright.config.mjs)
// runs, and which declares its CI group as a Playwright tag on its tests (`{ tag: "@shell-web-browser-integration" }`); or
// a node:test file not yet converted, which skips unless its own JSKIT_* switch is "1" (process.env.JSKIT_X === "1", or
// !== "1" in its skip), and which `npm run test:browser:node` runs when the environment sets its switches. A CI step
// names its tags (`npx playwright test --grep @tag`) or its switches, never a list of files, so a new browser test file
// joins the step that selects its group; check:ci refuses a browser test file no CI step selects.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { packageTestFiles } from "./test-sqlite.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const JSKIT_CLI = path.join(ROOT_DIR, "tooling", "jskit-catalog", "scripts", "jskit.mjs");
const BROWSER_RUN = /\.browser\.test\.js$/u;
const SWITCH = /process\.env\.(JSKIT_[A-Z0-9_]+)\s*[!=]==\s*"1"/gu;
const NODE_TEST = /\bfrom\s+["']node:test["']/u;
// A Playwright tag that names a spec's CI group: `tag: "@name"`, or each name of `tag: ["@one", "@two"]`.
const TAG_LIST = /\btag:\s*(\[[^\]]*\]|["'][^"']*["'])/gu;
const TAG = /@[a-z0-9-]+/gu;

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

/** The package test files that are not browser test files yet compare a JSKIT_* switch with "1": no run runs what it turns on. */
function switchedOtherTestFiles(rootDir = ROOT_DIR) {
  return switchedFiles((entry) => !BROWSER_RUN.test(entry), rootDir).filter(({ switches }) => switches.length > 0);
}

/** The browser test files still written for node:test, which playwright.config.mjs leaves to `npm run test:browser:node`. */
function nodeBrowserTestFiles(rootDir = ROOT_DIR) {
  return browserTestFiles(rootDir).filter(({ runner }) => runner === "node").map(({ file }) => file);
}

/** The node:test browser test files whose switches are all "1" in environment. */
function switchedBrowserTestFiles(environment, rootDir = ROOT_DIR) {
  return browserTestFiles(rootDir)
    .filter(({ runner, switches }) => runner === "node" && switches.length > 0 && switches.every((name) => environment[name] === "1"))
    .map(({ file }) => file);
}

function main() {
  const files = switchedBrowserTestFiles(process.env);
  if (files.length < 1) {
    const switches = [...new Set(browserTestFiles().filter(({ runner }) => runner === "node").flatMap(({ switches }) => switches))].sort();
    throw new Error(`test:browser:node found no node:test browser test file whose switch is set: set one of ${switches.join(", ")} to "1".`);
  }
  process.stderr.write(`test:browser:node: ${files.length} node:test package browser test file(s).\n`);
  const run = spawnSync(process.execPath, [JSKIT_CLI, "test", ...files], { cwd: ROOT_DIR, stdio: "inherit" });
  process.exitCode = run.status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  main();
}

export { browserTestFiles, nodeBrowserTestFiles, switchedBrowserTestFiles, switchedOtherTestFiles };
