// The packages' tests as `npm run verify` runs them: one pool (jskit test's runTestPool) of every workspace's test files
// and the SQLite run's, as many at once as the machine's test budget allows, so the run takes about its files' summed
// time over the budget instead of one package's run after another (a package of five long files ran alone for minutes
// while the other slots idled). A workspace whose `test` script is `jskit test [files or globs]` gives the files that
// script would run, each run in the workspace's directory with npm's PATH for it, as `npm test` there runs them;
// test:sqlite's files run from the repository with DB_CLIENT unset, as `npm run test:sqlite` runs them. A workspace whose
// test script is anything else fails the run before any file runs, since the pool cannot run its tests as its script
// does and leaving them out would drop them. A workspace with no test script has none to run, as for
// `npm --workspaces --if-present test`.
import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { runTestPool } from "../tooling/jskit-catalog/scripts/testing/command.mjs";
import { runKnexTestFiles } from "./test-sqlite.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
// `jskit test`, then files and globs only: no variable, quote, redirection or second command.
const JSKIT_TEST_SCRIPT = /^jskit test((?:\s+[\w@./*{},+-]+)*)$/u;

/** npm's PATH for a script of the workspace in `directory`: each node_modules/.bin from it up to the repository's. */
function workspacePath(rootDir, directory, inherited) {
  const bins = [];
  for (let current = directory; ; current = path.dirname(current)) {
    bins.push(path.join(current, "node_modules", ".bin"));
    if (current === rootDir || current === path.dirname(current)) break;
  }
  return [...bins, inherited].filter(Boolean).join(path.delimiter);
}

/**
 * The pool's group for each workspace with a test script, by directory: its name (the directory), directory, the
 * files and globs its `jskit test` script names, and npm's PATH for it.
 * @returns {Array<{ name: string, cwd: string, args: string[], env: { PATH: string } }>}
 */
function workspaceTestGroups(rootDir = ROOT_DIR, env = process.env) {
  const root = path.resolve(rootDir);
  const { workspaces = [] } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  // npm leaves out node_modules folders the patterns match.
  const directories = [...new Set(workspaces.flatMap((pattern) => globSync(pattern, { cwd: root })))]
    .filter((directory) => !directory.split(path.sep).includes("node_modules") && existsSync(path.join(root, directory, "package.json")))
    .sort();
  const groups = [];
  const problems = [];
  for (const directory of directories) {
    const script = JSON.parse(readFileSync(path.join(root, directory, "package.json"), "utf8")).scripts?.test;
    if (script === undefined) continue;
    const match = JSKIT_TEST_SCRIPT.exec(String(script).trim());
    if (!match) {
      problems.push(`${directory}'s test script, \`${script}\`, is not \`jskit test [files or globs]\`, so the pool cannot ` +
        "run its tests as `npm test` there does: make it one.");
      continue;
    }
    const cwd = path.join(root, directory);
    groups.push({ name: directory.split(path.sep).join("/"), cwd, args: match[1].trim().split(/\s+/u).filter(Boolean),
      env: { PATH: workspacePath(root, cwd, env.PATH) } });
  }
  if (problems.length > 0) throw new Error(`test:packages:\n- ${problems.join("\n- ")}`);
  return groups;
}

/** The SQLite run's group: test:sqlite's files, run from the repository with DB_CLIENT unset. */
function sqliteTestGroup(rootDir = ROOT_DIR) {
  return { name: "test:sqlite", cwd: path.resolve(rootDir), args: runKnexTestFiles(rootDir), env: { DB_CLIENT: "" } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  process.exitCode = await runTestPool([...workspaceTestGroups(), sqliteTestGroup()]);
}

export { sqliteTestGroup, workspaceTestGroups };
