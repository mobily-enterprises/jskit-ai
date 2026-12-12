import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PROJECT_CHECK, runProjectCheck } from "./project-check.mjs";
import { testFilesOf } from "./testing/command.mjs";

// `jskit verify`: an app's whole check (its Verification): first the app's JSKIT check (plain `jskit check`'s rules, run
// here, so no app can leave its JSKIT drift out), then the npm scripts package.json's jskitVerify.parts names, run in
// order, every one of them though an earlier one failed, so a run names every failed part at its end (a part marked
// `stopsTheRun` that fails ends it there; a part whose script is `jskit check` is that check, run once), kept once
// per exact tree: a check that passed on the exact tree is never
// run again. A whole run that passes records exactly what it checked in node_modules/.cache/jskit/verify-passes/, and a
// whole run on the same inputs prints that record and runs nothing. The inputs are the project's tree (the tree of
// HEAD, with no working change), the trees of the other checkouts the run uses (jskitVerify.checkouts, a module of the
// app's that names them), every checkout's installed dependencies, the declared settings (jskitVerify.settings: a value
// naming a checkout, or a folder in one, is that checkout's tree, one naming a file is its contents, any other its
// digest, never the value itself), Node's version, the JSKIT check (its catalog's version) and the parts. A checkout with working changes, a setting naming a
// folder outside Git or one Git ignores, inputs that can't be read, a failed or interrupted run, a tree that changed
// while it ran, and a run of named files (`jskit verify <args>`, which go to the last part) run and record nothing.
//
// `jskit verify-pass`: the same rule for a CI run, which installs everything afresh: GitHub Actions keeps a passing
// run's record as an artifact named for the project's tree and the other repositories' commits it checked out, and this
// command names it, asks GitHub whether one is kept, and writes `name` and `reuse` to the step's outputs.

const GUIDE = "https://mobily-enterprises.github.io/jskit-ai/guide/framework/typed-features#a-check-runs-once-per-tree";
const SCHEMA = "jskit.verify-pass.v2";
const CI_SCHEMA = "jskit.verify-ci-pass.v1";
/** Where a project keeps its passes, relative to its root. */
export const PASS_FOLDER = path.join("node_modules", ".cache", "jskit", "verify-passes");
// What a run writes into node_modules as it goes (jskit test's file times, these records, Vite's caches, Vitest's results
// and transforms in .vitest-cache), left out of the installed dependencies' fingerprint.
const RUN_CACHES = new Set([".cache", ".vite", ".vite-temp", ".vitest-cache"]);
const SETTING_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*\*?$/u;
const COMMIT_ID = /^[0-9a-f]{40}$/u;
const CHECKOUT_NAME = /^[A-Za-z0-9][\w.-]*$/u;
const RUNS_ITSELF = /\bjskit\s+verify\b/u;

/**
 * The --manifest files of a script that is plain `jskit check` (its words `jskit check`, then only `--manifest <file>`
 * pairs, as the CLI takes them), or null for any other script: one that runs something else, or the check elsewhere.
 * @param {string} script
 */
export function projectCheckManifests(script) {
  const [command, subcommand, ...rest] = String(script).trim().split(/\s+/u);
  if (command !== "jskit" || subcommand !== "check" || rest.length % 2 !== 0) return null;
  const manifests = [];
  for (let index = 0; index < rest.length; index += 2) {
    if (rest[index] !== "--manifest" || rest[index + 1].startsWith("-")) return null;
    manifests.push(rest[index + 1]);
  }
  return manifests;
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const short = (id) => String(id || "").slice(0, 12);

/** Git, reading only: no optional locks, and none of a hook's or caller's GIT_* settings. */
function git(root, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...env, GIT_OPTIONAL_LOCKS: "0" }, maxBuffer: 64 * 1024 * 1024
  }).trim();
}

/**
 * package.json's jskitVerify: the parts (npm scripts, each with the settings only it gets), the settings that are
 * inputs, and the module naming the other checkouts; the parts that are the JSKIT check itself (`checkParts`), and the
 * --manifest files the app's own check reads (`checkManifests`: its jskit:check script's and those parts'). It throws,
 * naming the fix, on a declaration it can't run.
 * @param {string} projectRoot
 */
