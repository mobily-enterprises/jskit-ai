// `jskit verify` runs the app's JSKIT check (the rules `jskit check` runs) first, then every declared part in order,
// names each that failed, and stops early only after a failed part marked stopsTheRun; it keeps a whole pass once per exact tree: the same check on the same tree and inputs runs nothing again, while another tree of the project or of a
// named checkout, other installed dependencies, declared settings or Node, working changes, a failed or interrupted run,
// a tree that changed while it ran, and a run of named files run and record nothing. `jskit verify-pass` keeps the
// same rule for a CI run, through an artifact GitHub keeps.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../scripts/jskit.mjs";
import { ciPassName, PASS_FOLDER, readVerifyConfig, recordedCiPass, runVerify, runVerifyPass } from "../scripts/verify.mjs";
import { testEnvironment } from "./support/environment.js";

const CLI_PATH = fileURLToPath(new URL("../scripts/jskit.mjs", import.meta.url));
const { version: CATALOG_VERSION } = createRequire(import.meta.url)("../package.json");
const PARTS = ["lint", "build", "test"];
const SCRIPTS = { lint: "eslint .", build: "vite build", test: "jskit test", verify: "jskit verify" };
const CHECK_PASSED = { ok: true, report: "JSKIT project graph is coordinated across 1 manifest(s) and 0 resolved package installation(s)." };

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(dir, message) {
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "--quiet", "--allow-empty", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

async function repository(root, name, files) {
  const dir = path.join(root, name);
  await mkdir(dir, { recursive: true });
  git(dir, "init", "--quiet", "-b", "main");
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text);
  }
  commit(dir, "first");
  return dir;
}

const manifest = (jskitVerify, scripts = SCRIPTS) => `${JSON.stringify({ name: "app", private: true, scripts, jskitVerify }, null, 2)}\n`;

// The other checkout the app's run uses: APP_OTHER_ROOT, else ../other beside the project.
const CHECKOUTS_MODULE = `import path from "node:path";
export default ({ projectRoot, env }) => ({ other: env.APP_OTHER_ROOT || path.join(projectRoot, "..", "other") });
`;

/** An app (its installed dependencies' folder ignored by Git) and beside it the other checkout its run uses. */
async function project(t, jskitVerify = { parts: PARTS, settings: ["APP_*"], checkouts: "tooling/verify-checkouts.mjs" }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-verify-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = await repository(root, "app", {
    ".gitignore": "node_modules/\n", "package.json": manifest(jskitVerify), "tooling/verify-checkouts.mjs": CHECKOUTS_MODULE
  });
  await mkdir(path.join(app, "node_modules"), { recursive: true });
  const other = await repository(root, "other", { ".gitignore": "node_modules/\n", "README.md": "other\n" });
  return { root, app, other };
}

/**
 * `jskit verify` on a stand-in JSKIT check and stand-in parts: the parts that ran, in order, with what; everything that
 * ran, the check included, in order; and what it printed.
 */
async function verify(where, { argv = [], env = {}, node = "v26.5.0", fail = "", during = () => {}, check = () => CHECK_PASSED } = {}) {
  const calls = [];
  const order = [];
  const lines = [];
  const status = await runVerify({
    projectRoot: where.app, argv, env, nodeVersion: node, host: "test-host",
    runCheck: async ({ projectRoot, additionalManifests }) => {
      order.push(`jskit check ${path.relative(where.app, projectRoot) || "."}${additionalManifests.map((file) => ` --manifest ${file}`).join("")}`);
      return check();
    },
    runPart: (part) => {
      calls.push(part);
      order.push(part.script);
      during(part.script);
      return [fail].flat().includes(part.script) ? 1 : 0;
    },
    print: (line) => lines.push(line)
  });
  return { status, ran: calls.map(({ script }) => script), calls, order, output: lines.join("\n") };
}

const records = async (where) => (await readdir(path.join(where.app, PASS_FOLDER)).catch(() => []))
  .filter((name) => name.endsWith(".json"));

