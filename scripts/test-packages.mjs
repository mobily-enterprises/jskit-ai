// The packages' tests as `npm run verify` runs them: one pool (jskit test's runTestPool) of every workspace's test files
// and the SQLite run's, as many at once as the machine's test budget allows, so the run takes about its files' summed
// time over the budget instead of one package's run after another (a package of five long files ran alone for minutes
// while the other slots idled). A workspace whose `test` script is `jskit test [files or globs]` gives the files that
// script would run, each run in the workspace's directory with npm's PATH for it, as `npm test` there runs them;
// test:sqlite's files run from the repository with DB_CLIENT unset, as `npm run test:sqlite` runs them, and the
// repository's own scripts/*.test.mjs run from the repository, by that pattern, so a new one runs with no list to add it
// to. A workspace whose test script is anything else fails the run before any file runs, since the pool cannot run its
// tests as its script does and leaving them out would drop them. A workspace with no test script has none to run, as for
// `npm --workspaces --if-present test`.
//
// `npm run test:packages -- <file>...` runs only those test files, each in every group that takes it, as the whole run
// runs it there: a check of named files (the Stack's `## Test files` entry). `npm run test:packages -- --list [<file>...]`
// prints the files such a run would take, as paths from the repository, one per line, then `Total: N file(s)`, running
// nothing, as `jskit test --list` does; a named file no group takes is not listed. node --test's `--test-reporter` and
// `--test-reporter-destination`, paired as node pairs them, are its only options: the pool hands every file's events to
// those reporters (a check of named files reads which tests ran from its JUnit report, as from `jskit test`'s).
import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { runTestPool, runnerInvocation, testFilesOf } from "../tooling/jskit-catalog/scripts/testing/command.mjs";
import { runKnexTestFiles } from "./test-sqlite.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
// `jskit test`, then files and globs only: no variable, quote, redirection or second command.
const JSKIT_TEST_SCRIPT = /^jskit test((?:\s+[\w@./*{},+-]+)*)$/u;
const REPORT_OPTION = /^--test-reporter(?:-destination)?(?:=|$)/u;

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

const toPosix = (file) => file.split(path.sep).join("/");

/**
 * The groups narrowed to the named files, each with the files it takes, the named files some group takes, as paths
 * from the repository, and those none takes. With no names, every group and every file.
 * @param {Array<{ cwd: string, args: string[] }>} groups
 * @param {string[]} names files, from the repository
 */
function namedTestGroups(groups, names, rootDir = ROOT_DIR) {
  const root = path.resolve(rootDir);
  const wanted = [...new Set(names.map((file) => toPosix(path.relative(root, path.resolve(root, file)))))];
  const taken = new Set();
  const narrowed = [];
  for (const group of groups) {
    const own = testFilesOf(group.args, { cwd: group.cwd }).map((file) => toPosix(path.relative(root, path.resolve(group.cwd, file))));
    const mine = names.length === 0 ? own : wanted.filter((file) => own.includes(file));
    for (const file of mine) taken.add(file);
    if (names.length === 0) narrowed.push(group);
    else if (mine.length > 0) narrowed.push({ ...group, args: mine.map((file) => toPosix(path.relative(group.cwd, path.join(root, file)))) });
  }
  return { groups: narrowed, files: [...taken].sort(), untaken: wanted.filter((file) => !taken.has(file)) };
}

/**
 * The arguments after `--list`, if any, as the named files and the reporter options among them, each option with its
 * value (`--test-reporter junit` or `--test-reporter=junit`), and the first other option, which the run refuses.
 */
function splitPoolArguments(args) {
  const names = [];
  const reportOptions = [];
  let refused = null;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (!argument.startsWith("-")) names.push(argument);
    else if (!REPORT_OPTION.test(argument)) refused ??= argument;
    else if (argument.includes("=")) reportOptions.push(argument);
    else {
      reportOptions.push(argument, args[index + 1]);
      index += 1;
    }
  }
  return { names, reportOptions, refused };
}

/** The SQLite run's group: test:sqlite's files, run from the repository with DB_CLIENT unset. */
function sqliteTestGroup(rootDir = ROOT_DIR) {
  return { name: "test:sqlite", cwd: path.resolve(rootDir), args: runKnexTestFiles(rootDir), env: { DB_CLIENT: "" } };
}

/** The repository's own scripts' tests: every scripts/*.test.mjs, run from the repository with its npm PATH. */
function scriptsTestGroup(rootDir = ROOT_DIR, env = process.env) {
  const root = path.resolve(rootDir);
  return { name: "scripts", cwd: root, args: ["scripts/*.test.mjs"], env: { PATH: workspacePath(root, root, env.PATH) } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  const args = process.argv.slice(2);
  const list = args[0] === "--list";
  const { names, reportOptions, refused } = splitPoolArguments(list ? args.slice(1) : args);
  if (refused) {
    process.stderr.write(`test:packages takes test files, after --list or alone, and node's --test-reporter and ` +
      `--test-reporter-destination, never ${refused}.\n`);
    process.exitCode = 2;
  } else {
    const named = namedTestGroups([...workspaceTestGroups(), sqliteTestGroup(), scriptsTestGroup()], names);
    if (list) {
      process.stdout.write(`${[...named.files, `Total: ${named.files.length} ${named.files.length === 1 ? "file" : "files"}`].join("\n")}\n`);
    } else if (named.untaken.length > 0) {
      process.stderr.write(`test:packages: no package's tests take ${named.untaken.join(", ")}, so a run of them would run none of them.\n`);
      process.exitCode = 2;
    } else {
      const reporters = reportOptions.length > 0 ? runnerInvocation(reportOptions).settings.reporters : [];
      process.exitCode = await runTestPool(named.groups, { reporters });
    }
  }
}

export { namedTestGroups, scriptsTestGroup, sqliteTestGroup, workspaceTestGroups };