export function readVerifyConfig(projectRoot) {
  const manifestFile = path.join(projectRoot, "package.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  const declared = manifest.jskitVerify;
  if (!declared || typeof declared !== "object" || !Array.isArray(declared.parts) || declared.parts.length === 0) {
    throw new Error(`${manifestFile} declares no jskitVerify.parts, the npm scripts jskit verify runs in order: declare ` +
      `them (${GUIDE}).`);
  }
  const scripts = manifest.scripts || {};
  const parts = declared.parts.map((part) => {
    const { script, env = {}, stopsTheRun = false } = typeof part === "string" ? { script: part } : (part ?? {});
    if (typeof script !== "string" || !script || typeof env !== "object" || Array.isArray(env) ||
      Object.values(env).some((value) => typeof value !== "string") || typeof stopsTheRun !== "boolean") {
      throw new Error(`jskitVerify.parts holds ${JSON.stringify(part)}: a part is a script's name, or { "script": "<name>", ` +
        `"env": { "<NAME>": "<value>" }, "stopsTheRun": true } (${GUIDE}).`);
    }
    if (typeof scripts[script] !== "string") throw new Error(`jskitVerify.parts names ${script}, which package.json's scripts lack.`);
    if (RUNS_ITSELF.test(scripts[script])) {
      throw new Error(`jskitVerify.parts names ${script}, which runs jskit verify itself: name the scripts it runs instead.`);
    }
    return Object.freeze({ script, env: Object.freeze({ ...env }), ...(stopsTheRun ? { stopsTheRun } : {}) });
  });
  const settings = declared.settings ?? [];
  if (!Array.isArray(settings) || settings.some((each) => typeof each !== "string" || !SETTING_PATTERN.test(each))) {
    throw new Error(`jskitVerify.settings is ${JSON.stringify(settings)}: list setting names, a trailing * taking every ` +
      `name it starts (["MYAPP_*", "APP_ENV"]) (${GUIDE}).`);
  }
  const checkouts = declared.checkouts ?? null;
  if (checkouts !== null && (typeof checkouts !== "string" || !checkouts)) {
    throw new Error(`jskitVerify.checkouts is ${JSON.stringify(checkouts)}: name the module, relative to package.json, ` +
      `whose default export names the other checkouts the run uses (${GUIDE}).`);
  }
  const checkParts = parts.filter(({ script }) => projectCheckManifests(scripts[script]) !== null).map(({ script }) => script);
  // jskit verify runs the check itself, never through npm: a check part's env or npm hooks would silently not run.
  for (const { script, env } of parts.filter((part) => checkParts.includes(part.script))) {
    const unrun = [
      ...(Object.keys(env).length > 0 ? [`env (${Object.keys(env).join(", ")})`] : []),
      ...[`pre${script}`, `post${script}`].filter((hook) => typeof scripts[hook] === "string").map((hook) => `${hook} script`)
    ];
    if (unrun.length > 0) {
      throw new Error(`jskitVerify.parts names ${script}, which is ${PROJECT_CHECK.command}: jskit verify runs that check first ` +
        `itself, without a part's env or npm's pre${script} and post${script} scripts, so its ${unrun.join(" and ")} would never ` +
        `run. Remove the part from jskitVerify.parts, and give what it needs a part of its own (${GUIDE}).`);
    }
  }
  const checkManifests = [...new Set([scripts["jskit:check"], ...checkParts.map((script) => scripts[script])]
    .flatMap((script) => (typeof script === "string" && projectCheckManifests(script)) || []))];
  return Object.freeze({
    parts: Object.freeze(parts), checkParts: Object.freeze(checkParts), checkManifests: Object.freeze(checkManifests),
    commands: Object.freeze(Object.fromEntries(parts.map(({ script }) => [script, scripts[script]]))),
    settings: Object.freeze([...settings]), checkouts
  });
}

/** Whether Git ignores a path of a checkout (`git check-ignore` exits 0 for an ignored path, 1 for one it keeps). */
function ignored(top, inside) {
  try {
    git(top, ["check-ignore", "--quiet", "--", inside]);
    return true;
  } catch (error) {
    if (error?.status === 1) return false;
    throw error;
  }
}

/**
 * The checkout a folder is in, at its exact tree: HEAD's commit and tree, and the folder's path in it; or the problem
 * that makes it none (not in Git, a folder Git ignores, or a checkout with uncommitted changes or untracked files).
 * @param {string} folder
 * @param {string} label how messages name it
 * @returns {{ commit: string, tree: string, path: string } | { problem: string }}
 */
export function exactTree(folder, label) {
  let top;
  try {
    top = git(folder, ["rev-parse", "--show-toplevel"]);
  } catch {
    return { problem: `${label} names ${folder}, a folder outside Git, whose contents a record can't tell` };
  }
  const changes = git(top, ["status", "--porcelain", "--untracked-files=normal"]);
  if (changes) {
    const count = changes.split("\n").length;
    return { problem: `${label} has ${count} uncommitted change${count === 1 ? "" : "s"} (${top})` };
  }
  const inside = path.relative(realpathSync(top), realpathSync(folder)).split(path.sep).join("/");
  if (inside && ignored(top, inside)) {
    return { problem: `${label} names ${folder}, which Git ignores in ${top}, so its contents are in no tree a record can tell` };
  }
  return { commit: git(top, ["rev-parse", "HEAD"]), tree: git(top, ["rev-parse", "HEAD^{tree}"]), path: inside };
}

/**
 * A checkout's installed dependencies as an input: a digest of every file's path, size and modification time under its
 * node_modules (links as links), so an `npm ci` or a package laid over by hand is another input though the lock is the
 * same. A checkout with none installed is "none", whether or not a run's caches made its node_modules folder.
 * @param {string} root
 */
export function installedDependencies(root) {
  const top = path.join(root, "node_modules");
  if (!existsSync(top)) return "none";
  const digest = createHash("sha256");
  let files = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!RUN_CACHES.has(entry.name)) walk(file);
        continue;
      }
      const { size, mtimeMs } = lstatSync(file);
      digest.update(`${path.relative(top, file)}\0${size}\0${mtimeMs}\n`);
      files += 1;
    }
  };
  walk(top);
  return files === 0 ? "none" : digest.digest("hex");
}