test("jskit verify runs the declared parts in order, each with its own settings, and refuses a declaration it can't run", async (t) => {
  assert.deepEqual(parseArgs(["verify", "tests/a.test.js", "--test-name-pattern=x"]),
    { command: "verify", args: ["tests/a.test.js", "--test-name-pattern=x"] });
  const where = await project(t, { parts: ["lint", { script: "test", env: { APP_BUILT: "1" } }] });
  const { calls } = await verify(where, { env: { PATH: "/bin" } });
  assert.deepEqual(calls.map(({ script, args, cwd }) => [script, args, cwd]), [["lint", [], where.app], ["test", [], where.app]]);
  assert.deepEqual(calls.map(({ env }) => env.APP_BUILT), [undefined, "1"], "a part's settings reach only that part");
  assert.equal(calls[0].env.PATH, "/bin");

  const refused = async (jskitVerify, message, scripts = SCRIPTS) => {
    await writeFile(path.join(where.app, "package.json"), manifest(jskitVerify, scripts));
    assert.throws(() => readVerifyConfig(where.app), message);
    await assert.rejects(verify(where), message);
  };
  await refused(undefined, /declares no jskitVerify\.parts, the npm scripts jskit verify runs in order/u);
  await refused({ parts: [] }, /declares no jskitVerify\.parts/u);
  await refused({ parts: ["lint", "deploy"] }, /jskitVerify\.parts names deploy, which package\.json's scripts lack/u);
  await refused({ parts: ["verify"] }, /names verify, which runs jskit verify itself/u);
  await refused({ parts: [{ script: "lint", env: { A: 1 } }] }, /a part is a script's name, or \{ "script"/u);
  await refused({ parts: ["lint"], settings: ["APP-*"] }, /jskitVerify\.settings is \["APP-\*"\]/u);
  await refused({ parts: ["lint"], checkouts: 7 }, /jskitVerify\.checkouts is 7/u);
});


test("jskit verify runs the app's JSKIT check first, and a failing check fails it with its findings, before any part", async (t) => {
  const where = await project(t);
  const passed = await verify(where);
  assert.equal(passed.status, 0);
  assert.deepEqual(passed.order, ["jskit check .", ...PARTS], "the check runs first, on the project's root");
  assert.match(passed.output, /^JSKIT project graph is coordinated across 1 manifest\(s\)/mu, "with its own report");
  await rm(path.join(where.app, PASS_FOLDER), { recursive: true, force: true });

  const drift = "JSKIT project graph is inconsistent:\n- packages/billing/package.json#dependencies.@jskit-ai/kernel is 0.2.100; " +
    "expected 0.2.101. Run npm run jskit:update, which moves every JSKIT pin to this catalog and installs it.";
  const failed = await verify(where, { check: () => ({ ok: false, report: drift }) });
  assert.equal(failed.status, 1);
  assert.deepEqual(failed.order, ["jskit check ."], "no part runs after a failing check");
  assert.ok(failed.output.includes(drift), "the check's own findings and fix");
  assert.match(failed.output, /^jskit verify: the JSKIT check \(jskit check\) failed: no part ran, nothing recorded\.$/mu);
  assert.deepEqual(await records(where), []);

  const unread = await verify(where, { check: () => { throw new Error("package.json is not valid JSON"); } });
  assert.equal(unread.status, 1, "a check that can't run fails too");
  assert.deepEqual(unread.ran, []);
  assert.match(unread.output, /^package\.json is not valid JSON$/mu);

  const named = await verify(where, { argv: ["tests/one.test.js"], check: () => ({ ok: false, report: drift }) });
  assert.equal(named.status, 1, "a run of named files runs the check too");
  assert.deepEqual(named.ran, []);
});

test("an app that lists the JSKIT check as a part runs it once, first; a part that runs another command runs", async (t) => {
  const scripts = { ...SCRIPTS, "jskit:check": "jskit  check ", "packages:check": "node tooling/packages.mjs check" };
  const where = await project(t, { parts: ["lint", "jskit:check", "packages:check", "test"] });
  await writeFile(path.join(where.app, "package.json"), manifest({ parts: ["lint", "jskit:check", "packages:check", "test"] }, scripts));
  commit(where.app, "the JSKIT check listed as a part");
  const run = await verify(where);
  assert.equal(run.status, 0);
  assert.deepEqual(run.order, ["jskit check .", "lint", "packages:check", "test"]);
  assert.match(run.output, /^jskit verify: npm run jskit:check is jskit check, which ran first: not run again\.$/mu);

  await writeFile(path.join(where.app, "package.json"), manifest({ parts: ["lint", "jskit:check"] }, scripts));
  commit(where.app, "the JSKIT check listed last");
  const named = await verify(where, { argv: ["tests/one.test.js"] });
  assert.deepEqual(named.calls.map(({ script, args }) => [script, args]), [["lint", ["tests/one.test.js"]]],
    "the words go to the last part that runs");
});

test("the JSKIT check verify runs reads the modules the app's own jskit check reads, its --manifest files too", async (t) => {
  const where = await project(t);
  const parts = ["lint", "test"];
  // The app's jskit:check script names a module no workspace does; verify's check reads it too.
  const scripts = { ...SCRIPTS, "jskit:check": "jskit check --manifest private/feature/package.json" };
  await writeFile(path.join(where.app, "package.json"), manifest({ parts }, scripts));
  commit(where.app, "a module only --manifest names");
  assert.deepEqual((await verify(where)).order, ["jskit check . --manifest private/feature/package.json", ...parts]);
  // A part that runs the same check with another module adds it, and is not run again.
  await writeFile(path.join(where.app, "package.json"), manifest({ parts: ["shared:check", ...parts] },
    { ...scripts, "shared:check": "jskit check --manifest shared/package.json --manifest private/feature/package.json" }));
  commit(where.app, "a part that is the check with another module");
  // Only this run's record is read: records are named by their key's hash, so the first run's could come first.
  await rm(path.join(where.app, PASS_FOLDER), { recursive: true, force: true });
  const both = await verify(where);
  assert.deepEqual(both.order, ["jskit check . --manifest private/feature/package.json --manifest shared/package.json", ...parts]);
  assert.match(both.output, /npm run shared:check is jskit check, which ran first: not run again/u);
  const files = await records(where);
  assert.equal(files.length, 1);
  const record = JSON.parse(await readFile(path.join(where.app, PASS_FOLDER, files[0]), "utf8"));
  assert.deepEqual(record.inputs.check.manifests, ["private/feature/package.json", "shared/package.json"]);
  // A jskit:check that runs something else, or jskit check elsewhere, is not the app's plain check: verify reads none of
  // its files.
  for (const other of ["node tooling/packages.mjs check", "jskit check --root ../other", "jskit check m3"]) {
    await writeFile(path.join(where.app, "package.json"), manifest({ parts }, { ...SCRIPTS, "jskit:check": other }));
    commit(where.app, other);
    assert.deepEqual((await verify(where)).order, ["jskit check .", ...parts], other);
  }
});

test("a part that is the JSKIT check with its own env or npm pre/post scripts is refused, naming the fix", async (t) => {
  const where = await project(t);
  const scripts = { ...SCRIPTS, "jskit:check": "jskit check" };
  const refused = async (parts, extra, what) => {
    await writeFile(path.join(where.app, "package.json"), manifest({ parts }, { ...scripts, ...extra }));
    const message = new RegExp(`jskitVerify\\.parts names jskit:check, which is jskit check: jskit verify runs that check first ` +
      `itself, without a part's env or npm's prejskit:check and postjskit:check scripts, so its ${what} would never run\\. ` +
      "Remove the part from jskitVerify\\.parts, and give", "u");
    assert.throws(() => readVerifyConfig(where.app), message);
    await assert.rejects(verify(where), message);
  };
  await refused([{ script: "jskit:check", env: { APP_FLAG: "1" } }, "lint"], {}, "env \\(APP_FLAG\\)");
  await refused(["jskit:check", "lint"], { "prejskit:check": "node tooling/before.mjs" }, "prejskit:check script");
  await refused(["jskit:check", "lint"], { "postjskit:check": "node tooling/after.mjs" }, "postjskit:check script");
  // The same check named without env or hooks is the check, run once.
  await writeFile(path.join(where.app, "package.json"), manifest({ parts: ["jskit:check", "lint"] }, scripts));
  assert.deepEqual((await verify(where)).order, ["jskit check .", "lint"]);
});

test("words for the last part, when every part is the JSKIT check, are refused before anything runs", async (t) => {
  const where = await project(t);
  await writeFile(path.join(where.app, "package.json"), manifest({ parts: ["jskit:check"] }, { ...SCRIPTS, "jskit:check": "jskit check" }));
  commit(where.app, "only the check");
  assert.deepEqual((await verify(where)).order, ["jskit check ."], "a whole run runs the check once");
  const named = verify(where, { argv: ["tests/one.test.js"] });
  await assert.rejects(named, /jskit verify tests\/one\.test\.js: the words go to the last part that runs, but every part in jskitVerify\.parts is jskit check, which takes no files/u);
});

test("a whole run that passed on an exact tree runs nothing again on the same tree and inputs", async (t) => {
  const where = await project(t);
  const first = await verify(where);
  assert.equal(first.status, 0);
  assert.deepEqual(first.ran, PARTS);
  assert.match(first.output, /every part passed: recorded in node_modules\/\.cache\/jskit\/verify-passes\/[0-9a-f]{64}\.json/u);

  const second = await verify(where);
  assert.equal(second.status, 0);
  assert.deepEqual(second.order, [], "the second run on the same tree runs nothing, not even the JSKIT check");
  assert.match(second.output, /^jskit verify: it passed on this exact tree at \S+ on test-host \(the project [0-9a-f]{12}, tree [0-9a-f]{12}; other [0-9a-f]{12}; Node v26\.5\.0\): not run again\. Its record is node_modules\/\.cache\/jskit\/verify-passes\/[0-9a-f]{64}\.json; remove it/u);

  commit(where.app, "same tree, another commit");
  assert.deepEqual((await verify(where)).ran, [], "a rebase or an empty commit keeps the tree, and so the pass");
  assert.deepEqual((await verify(where, { env: { V64_LANE_PORT: "4183", TEST_DB_NAME: "app_4183_test" } })).ran, [],
    "settings it doesn't declare are not inputs");
});

test("another tree of the project or of a named checkout, a declared setting or another Node runs it again", async (t) => {
  const where = await project(t);
  assert.deepEqual((await verify(where)).ran, PARTS);

  await writeFile(path.join(where.app, "README.md"), "changed\n");
  commit(where.app, "the project changes");
  assert.deepEqual((await verify(where)).ran, PARTS, "a changed project tree runs");
  assert.deepEqual((await verify(where)).ran, []);

  await writeFile(path.join(where.other, "README.md"), "other, changed\n");
  commit(where.other, "the other checkout changes");
  assert.deepEqual((await verify(where)).ran, PARTS, "a changed tree of the checkout the module names runs");

  const elsewhere = await repository(where.root, "elsewhere", { "README.md": "elsewhere\n" });
  assert.deepEqual((await verify(where, { env: { APP_OTHER_ROOT: elsewhere } })).ran, PARTS, "so does another checkout named");
  assert.deepEqual((await verify(where, { env: { APP_OTHER_ROOT: elsewhere } })).ran, []);

  assert.deepEqual((await verify(where, { node: "v26.6.0" })).ran, PARTS, "another Node runs");
  assert.deepEqual((await verify(where, { env: { APP_FLAG: "1" } })).ran, PARTS, "a declared setting is an input");
  assert.deepEqual((await verify(where, { env: { APP_FLAG: "1" } })).ran, []);
  assert.deepEqual((await verify(where, { env: { APP_FLAG: "0" } })).ran, PARTS, "and so is its value");

  // A declared setting naming a checkout is that checkout's tree.
  assert.deepEqual((await verify(where, { env: { APP_SOURCE: elsewhere } })).ran, PARTS);
  assert.deepEqual((await verify(where, { env: { APP_SOURCE: elsewhere } })).ran, []);
  await writeFile(path.join(elsewhere, "README.md"), "elsewhere, changed\n");
  commit(elsewhere, "the named checkout changes");
  assert.deepEqual((await verify(where, { env: { APP_SOURCE: elsewhere } })).ran, PARTS);
});

test("an install that changed, or a package laid over by hand, runs it again; what a run caches there doesn't", async (t) => {
  const where = await project(t);
  const installed = path.join(where.app, "node_modules", "@jskit-ai", "kernel");
  await mkdir(installed, { recursive: true });
  await writeFile(path.join(installed, "index.js"), "export const kernel = 1;\n");
  assert.deepEqual((await verify(where)).ran, PARTS);
  assert.deepEqual((await verify(where)).ran, []);

  for (const cache of [".cache/jskit-test", ".vite/deps", "@jskit-ai/kernel/.vite-temp", ".vitest-cache/results"]) {
    await mkdir(path.join(where.app, "node_modules", cache), { recursive: true });
    await writeFile(path.join(where.app, "node_modules", cache, "written.json"), "{}\n");
  }
  assert.deepEqual((await verify(where)).ran, [], "a run's caches change nothing");

  await writeFile(path.join(installed, "index.js"), "export const kernel = 2;\n");
  assert.deepEqual((await verify(where)).ran, PARTS, "a package laid over in the project's node_modules runs");
  assert.deepEqual((await verify(where)).ran, []);

  await mkdir(path.join(where.other, "node_modules", "genesis-compiler"), { recursive: true });
  await writeFile(path.join(where.other, "node_modules", "genesis-compiler", "index.js"), "export {};\n");
  assert.deepEqual((await verify(where)).ran, PARTS, "and so does an install in a named checkout");
});

test("inputs it can't tell run the whole check and record nothing", async (t) => {
  const where = await project(t);
  await writeFile(path.join(where.app, "notes.txt"), "not committed\n");
  const untracked = await verify(where);
  assert.deepEqual(untracked.ran, PARTS);
  assert.match(untracked.output, /The project has 1 uncommitted change .*: not an exact tree, so it runs whole and records nothing/u);
  await rm(path.join(where.app, "notes.txt"));

  await writeFile(path.join(where.other, "README.md"), "edited\n");
  assert.match((await verify(where)).output, /other has 1 uncommitted change/u);
  git(where.other, "checkout", "--", "README.md");

  const loose = path.join(where.root, "loose");
  await mkdir(loose);
  assert.match((await verify(where, { env: { APP_SOURCE: loose } })).output, /APP_SOURCE names .*loose, a folder outside Git/u);
  await mkdir(path.join(where.app, "node_modules", "packs"));
  assert.match((await verify(where, { env: { APP_SOURCE: path.join(where.app, "node_modules", "packs") } })).output,
    /APP_SOURCE names .*packs, which Git ignores in /u);
  assert.match((await verify(where, { env: { APP_OTHER_ROOT: path.join(where.root, "missing") } })).output,
    /other has no checkout at .*missing: not an exact tree/u);

  // The record never stops the check itself: a module that fails is inputs it can't read.
  await writeFile(path.join(where.app, "tooling", "verify-checkouts.mjs"), "export default () => { throw new Error(\"no source selected\"); };\n");
  commit(where.app, "a checkouts module that fails");
  const unread = await verify(where);
  assert.equal(unread.status, 0);
  assert.deepEqual(unread.ran, PARTS);
  assert.match(unread.output, /its inputs could not be read \(no source selected\)/u);
  assert.deepEqual(await records(where), []);
});

test("a failed or interrupted run, or a tree that changed while it ran, records nothing", async (t) => {
  const where = await project(t);
  const failed = await verify(where, { fail: "build" });
  assert.equal(failed.status, 1);
  assert.deepEqual(failed.ran, PARTS, "a failed part does not stop the parts after it");
  assert.match(failed.output, /^jskit verify: 1 of 3 parts failed: npm run build \(exit 1\)\. Nothing recorded\.$/mu);

  await assert.rejects(verify(where, { during: (script) => {
    if (script === "test") throw new Error("interrupted");
  } }), /interrupted/u);

  const moved = await verify(where, { during: (script) => {
    if (script === "test") execFileSync("bash", ["-c", "echo moved > README.md"], { cwd: where.other });
  } });
  assert.equal(moved.status, 0);
  assert.match(moved.output, /every part passed, but the tree or its inputs changed while it ran \(other has 1 uncommitted change.*not recorded/u);
  assert.deepEqual(await records(where), []);
  git(where.other, "checkout", "--", "README.md");
  assert.deepEqual((await verify(where)).ran, PARTS);
});

test("every part runs after one fails, and the run names each failed part; a part marked stopsTheRun ends it", async (t) => {
  const where = await project(t);
  const both = await verify(where, { fail: ["lint", "test"] });
  assert.equal(both.status, 1);
  assert.deepEqual(both.ran, PARTS);
  assert.match(both.output, /^jskit verify: 2 of 3 parts failed: npm run lint \(exit 1\), npm run test \(exit 1\)\. Nothing recorded\.$/mu);
  assert.deepEqual(await records(where), []);

  const gated = await project(t, { parts: [{ script: "lint", stopsTheRun: true }, "build", "test"] });
  const stopped = await verify(gated, { fail: ["lint", "test"] });
  assert.equal(stopped.status, 1);
  assert.deepEqual(stopped.ran, ["lint"], "a failed part marked stopsTheRun runs nothing after it");
  assert.match(stopped.output, /^jskit verify: npm run lint failed \(exit 1\), and it stops the run: npm run build, npm run test did not run\. Nothing recorded\.$/mu);
  assert.deepEqual((await verify(gated)).ran, PARTS);
});

test("named files run every part, the words going to the last, and neither read nor write a pass", async (t) => {
  const where = await project(t);
  await verify(where);
  assert.equal((await records(where)).length, 1);
  const named = await verify(where, { argv: ["tests/one.test.js"] });
  assert.equal(named.status, 0);
  assert.deepEqual(named.order, ["jskit check .", ...PARTS], "a recorded whole pass doesn't stand for a run of named files");
  assert.deepEqual(named.calls.map(({ args }) => args), [[], [], ["tests/one.test.js"]]);
  assert.match(named.output, /tests\/one\.test\.js narrows the run to part of the check: no pass is read or recorded/u);
  assert.equal((await records(where)).length, 1);
});

test("the record names what it checked, and no setting's value", async (t) => {
  const where = await project(t);
  await mkdir(path.join(where.app, "node_modules", "kernel"));
  await writeFile(path.join(where.app, "node_modules", "kernel", "index.js"), "export {};\n");
  await verify(where, { env: { APP_TOKEN: "s3cret-value" } });
  const [file] = await records(where);
  const text = await readFile(path.join(where.app, PASS_FOLDER, file), "utf8");
  assert.doesNotMatch(text, /s3cret-value/u);
  const record = JSON.parse(text);
  assert.equal(`${record.key}.json`, file);
  assert.equal(record.schema, "jskit.verify-pass.v2");
  assert.deepEqual(record.inputs.check, { command: "jskit check", catalog: CATALOG_VERSION, manifests: [] },
    "the JSKIT check is part of the pass");
  assert.equal(record.host, "test-host");
  assert.deepEqual(record.inputs.parts.map(({ script }) => script), PARTS);
  assert.equal(record.inputs.node, "v26.5.0");
  assert.equal(record.inputs.project.tree, git(where.app, "rev-parse", "HEAD^{tree}"));
  assert.match(record.inputs.project.dependencies, /^[0-9a-f]{64}$/u);
  assert.equal(record.inputs.checkouts.other.tree, git(where.other, "rev-parse", "HEAD^{tree}"));
  assert.equal(record.inputs.checkouts.other.dependencies, "none", "a checkout with nothing installed");
  assert.match(record.inputs.settings.APP_TOKEN.sha256, /^[0-9a-f]{64}$/u);
});

test("the jskit verify command runs each part as npm run <part>, and the second run on the tree runs nothing", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-verify-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = path.join(root, "parts.log");
  const part = (name) => `node -e "require('fs').appendFileSync(process.env.PARTS_LOG, '${name} ' + (process.env.PART_ONLY || '-') + ' ' + process.argv.slice(1).join(' ') + '\\\\n')"`;
  const app = await repository(root, "app", {
    ".gitignore": "node_modules/\n",
    "package.json": manifest({ parts: ["first", { script: "second", env: { PART_ONLY: "yes" } }] },
      { first: part("first"), second: part("second"), verify: "jskit verify" }),
    "package-lock.json": `${JSON.stringify({ name: "app", lockfileVersion: 3, packages: { "": { name: "app" } } }, null, 2)}\n`
  });
  const cli = (...args) => spawnSync(process.execPath, [CLI_PATH, "verify", ...args], {
    cwd: app, encoding: "utf8", env: testEnvironment({ HOME: root, PARTS_LOG: log })
  });
  const first = cli();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^JSKIT project graph is coordinated across 1 manifest\(s\)/mu, "the real JSKIT check ran first");
  assert.match(first.stdout, /jskit verify: every part passed: recorded in /u);
  assert.equal(await readFile(log, "utf8"), "first - \nsecond yes \n");
  const second = cli();
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /jskit verify: it passed on this exact tree at /u);
  assert.equal(await readFile(log, "utf8"), "first - \nsecond yes \n", "nothing ran");
  const named = cli("tests/a.test.js");
  assert.equal(named.status, 0, named.stderr);
  assert.equal(await readFile(log, "utf8"), "first - \nsecond yes \nfirst - \nsecond yes tests/a.test.js\n");

  // A JSKIT entry the app's catalog doesn't name fails the real check, and no part runs.
  const drifted = JSON.parse(await readFile(path.join(app, "package.json"), "utf8"));
  await writeFile(path.join(app, "package.json"), `${JSON.stringify({ ...drifted, dependencies: { "@jskit-ai/kernel": "0.0.1" } }, null, 2)}\n`);
  commit(app, "a JSKIT entry without the catalog");
  const failed = cli();
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stdout, /package\.json declares no @jskit-ai\/jskit-catalog: .* Run npm run jskit:update/u);
  assert.match(failed.stdout, /package\.json#dependencies\.@jskit-ai\/kernel is 0\.0\.1; expected \d+\.\d+\.\d+\. Run npm run jskit:update/u);
  assert.match(failed.stdout, /jskit verify: the JSKIT check \(jskit check\) failed: no part ran, nothing recorded\./u);
  assert.equal(await readFile(log, "utf8"), "first - \nsecond yes \nfirst - \nsecond yes tests/a.test.js\n", "no part ran");

  await writeFile(path.join(app, "package.json"), manifest({ parts: ["first", "missing"] }, { first: part("first") }));
  commit(app, "a part that is no script");
  const refused = cli();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /jskitVerify\.parts names missing, which package\.json's scripts lack/u);
});