/** A declared setting as an input: its digest, and the checkouts (a folder in one) and files its value names. */
function settingInput(name, value) {
  const input = { sha256: sha256(value), checkouts: [], files: [] };
  for (const named of value.split(path.delimiter)) {
    if (!path.isAbsolute(named) || !existsSync(named)) continue;
    const kind = statSync(named);
    if (kind.isFile()) {
      input.files.push({ path: named, sha256: sha256(readFileSync(named)) });
    } else if (kind.isDirectory()) {
      const tree = exactTree(named, name);
      if ("problem" in tree) return tree;
      input.checkouts.push({ path: named, ...tree });
    }
  }
  return input;
}

const declares = (patterns, name) => patterns.some((pattern) => (pattern.endsWith("*")
  ? name.startsWith(pattern.slice(0, -1)) : name === pattern));

/** The other checkouts the run uses, by name, from the app's jskitVerify.checkouts module. */
async function namedCheckouts({ projectRoot, config, env }) {
  if (!config.checkouts) return {};
  // Imported by its contents, so a caller that runs jskit verify again in one process gets the module as it is now.
  const file = path.resolve(projectRoot, config.checkouts);
  const module = await import(`${pathToFileURL(file).href}?sha256=${sha256(readFileSync(file))}`);
  const named = await module.default({ projectRoot, env });
  if (!named || typeof named !== "object" || Object.entries(named).some(([name, folder]) =>
    !CHECKOUT_NAME.test(name) || typeof folder !== "string" || !folder)) {
    throw new Error(`${config.checkouts} names ${JSON.stringify(named)}: its default export returns { "<name>": "<folder>" }`);
  }
  return Object.fromEntries(Object.entries(named).map(([name, folder]) => [name, path.resolve(projectRoot, folder)]));
}

/**
 * What a whole `jskit verify` checks, and its key; or the problem that makes the run no exact check.
 * @param {{ projectRoot: string, config: ReturnType<typeof readVerifyConfig>, env: Record<string, string | undefined>,
 *   nodeVersion: string }} run
 * @returns {Promise<{ key: string, inputs: object } | { problem: string }>}
 */