test("a jskitRelease.manifests folder without a package.json fails jskit check, and verify at its check, before any part", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-verify-missing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = path.join(root, "parts.log");
  const app = await repository(root, "app", {
    ".gitignore": "node_modules/\n",
    "package.json": `${JSON.stringify({ name: "app", private: true, jskitRelease: { manifests: ["modules/gone"] },
      scripts: { first: `node -e "require('fs').appendFileSync(process.env.PARTS_LOG, 'first\\\\n')"`, verify: "jskit verify" },
      jskitVerify: { parts: ["first"] } }, null, 2)}\n`,
    "package-lock.json": `${JSON.stringify({ name: "app", lockfileVersion: 3, packages: { "": { name: "app" } } }, null, 2)}\n`
  });
  const cli = (...args) => spawnSync(process.execPath, [CLI_PATH, ...args], { cwd: app, encoding: "utf8", env: testEnvironment({ HOME: root, PARTS_LOG: log }) });
  const refusal = /package\.json jskitRelease\.manifests names modules\/gone, which holds no package\.json: .*Remove the entry, or restore the module's package\.json\./u;
  const checked = cli("check");
  assert.equal(checked.status, 1);
  assert.match(checked.stderr, refusal);
  const verified = cli("verify");
  assert.equal(verified.status, 1);
  assert.match(verified.stdout, refusal);
  assert.match(verified.stdout, /jskit verify: the JSKIT check \(jskit check\) failed: no part ran, nothing recorded\./u);
  assert.equal(existsSync(log), false, "no part ran");
});