export async function verifyInputs({ projectRoot, config, env, nodeVersion }) {
  const project = exactTree(projectRoot, "The project");
  if ("problem" in project) return project;
  const checkouts = {};
  for (const [name, folder] of Object.entries(await namedCheckouts({ projectRoot, config, env }))) {
    if (!existsSync(folder)) return { problem: `${name} has no checkout at ${folder}` };
    const tree = exactTree(folder, name);
    if ("problem" in tree) return tree;
    checkouts[name] = { ...tree, dependencies: installedDependencies(folder) };
  }
  const settings = {};
  for (const name of Object.keys(env).filter((each) => declares(config.settings, each)).sort()) {
    const input = settingInput(name, String(env[name] ?? ""));
    if ("problem" in input) return input;
    settings[name] = input;
  }
  const check = { ...PROJECT_CHECK, manifests: config.checkManifests };
  const inputs = { schema: SCHEMA, command: "jskit verify", check, parts: config.parts, node: nodeVersion,
    project: { ...project, dependencies: installedDependencies(projectRoot) }, checkouts, settings };
  // The key is the trees', not the commits': a rebase or an empty commit keeps the tree, and so the pass.
  const tree = ({ tree: id, path: inside, dependencies }) => ({ tree: id, path: inside, dependencies });
  const keyed = {
    ...inputs,
    project: tree(inputs.project),
    checkouts: Object.fromEntries(Object.entries(checkouts).map(([name, each]) => [name, tree(each)])),
    settings: Object.fromEntries(Object.entries(settings).map(([name, input]) => [name, { ...input, checkouts: input.checkouts.map(tree) }]))
  };
  return { key: sha256(JSON.stringify(keyed)), inputs };
}

/** A pass's record file in a project. */
export const passFile = (root, key) => path.join(root, PASS_FOLDER, `${key}.json`);

/** The pass recorded under this key in the project, or null. */
export function readPass(root, key) {
  try {
    const record = JSON.parse(readFileSync(passFile(root, key), "utf8"));
    return record?.schema === SCHEMA && record.key === key ? record : null;
  } catch {
    return null;
  }
}

/** Records a pass, whole or not at all. @param {string} root @param {{ key: string }} pass */
export function writePass(root, pass) {
  const file = passFile(root, pass.key);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.${process.pid}`, `${JSON.stringify({ schema: SCHEMA, ...pass }, null, 2)}\n`);
  renameSync(`${file}.${process.pid}`, file);
  return file;
}

/** `npm run <script> <args>` in the project, its output the run's; its exit status. */
function npmPart({ script, args, cwd, env }) {
  const result = spawnSync("npm", ["run", script, ...args], { cwd, env, stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

/** What a recorded pass checked, in one line. */
function passedAlready(pass, file, projectRoot) {
  const { project, checkouts, node } = pass.inputs;
  const others = Object.entries(checkouts).map(([name, each]) => `; ${name} ${short(each.commit)}`).join("");
  return `it passed on this exact tree at ${pass.finishedAt} on ${pass.host} (the project ${short(project.commit)}, tree ` +
    `${short(project.tree)}${others}; Node ${node}): not run again. Its record is ${path.relative(projectRoot, file)}; ` +
    "remove it to run the check again.";
}

/**
 * One `jskit verify` on the tools it is given (a test gives stand-ins); its exit status.
 * @param {object} [tools]
 * @param {string} [tools.projectRoot]
 * @param {string[]} [tools.argv] words for the last part (`npm run verify -- <args>`)
 * @param {Record<string, string | undefined>} [tools.env]
 * @param {string} [tools.nodeVersion]
 * @param {string} [tools.host] the machine, as the record names it
 * @param {(app: { projectRoot: string, additionalManifests: string[] }) => Promise<{ ok: boolean, report: string }>}
 *   [tools.runCheck] the JSKIT check
 * @param {(part: { script: string, args: string[], cwd: string, env: object }) => number} [tools.runPart]
 * @param {typeof listPartFiles} [tools.listPart] the files a part would take, or null for a part that can't list them
 * @param {(line: string) => void} [tools.print]
 * @param {(line: string) => void} [tools.printError]
 * @param {() => number} [tools.now]
 */
export async function runVerify({
  projectRoot = process.cwd(), argv = [], env = process.env, nodeVersion = process.version, host = os.hostname(),
  runCheck = runProjectCheck, runPart = npmPart, listPart = listPartFiles, print = (line) => process.stdout.write(`${line}\n`),
  printError = (line) => process.stderr.write(`${line}\n`), now = Date.now
} = {}) {
  const config = readVerifyConfig(projectRoot);
  // `npm run verify --list <files>` hands npm's --list to the script as npm_config_list, and only the files as words.
  if (argv.includes(LIST_OPTION) || env.npm_config_list === "true") {
    return listVerify({ projectRoot, config, words: argv.filter((word) => word !== LIST_OPTION), env, listPart, print, printError });
  }
  const log = (line) => print(`jskit verify: ${line}`);
  const last = config.parts.findLastIndex(({ script }) => !config.checkParts.includes(script));
  if (argv.length > 0 && last < 0) {
    throw new Error(`jskit verify ${argv.join(" ")}: the words go to the last part that runs, but every part in ` +
      `jskitVerify.parts is ${PROJECT_CHECK.command}, which takes no files and which jskit verify runs first: run ` +
      "npm run verify without them.");
  }
  // The record only spares a second run: inputs it can't read never stop the check, which then runs whole.
  const read = async () => {
    try {
      return await verifyInputs({ projectRoot, config, env, nodeVersion });
    } catch (error) {
      return { problem: `its inputs could not be read (${error.message})` };
    }
  };
  let before = null;
  if (argv.length > 0) {
    log(`${argv.join(" ")} narrows the run to part of the check: no pass is read or recorded.`);
  } else {
    before = await read();
    if ("problem" in before) {
      log(`${before.problem}: not an exact tree, so it runs whole and records nothing.`);
      before = null;
    } else {
      const pass = readPass(projectRoot, before.key);
      if (pass) {
        log(passedAlready(pass, passFile(projectRoot, before.key), projectRoot));
        return 0;
      }
    }
  }
  const startedAt = new Date(now()).toISOString();
  // The JSKIT check first, whatever the parts: a check that fails, or can't run, fails the run before any part.
  let check;
  try {
    check = await runCheck({ projectRoot, additionalManifests: [...config.checkManifests] });
  } catch (error) {
    check = { ok: false, report: error instanceof Error ? error.message : String(error) };
  }
  print(check.report);
  if (!check.ok) {
    log(`the JSKIT check (${PROJECT_CHECK.command}) failed: no part ran, nothing recorded.`);
    return 1;
  }
  // Every part runs, in order, though one before it failed, so one run names every failure; a failed part marked
  // stopsTheRun ends the run there, for the parts after it that rely on it.
  const failed = [];
  const runParts = config.parts.filter(({ script }) => !config.checkParts.includes(script));
  for (const [index, part] of config.parts.entries()) {
    if (config.checkParts.includes(part.script)) {
      log(`npm run ${part.script} is ${PROJECT_CHECK.command}, which ran first: not run again.`);
      continue;
    }
    const args = index === last ? argv : [];
    const status = runPart({ script: part.script, args, cwd: projectRoot, env: { ...env, ...part.env } });
    if (status === 0) continue;
    failed.push({ script: part.script, status });
    if (part.stopsTheRun) {
      const skipped = runParts.slice(runParts.indexOf(part) + 1).map(({ script }) => `npm run ${script}`);
      log(`npm run ${part.script} failed (exit ${status}), and it stops the run${skipped.length > 0
        ? `: ${skipped.join(", ")} did not run` : ""}. Nothing recorded.`);
      return status;
    }
  }
  if (failed.length > 0) {
    log(`${failed.length} of ${runParts.length} parts failed: ${failed.map(({ script, status }) => `npm run ${script} (exit ${status})`)
      .join(", ")}. Nothing recorded.`);
    return failed[0].status;
  }
  if (!before) return 0;
  const after = await read();
  if ("problem" in after || after.key !== before.key) {
    log(`every part passed, but the tree or its inputs changed while it ran (${"problem" in after ? after.problem
      : "another key"}): this pass is not recorded.`);
    return 0;
  }
  const file = writePass(projectRoot, { key: before.key, host, startedAt, finishedAt: new Date(now()).toISOString(), inputs: before.inputs });
  log(`every part passed: recorded in ${path.relative(projectRoot, file)}, so jskit verify on this tree and inputs runs ` +
    "nothing again.");
  return 0;
}

const LIST_OPTION = "--list";
const JSKIT_TEST = /^jskit\s+test(?:\s|$)/u;
const PLAYWRIGHT_TEST = /^(?:npx\s+)?playwright\s+test(?:\s|$)/u;
const toPosix = (file) => file.split(path.sep).join("/");

/**
 * The files a part would take, relative to the project, without running it: a `jskit test` part's as `jskit test --list`
 * finds them, a `playwright test` part's from Playwright's own --list; null for a part that can't list them.
 * @param {{ projectRoot: string, script: string, command: string, files: string[], env: object }} part
 * @returns {Promise<string[] | null>}
 */
export async function listPartFiles({ projectRoot, script, command, files, env }) {
  const text = String(command).trim();
  // jskit test refuses a named file that doesn't exist; --list names it itself, as a file no part takes.
  const existing = files.filter((file) => existsSync(path.resolve(projectRoot, file)));
  if (JSKIT_TEST.test(text)) return testFilesOf([...text.split(/\s+/u).slice(2), ...existing], { cwd: projectRoot });
  if (!PLAYWRIGHT_TEST.test(text)) return null;
  const ran = spawnSync("npm", ["run", "--silent", script, "--", "--list", "--pass-with-no-tests", "--reporter=json", ...files],
    { cwd: projectRoot, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  let report;
  try {
    report = JSON.parse(ran.stdout);
  } catch {
    throw new Error(`npm run ${script} -- --list could not list its files (exit ${ran.status ?? ran.signal}): ` +
      `${String(ran.stderr || ran.error?.message || "").trim().slice(-2000)}`);
  }
  const rootDir = report.config?.rootDir || projectRoot;
  const found = new Set();
  const walk = (suites = []) => {
    for (const suite of suites) {
      if (suite.file) found.add(toPosix(path.relative(projectRoot, path.resolve(rootDir, suite.file))));
      walk(suite.suites);
    }
  };
  walk(report.suites);
  return [...found];
}

/**
 * `jskit verify --list [files]`: the test files `jskit verify [files]` would run, one per line, then `Total: <n>
 * file(s)`, as `jskit test --list` prints them, running nothing, not even the JSKIT check: those of the part the files go
 * to, the last that runs, as in a run; the parts before it (lint, checks) take no files and are not listed. Exit 2,
 * saying why on stderr, for an option, a file that part doesn't take, or that part being one that can't list its files.
 */
async function listVerify({ projectRoot, config, words, env, listPart, print, printError }) {
  const refuse = (reason) => {
    printError(`jskit verify --list: ${reason}`);
    return 2;
  };
  const option = words.find((word) => word.startsWith("-"));
  if (option) return refuse(`${option} is not a file: --list takes only the files to list.`);
  const part = config.parts.findLast(({ script }) => !config.checkParts.includes(script));
  const listed = new Set();
  if (part) {
    const command = config.commands[part.script];
    const paths = await listPart({ projectRoot, script: part.script, command, files: words, env: { ...env, ...part.env } });
    if (paths === null) {
      return refuse(`npm run ${part.script} runs \`${command}\`, which can't list the files it takes (only jskit test and ` +
        "playwright test can), so --list lists nothing and runs nothing.");
    }
    for (const file of paths) listed.add(file);
  }
  const untaken = words.filter((file) => !listed.has(toPosix(path.relative(projectRoot, path.resolve(projectRoot, file)))));
  if (untaken.length > 0) {
    const them = untaken.length === 1 ? "it" : "them";
    return refuse(`no part of jskitVerify.parts takes ${untaken.join(", ")}, so a run of ${them} would run none of ${them}.`);
  }
  const files = [...listed].sort();
  print([...files, `Total: ${files.length} ${files.length === 1 ? "file" : "files"}`].join("\n"));
  return 0;
}