// A host sends a run of named files to a test machine only once the Verification lists exactly them:
// `npm run verify --list <files>` (npm hands its --list to the script as npm_config_list) or `jskit verify --list <files>`
// runs nothing, not even the JSKIT check, and prints the test files the run would take, as `jskit test --list` does: those
// of the part the named files go to, the last that runs.
test("jskit verify --list prints the files its parts would take and runs nothing", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-verify-list-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = path.join(root, "ran.log");
  const ran = `require('fs').appendFileSync(process.env.RAN_LOG, __filename + '\\n');\n`;
  const app = await repository(root, "app", {
    ".gitignore": "node_modules/\n",
    "package.json": manifest({ parts: ["jskit:check", "test:full"] }, {
      "jskit:check": "jskit check", "test:full": "jskit test tests/server/*.test.js", verify: `node ${CLI_PATH} verify`
    }),
    "tests/server/a.test.js": ran, "tests/server/b.test.js": ran, "tests/other/c.test.js": ran
  });
  const env = testEnvironment({ HOME: root, RAN_LOG: log });
  const cli = (...args) => spawnSync(process.execPath, [CLI_PATH, "verify", ...args], { cwd: app, encoding: "utf8", env });
  // The live case: the part's own files and the named one, as a run of it would take them.
  const listed = cli("--list", "tests/server/a.test.js");
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout, "tests/server/a.test.js\ntests/server/b.test.js\nTotal: 2 files\n");
  assert.equal(cli("--list", "tests/other/c.test.js").stdout,
    "tests/other/c.test.js\ntests/server/a.test.js\ntests/server/b.test.js\nTotal: 3 files\n", "a named file the part takes");
  // As the host runs it: npm takes --list for itself and hands it to the script as npm_config_list.
  const npm = spawnSync("npm", ["run", "--silent", "verify", "--list", "tests/server/a.test.js"], { cwd: app, encoding: "utf8", env });
  assert.equal(npm.status, 0, npm.stderr);
  assert.equal(npm.stdout, "tests/server/a.test.js\ntests/server/b.test.js\nTotal: 2 files\n");
  assert.equal(existsSync(log), false, "no test file ran");
  assert.doesNotMatch(`${listed.stdout}${npm.stdout}`, /JSKIT project graph|jskit verify:/u, "nor the JSKIT check");

  const refused = (result, pattern) => {
    assert.equal(result.status, 2, result.stdout);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, pattern);
  };
  refused(cli("--list", "tests/server/gone.test.js"),
    /^jskit verify --list: no part of jskitVerify\.parts takes tests\/server\/gone\.test\.js, so a run of it would run none of it\.$/mu);
  refused(cli("--list", "--test-name-pattern=a", "tests/server/a.test.js"),
    /^jskit verify --list: --test-name-pattern=a is not a file: --list takes only the files to list\.$/mu);
  // Only the part the named files go to is listed: lint and the checks before it take no files, and change nothing.
  const lint = "node -e \"require('fs').appendFileSync(process.env.RAN_LOG, 'lint\\\\n')\"";
  await writeFile(path.join(app, "package.json"), manifest({ parts: ["lint", "generated:check", "jskit:check", "test"] },
    { lint, "generated:check": lint, "jskit:check": "jskit check", test: "jskit test" }));
  const named = cli("--list", "tests/server/a.test.js", "tests/other/c.test.js");
  assert.equal(named.status, 0, named.stderr);
  assert.equal(named.stdout, "tests/other/c.test.js\ntests/server/a.test.js\nTotal: 2 files\n");
  // The part the files go to, when it is no test runner, can't say what it takes: --list refuses and runs nothing.
  await writeFile(path.join(app, "package.json"), manifest({ parts: ["test:full", "lint"] },
    { lint, "test:full": "jskit test tests/server/*.test.js" }));
  refused(cli("--list", "tests/server/a.test.js"),
    /^jskit verify --list: npm run lint runs `node -e .*`, which can't list the files it takes \(only jskit test and playwright test can\), so --list lists nothing and runs nothing\.$/mu);
  assert.equal(existsSync(log), false, "nothing ran");
});