/**
 * A CI run's name for a pass: the project's tree and the commits of the other repositories it checked out.
 * @param {{ tree: string, commits: Record<string, string> }} inputs
 */
export function ciPassName({ tree, commits }) {
  if (!COMMIT_ID.test(String(tree))) throw new Error(`The project's tree "${tree}" is not a tree id.`);
  for (const [name, id] of Object.entries(commits)) {
    if (!CHECKOUT_NAME.test(name)) throw new Error(`"${name}" is no name for a commit: use letters, digits, ., _ and -.`);
    if (!COMMIT_ID.test(String(id))) throw new Error(`${name}'s commit "${id}" is not a commit id: resolve it before verifying.`);
  }
  const sorted = Object.fromEntries(Object.entries(commits).sort(([a], [b]) => (a < b ? -1 : 1)));
  return `jskit-verify-pass-${sha256(JSON.stringify({ schema: CI_SCHEMA, tree, commits: sorted })).slice(0, 40)}`;
}

/**
 * The run whose pass GitHub keeps under this name (an artifact of the repository's that has not expired), or null.
 * @param {{ name: string, repository: string, token: string, fetch?: typeof globalThis.fetch }} where
 */
export async function recordedCiPass({ name, repository, token, fetch = globalThis.fetch }) {
  const url = `https://api.github.com/repos/${repository}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=100`;
  const response = await fetch(url, {
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" }
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for the recorded passes`);
  const { artifacts = [] } = await response.json();
  const kept = artifacts.find((artifact) => artifact?.name === name && artifact.expired === false);
  return kept ? { runId: kept.workflow_run?.id ?? null, headSha: kept.workflow_run?.head_sha ?? "", createdAt: kept.created_at ?? "" } : null;
}

/** `--commit <name>=<sha>` (or `--commit=<name>=<sha>`), repeated. */
function parseCommits(argv) {
  const commits = {};
  const args = [...argv];
  while (args.length > 0) {
    const argument = String(args.shift());
    const value = argument === "--commit" ? args.shift() : argument.startsWith("--commit=") ? argument.slice("--commit=".length) : null;
    if (value === null) throw new Error(`Unknown argument: ${argument}. Usage: jskit verify-pass [--commit <name>=<sha> ...]`);
    const at = String(value ?? "").indexOf("=");
    if (at < 1) throw new Error(`--commit takes <name>=<sha>, not "${value ?? ""}".`);
    commits[value.slice(0, at)] = value.slice(at + 1);
  }
  return commits;
}

/**
 * `jskit verify-pass [--commit <name>=<sha> ...]`: a CI run's first step. It names the pass for the project's exact tree
 * and those commits, asks GitHub (GITHUB_TOKEN, GITHUB_REPOSITORY) whether one is kept, says so, and writes `name` and
 * `reuse` to GITHUB_OUTPUT when the run has one. A record it can't read (no token, GitHub refusing) is none: the run
 * verifies. It throws on a tree with working changes and on a commit that is no commit id.
 */
export async function runVerifyPass({
  projectRoot = process.cwd(), argv = [], env = process.env, fetch = globalThis.fetch,
  print = (line) => process.stdout.write(`${line}\n`)
} = {}) {
  const commits = parseCommits(argv);
  const project = exactTree(projectRoot, "The project");
  if ("problem" in project) throw new Error(`${project.problem}: a CI pass names an exact tree.`);
  const name = ciPassName({ tree: project.tree, commits });
  let found = null;
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPOSITORY) {
    print("jskit verify-pass: there is no GITHUB_TOKEN and GITHUB_REPOSITORY to read recorded passes: verifying.");
  } else {
    try {
      found = await recordedCiPass({ name, repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, fetch });
    } catch (error) {
      print(`jskit verify-pass: the recorded passes could not be read (${error.message}): verifying.`);
    }
  }
  print(found
    ? `jskit verify-pass: this exact tree and these commits passed in run ${found.runId} (commit ${short(found.headSha)}, ` +
      `${found.createdAt}): not run again. Its record is the artifact ${name}; delete it to verify again.`
    : `jskit verify-pass: no pass is recorded as ${name}: verifying.`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `name=${name}\nreuse=${found ? "true" : "false"}\n`);
  return 0;
}