test("jskit verify --list asks a playwright test part for its files with Playwright's own --list", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-verify-list-pw-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = await repository(root, "app", {
    ".gitignore": "node_modules/\n",
    "package.json": manifest({ parts: ["test:e2e"] }, { "test:e2e": "playwright test", verify: "jskit verify" }),
    "playwright.config.mjs": "export default { testDir: \"e2e\" };\n",
    "e2e/a.spec.mjs": "import { test } from \"@playwright/test\";\ntest(\"a\", () => {});\n",
    "e2e/b.spec.mjs": "import { test } from \"@playwright/test\";\ntest(\"b\", () => {});\n"
  });
  await symlink(fileURLToPath(new URL("../../../node_modules", import.meta.url)), path.join(app, "node_modules"), "dir");
  const cli = (...args) => spawnSync(process.execPath, [CLI_PATH, "verify", ...args], { cwd: app, encoding: "utf8" });
  const listed = cli("--list", "e2e/a.spec.mjs");
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout, "e2e/a.spec.mjs\nTotal: 1 file\n");
  assert.equal(cli("--list").stdout, "e2e/a.spec.mjs\ne2e/b.spec.mjs\nTotal: 2 files\n");
});

test("a CI pass is named by the project's tree and the commits it checked out", () => {
  const inputs = { tree: "a".repeat(40), commits: { public: "b".repeat(40), course: "c".repeat(40) } };
  const name = ciPassName(inputs);
  assert.match(name, /^jskit-verify-pass-[0-9a-f]{40}$/u);
  assert.equal(ciPassName({ tree: inputs.tree, commits: { course: "c".repeat(40), public: "b".repeat(40) } }), name,
    "the order the commits are given in doesn't matter");
  for (const changed of [{ tree: "e".repeat(40) }, { commits: { ...inputs.commits, public: "e".repeat(40) } },
    { commits: { public: "b".repeat(40) } }]) {
    assert.notEqual(ciPassName({ ...inputs, ...changed }), name);
  }
  assert.throws(() => ciPassName({ ...inputs, commits: { public: "main" } }), /public's commit "main" is not a commit id/u);
  assert.throws(() => ciPassName({ ...inputs, commits: { "a b": "b".repeat(40) } }), /"a b" is no name for a commit/u);
});

test("a CI pass is reused only while GitHub keeps an artifact of that name", async () => {
  const name = `jskit-verify-pass-${"f".repeat(40)}`;
  const asked = [];
  const answering = (artifacts, status = 200) => async (url, options) => {
    asked.push({ url: String(url), authorization: options.headers.Authorization });
    return { ok: status === 200, status, json: async () => ({ total_count: artifacts.length, artifacts }) };
  };
  const ask = (fetch) => recordedCiPass({ name, repository: "owner/app", token: "t0ken", fetch });
  assert.equal(await ask(answering([])), null);
  assert.equal(asked[0].url, `https://api.github.com/repos/owner/app/actions/artifacts?name=${name}&per_page=100`);
  assert.equal(asked[0].authorization, "Bearer t0ken");
  assert.equal(await ask(answering([{ name, expired: true, workflow_run: { id: 6 } }])), null, "an expired record is none");
  assert.equal(await ask(answering([{ name: `${name}0`, expired: false, workflow_run: { id: 8 } }])), null, "another name is none");
  assert.deepEqual(await ask(answering([
    { name, expired: false, created_at: "2026-12-01T10:00:00Z", workflow_run: { id: 7, head_sha: "2".repeat(40) } }
  ])), { runId: 7, headSha: "2".repeat(40), createdAt: "2026-12-01T10:00:00Z" });
  await assert.rejects(ask(answering([], 403)), /GitHub answered 403/u);
});

test("jskit verify-pass writes the pass's name and whether to reuse it, verifying when it can't read the records", async (t) => {
  const where = await project(t);
  const outputs = path.join(where.root, "outputs");
  const commitId = "b".repeat(40);
  const tree = git(where.app, "rev-parse", "HEAD^{tree}");
  const name = ciPassName({ tree, commits: { other: commitId } });
  const lines = [];
  const pass = (env, fetch) => runVerifyPass({ projectRoot: where.app, argv: ["--commit", `other=${commitId}`], env, fetch,
    print: (line) => lines.push(line) });

  await pass({ GITHUB_OUTPUT: outputs });
  assert.match(lines.at(-1), /no pass is recorded as jskit-verify-pass-[0-9a-f]{40}: verifying/u);
  assert.match(lines.at(-2), /no GITHUB_TOKEN and GITHUB_REPOSITORY to read recorded passes: verifying/u);
  const github = { GITHUB_OUTPUT: outputs, GITHUB_TOKEN: "t0ken", GITHUB_REPOSITORY: "owner/app" };
  await pass(github, async () => ({ ok: false, status: 500, json: async () => ({}) }));
  assert.match(lines.at(-2), /the recorded passes could not be read \(GitHub answered 500 for the recorded passes\): verifying/u);
  await pass(github, async () => ({ ok: true, status: 200, json: async () => ({ artifacts: [
    { name, expired: false, created_at: "2026-12-01T10:00:00Z", workflow_run: { id: 7, head_sha: "2".repeat(40) } }
  ] }) }));
  assert.match(lines.at(-1), new RegExp(`passed in run 7 \\(commit 222222222222, 2026-12-01T10:00:00Z\\): not run again\\. Its record is the artifact ${name}; delete it to verify again`, "u"));
  assert.equal(await readFile(outputs, "utf8"), [false, false, true].map((reuse) => `name=${name}\nreuse=${reuse}\n`).join(""));

  // On the command line, a commit a step could not resolve stops the run before anything is checked out.
  const cli = (...args) => spawnSync(process.execPath, [CLI_PATH, "verify-pass", ...args], {
    cwd: where.app, encoding: "utf8", env: testEnvironment()
  });
  const unresolved = cli("--commit", "other=");
  assert.equal(unresolved.status, 1);
  assert.match(unresolved.stderr, /other's commit "" is not a commit id/u);
  assert.match(cli("--other").stderr, /Unknown argument: --other/u);
  await writeFile(path.join(where.app, "notes.txt"), "not committed\n");
  assert.match(cli("--commit", `other=${commitId}`).stderr, /The project has 1 uncommitted change .*: a CI pass names an exact tree/u);
});
