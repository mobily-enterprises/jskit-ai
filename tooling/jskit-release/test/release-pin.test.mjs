import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { copyFixtureTemplate, fixtureTemplate, publicationFixture, publicationTemplate } from "./support/npm-publication-fixture.mjs";
import { snapshotFiles } from "../src/npm-publication.mjs";
import { discoverManifests, discoverReleasePackages, validateReleaseState } from "../src/release.mjs";

// The fixture's template is made as the file loads, outside every test's time limit (Node bills a top-level before hook
// to the first test).
await Promise.all([publicationTemplate("jskit"), publicationTemplate("file-linked")]);

test("a root package and its file: dependency release together in dependency order", async t => {
  const f = await publicationFixture(t, "file-linked");
  const [compiler, stack] = f.packages;
  const pluginManifest = path.join(f.repo, "plugins/tool/plugin.json");
  await mkdir(path.dirname(pluginManifest), { recursive: true });
  await writeFile(pluginManifest, '{"name":"tool","version":"1.0.0"}\n');
  compiler.packageJson.jskitRelease = { versionFiles: ["plugins/tool/plugin.json"] };
  await writeFile(path.join(compiler.dir, "package.json"), JSON.stringify(compiler.packageJson) + "\n");
  await f.publishedAll();
  f.git("add", "."); f.git("commit", "-m", "Declare plugin version file"); f.git("push", "origin", "main");

  const unchanged = f.run(["publish", "--dry-run"], { NPM_TOKEN: "" });
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.match(unchanged.stdout, /0\/2 packages need publication/u);

  await writeFile(path.join(compiler.dir, "index.js"), "export const value = 2;\n");
  await writeFile(path.join(stack.dir, "index.js"), "export const value = 2;\n");
  f.git("commit", "-am", "Change both packages"); f.git("push", "origin", "main");
  const result = f.run(["publish"]);
  assert.equal(result.status, 0, result.stderr);
  const root = JSON.parse(await readFile(path.join(f.repo, "package.json"), "utf8"));
  assert.equal(root.version, "1.0.1");
  assert.equal(root.devDependencies["tool-stack"], "file:packages/tool-stack");
  assert.equal(JSON.parse(await readFile(path.join(stack.dir, "package.json"), "utf8")).version, "1.0.1");
  assert.equal(JSON.parse(await readFile(pluginManifest, "utf8")).version, "1.0.1");
  assert.equal(f.git("log", "-1", "--format=%s").toString().trim(), "Release tool-stack@1.0.1, tool-compiler@1.0.1");
  const publications = (await f.calls()).filter(call => call.args[0] === "publish");
  assert.deepEqual(publications.map(call => path.basename(call.args[1])), ["tool-stack-1.0.1.tgz", "tool-compiler-1.0.1.tgz"]);
});

test("a version file that disagrees with its package fails the release state check every release runs", async t => {
  const f = await publicationFixture(t, "file-linked");
  const [compiler] = f.packages;
  await writeFile(path.join(f.repo, "plugin.json"), '{"version":"0.9.0"}\n');
  compiler.packageJson.jskitRelease = { versionFiles: ["plugin.json"] };
  await writeFile(path.join(compiler.dir, "package.json"), JSON.stringify(compiler.packageJson) + "\n");
  await assert.rejects(validateReleaseState(await discoverReleasePackages(f.repo), f.repo),
    /plugin\.json has version 0\.9\.0; expected 1\.0\.0/u);
});

// The consumer and its origin, made once per test process (with its starter branch, once more) and copied beside each
// test's fixture repository.
async function consumerRepository(f, { starter = false } = {}) {
  const template = await fixtureTemplate(`consumer:${starter}`, directory => makeConsumer(directory, starter));
  await copyFixtureTemplate(template, f.directory, { consumer: "consumer.git" });
  const consumer = path.join(f.directory, "consumer");
  return { consumer, git: (...args) => execFileSync("git", args, { cwd: consumer, stdio: "pipe" }) };
}

async function makeConsumer(directory, starter) {
  const consumer = path.join(directory, "consumer");
  const manifests = {
    "package.json": { name: "consumer", private: true, workspaces: ["packages/*"], jskitRelease: { manifests: ["composed/y"] },
      dependencies: { "@jskit-ai/a": "^0.9.0", "@jskit-ai/b": "1.0.0", "left-pad": "^1.0.0", "@jskit-ai/local": "file:vendor/local" } },
    "packages/x/package.json": { name: "x", private: true, devDependencies: { "@jskit-ai/a": "~0.9.1" } },
    "composed/y/package.json": { name: "y", private: true, dependencies: { "@jskit-ai/a": "0.9.0" } }
  };
  manifests["package-lock.json"] = { name: "consumer", lockfileVersion: 3, packages: {
    "": { name: "consumer" },
    "node_modules/@jskit-ai/a": { version: "0.9.0" },
    "node_modules/@jskit-ai/b": { version: "1.0.0" },
    "packages/x/node_modules/@jskit-ai/a": { version: "0.9.1" },
    "node_modules/left-pad": { version: "1.0.0" }
  } };
  for (const [file, json] of Object.entries(manifests)) {
    await mkdir(path.dirname(path.join(consumer, file)), { recursive: true });
    await writeFile(path.join(consumer, file), JSON.stringify(json, null, 2) + "\n");
  }
  const git = (...args) => execFileSync("git", args, { cwd: consumer, stdio: "pipe" });
  git("init", "--initial-branch=main");
  git("config", "user.email", "release-test@example.invalid");
  git("config", "user.name", "Release test");
  git("config", "commit.gpgsign", "false");
  git("add", "."); git("commit", "-m", "Consumer");
  execFileSync("git", ["init", "--bare", "--initial-branch=main", path.join(directory, "consumer.git")], { stdio: "pipe" });
  git("remote", "add", "origin", path.join(directory, "consumer.git"));
  git("push", "origin", "main");
  if (starter) {
    // A consumer kept on a second branch beside main, as a project starter is.
    git("switch", "-c", "public");
    git("commit", "--allow-empty", "-m", "Starter");
    git("push", "origin", "public");
  }
}

test("pin --no-commit installs the released versions and leaves the edits uncommitted", async t => {
  const f = await publicationFixture(t, "jskit");
  const { consumer, git } = await consumerRepository(f);
  const head = git("rev-parse", "HEAD").toString();
  const result = f.run(["pin", "--from", f.repo, "--no-commit"], {}, consumer);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /pins installed; not committed/u);
  assert.equal((await f.calls()).filter(call => call.args[0] === "install").length, 1);
  assert.equal(JSON.parse(await readFile(path.join(consumer, "package.json"), "utf8")).dependencies["@jskit-ai/a"], "^1.0.0");
  assert.equal(git("rev-parse", "HEAD").toString(), head);
  assert.equal(git("ls-remote", "origin", "refs/heads/main").toString().split("\t")[0] + "\n", head);
  assert.match(git("status", "--porcelain").toString(), /package\.json/u);
  assert.deepEqual((await f.calls()).find(call => call.args[0] === "install").lockKeys,
    ["", "node_modules/left-pad"], "pinned packages are resolved afresh; other locked packages stay");
});

test("pin --no-commit accepts a clone ahead of origin's main and pushes nothing", async t => {
  const f = await publicationFixture(t, "jskit");
  const { consumer, git } = await consumerRepository(f);
  const main = git("rev-parse", "HEAD").toString();
  git("commit", "--allow-empty", "-m", "Local work");
  const head = git("rev-parse", "HEAD").toString();
  const result = f.run(["pin", "--from", f.repo, "--no-commit"], {}, consumer);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /pins installed; not committed/u);
  assert.equal(JSON.parse(await readFile(path.join(consumer, "package.json"), "utf8")).dependencies["@jskit-ai/a"], "^1.0.0");
  assert.equal(git("rev-parse", "HEAD").toString(), head);
  assert.equal(git("ls-remote", "origin", "refs/heads/main").toString().split("\t")[0] + "\n", main);
});

test("pin --no-commit refuses a clone behind or diverged from origin's main", async t => {
  const f = await publicationFixture(t, "jskit");
  const { consumer, git } = await consumerRepository(f);
  const assertRefused = async () => {
    const result = f.run(["pin", "--from", f.repo, "--no-commit"], {}, consumer);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /requires HEAD to contain origin's main branch/u);
    assert.equal((await f.calls()).filter(call => call.args[0] === "install").length, 0);
    assert.equal(JSON.parse(await readFile(path.join(consumer, "package.json"), "utf8")).dependencies["@jskit-ai/a"], "^0.9.0");
    assert.equal(git("status", "--porcelain").toString(), "");
  };
  const other = path.join(f.directory, "other");
  const otherGit = (...args) => execFileSync("git", args, { cwd: other, stdio: "pipe" });
  execFileSync("git", ["clone", path.join(f.directory, "consumer.git"), other], { stdio: "pipe" });
  otherGit("-c", "user.email=release-test@example.invalid", "-c", "user.name=Release test", "commit", "--allow-empty", "-m", "Moved on");
  otherGit("push", "origin", "main");

  await assertRefused(); // behind, and this clone has never seen the new commit
  git("fetch", "origin");
  await assertRefused(); // behind, with the new commit fetched
  git("commit", "--allow-empty", "-m", "Local work");
  await assertRefused(); // diverged
});

test("a pin that pushes still refuses a clone ahead of origin's main", async t => {
  const f = await publicationFixture(t, "jskit");
  const { consumer, git } = await consumerRepository(f);
  const main = git("rev-parse", "HEAD").toString();
  git("commit", "--allow-empty", "-m", "Local work");
  const result = f.run(["pin", "--from", f.repo], {}, consumer);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires HEAD to match origin's main branch/u);
  assert.equal((await f.calls()).filter(call => call.args[0] === "install").length, 0);
  assert.equal(git("ls-remote", "origin", "refs/heads/main").toString().split("\t")[0] + "\n", main);
});

// The consumer on its starter branch, with origin's heads of both branches.
async function starterBranch(f) {
  const repository = await consumerRepository(f, { starter: true });
  const { git } = repository;
  const remoteHead = branch => git("ls-remote", "origin", `refs/heads/${branch}`).toString().split("\t")[0];
  return { ...repository, remoteHead, main: remoteHead("main"), starter: remoteHead("public") };
}

test("pin --branch pins a named branch, commits and pushes it, and leaves main alone", async t => {
  const f = await publicationFixture(t, "jskit");
  const { consumer, git, remoteHead, main, starter } = await starterBranch(f);
  const result = f.run(["pin", "--from", f.repo, "--branch", "public"], {}, consumer);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /consumer: pushed [0-9a-f]+ Consume released packages/u);
  assert.equal(JSON.parse(await readFile(path.join(consumer, "package.json"), "utf8")).dependencies["@jskit-ai/a"], "^1.0.0");
  assert.equal(git("rev-parse", "HEAD^").toString().trim(), starter, "the pin commit sits on the starter branch");
  assert.equal(remoteHead("public"), git("rev-parse", "HEAD").toString().trim());
  assert.equal(remoteHead("main"), main);

  const repeat = f.run(["pin", "--from", f.repo, "--branch", "public"], {}, consumer);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(repeat.stdout, /pins already match the released versions/u);
});

test("pin --branch refuses a checkout of another branch, and a pin without it still refuses that branch", async t => {
  const f = await publicationFixture(t, "jskit");
  const { consumer, git, remoteHead, main, starter } = await starterBranch(f);
  const refused = async (args, pattern) => {
    const result = f.run(["pin", "--from", f.repo, ...args], {}, consumer);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, pattern);
    assert.equal((await f.calls()).filter(call => call.args[0] === "install").length, 0);
    assert.equal(git("status", "--porcelain").toString(), "");
  };
  // A pin is refused as a pin, never as a publish.
  await refused([], /^jskit-release failed: pin requires the main branch\.$/mu);
  git("switch", "main");
  await refused(["--branch", "public"], /pin --branch public requires the public branch/u);
  await refused(["--branch", "accounts"], /pin --branch accounts requires the accounts branch/u);
  assert.deepEqual([remoteHead("main"), remoteHead("public")], [main, starter]);
});

test("pin --branch --no-push commits the pin on the branch and pushes nothing", async t => {
  const f = await publicationFixture(t, "jskit");
  const { consumer, git, remoteHead, main, starter } = await starterBranch(f);
  const result = f.run(["pin", "--from", f.repo, "--branch", "public", "--no-push"], {}, consumer);
  assert.equal(result.status, 0, result.stderr);
  const head = git("rev-parse", "HEAD").toString().trim();
  assert.match(result.stdout, new RegExp(`consumer: committed ${head.slice(0, 7)}[0-9a-f]* Consume released packages on public; not pushed`, "u"));
  assert.equal(git("log", "-1", "--format=%s").toString().trim(), "Consume released packages");
  assert.equal(git("rev-parse", "HEAD^").toString().trim(), starter);
  assert.equal(git("status", "--porcelain").toString(), "");
  assert.deepEqual([remoteHead("main"), remoteHead("public")], [main, starter], "nothing pushed");

  // Its commit must sit directly on origin's branch, so a checkout ahead of it is refused.
  const again = f.run(["pin", "--from", f.repo, "--branch", "public", "--no-push"], {}, consumer);
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /pin --branch public requires HEAD to match origin's public branch/u);
});

test("pin --branch --no-commit installs on the named branch and leaves the edits uncommitted", async t => {
  const f = await publicationFixture(t, "jskit");
  const { consumer, git, remoteHead, starter } = await starterBranch(f);
  const result = f.run(["pin", "--from", f.repo, "--branch", "public", "--no-commit"], {}, consumer);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /pins installed; not committed/u);
  assert.equal(git("rev-parse", "HEAD").toString().trim(), starter);
  assert.match(git("status", "--porcelain").toString(), /package\.json/u);
  assert.equal(remoteHead("public"), starter);
});

test("pin follows released versions, keeps range prefixes, retries npm propagation, commits and pushes", async t => {
  const f = await publicationFixture(t, "jskit");
  const { consumer, git } = await consumerRepository(f);
  const before = await snapshotFiles(consumer);
  const dry = f.run(["pin", "--from", f.repo, "--dry-run"], {}, consumer);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /package\.json: dependencies\.@jskit-ai\/a \^0\.9\.0 -> \^1\.0\.0/u);
  assert.match(dry.stdout, /packages\/x\/package\.json: devDependencies\.@jskit-ai\/a ~0\.9\.1 -> ~1\.0\.0/u);
  assert.match(dry.stdout, /composed\/y\/package\.json: dependencies\.@jskit-ai\/a 0\.9\.0 -> 1\.0\.0/u);
  assert.doesNotMatch(dry.stdout, /already name/u, "composed/y is no workspace, so its entry is not redundant");
  assert.deepEqual(await snapshotFiles(consumer), before);
  assert.equal((await f.calls()).length, 0);

  const result = f.run(["pin", "--from", f.repo], { RELEASE_TEST_INSTALL_FAILURES: "1", JSKIT_RELEASE_RETRY_DELAY_MS: "10" }, consumer);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /npm does not serve the new versions yet; retrying/u);
  const calls = await f.calls();
  const installs = calls.filter(call => call.args[0] === "install");
  assert.equal(installs.length, 2);
  // Both installs ran with npm's update notifier off, as every npm the release starts does.
  assert.deepEqual(installs.map(call => call.updateNotifier), ["false", "false"]);
  // The first install reads through the operator's npm cache; the retry through a throwaway one, so a stale package
  // list cached before the release is not read again and the operator's cache stays warm for later installs.
  assert.equal(calls.some(call => call.args[0] === "cache"), false, "the operator's npm cache is never cleaned");
  assert.ok(installs[0].args.includes("--prefer-online"));
  assert.equal(installs[0].args.includes("--cache"), false);
  const cache = installs[1].args[installs[1].args.indexOf("--cache") + 1];
  assert.ok(installs[1].args.includes("--cache") && path.isAbsolute(cache), installs[1].args.join(" "));
  assert.equal(existsSync(cache), false, "the throwaway cache is removed");
  const root = JSON.parse(await readFile(path.join(consumer, "package.json"), "utf8"));
  assert.deepEqual(root.dependencies, { "@jskit-ai/a": "^1.0.0", "@jskit-ai/b": "1.0.0", "left-pad": "^1.0.0", "@jskit-ai/local": "file:vendor/local" });
  assert.equal(JSON.parse(await readFile(path.join(consumer, "packages/x/package.json"), "utf8")).devDependencies["@jskit-ai/a"], "~1.0.0");
  assert.equal(JSON.parse(await readFile(path.join(consumer, "composed/y/package.json"), "utf8")).dependencies["@jskit-ai/a"], "1.0.0");
  assert.equal(git("log", "-1", "--format=%s").toString().trim(), "Consume released packages");
  assert.equal(git("rev-parse", "HEAD").toString(), git("ls-remote", "origin", "refs/heads/main").toString().split("\t")[0] + "\n");

  const repeat = f.run(["pin", "--from", f.repo], {}, consumer);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(repeat.stdout, /pins already match the released versions/u);
});

// The consumer's root package.json declares an after-pin command, committed and pushed as a release needs it.
async function declareAfterPin(consumer, git, afterPin) {
  const file = path.join(consumer, "package.json");
  const root = JSON.parse(await readFile(file, "utf8"));
  root.jskitRelease = { ...root.jskitRelease, afterPin };
  await writeFile(file, JSON.stringify(root, null, 2) + "\n");
  git("commit", "-am", "Declare an after-pin command"); git("push", "origin", "main");
}

// What a run of the after-pin command saw: where it ran, how many installs the pin had made by then, and PATH's first entry.
const AFTER_PIN_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const installs = fs.readFileSync(process.env.RELEASE_TEST_LOG, "utf8").trim().split("\\n").filter(line => JSON.parse(line).args[0] === "install").length;
fs.appendFileSync("after-pin.jsonl", JSON.stringify({ cwd: process.cwd(), installs, firstPath: process.env.PATH.split(path.delimiter)[0] }) + "\\n");
console.log("synced the files that follow the pins");
`;

test("pin runs the repository's afterPin command on the installed versions, and its changes join the pin commit", async t => {
  const f = await publicationFixture(t, "jskit");
  const { consumer, git } = await consumerRepository(f);
  await declareAfterPin(consumer, git, [process.execPath, "-e", AFTER_PIN_SCRIPT]);
  const runs = async () => existsSync(path.join(consumer, "after-pin.jsonl"))
    ? (await readFile(path.join(consumer, "after-pin.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line)) : [];

  const dry = f.run(["pin", "--from", f.repo, "--dry-run"], {}, consumer);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^consumer: would run \[".+"\] after the install \(jskitRelease\.afterPin\)$/mu, "one line, the argv as JSON");
  assert.deepEqual(await runs(), [], "a dry run runs nothing");

  const result = f.run(["pin", "--from", f.repo], {}, consumer);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /synced the files that follow the pins/u, "its output is shown");
  const root = await realpath(consumer);
  assert.deepEqual(await runs(), [{ cwd: root, installs: 1, firstPath: path.join(root, "node_modules", ".bin") }],
    "it ran once, in the repository root, after the install, with the repository's installed bins first");
  assert.equal(git("log", "-1", "--format=%s").toString().trim(), "Consume released packages");
  const committed = git("show", "--name-only", "--format=", "HEAD").toString().trim().split("\n");
  assert.ok(["after-pin.jsonl", "package.json", "packages/x/package.json"].every(file => committed.includes(file)), committed.join(", "));
  assert.equal(git("rev-parse", "HEAD").toString(), git("ls-remote", "origin", "refs/heads/main").toString().split("\t")[0] + "\n");

  const repeat = f.run(["pin", "--from", f.repo], {}, consumer);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(repeat.stdout, /pins already match the released versions/u);
  assert.equal((await runs()).length, 1, "nothing pinned, nothing run");
});

test("pin --no-commit and --no-push run the afterPin command too, leaving or committing its changes with the pins", async t => {
  {
    const f = await publicationFixture(t, "jskit");
    const { consumer, git } = await consumerRepository(f);
    await declareAfterPin(consumer, git, [process.execPath, "-e", AFTER_PIN_SCRIPT]);
    const head = git("rev-parse", "HEAD").toString();
    const rehearsal = f.run(["pin", "--from", f.repo, "--no-commit"], {}, consumer);
    assert.equal(rehearsal.status, 0, rehearsal.stderr);
    assert.match(rehearsal.stdout, /pins installed; not committed/u);
    assert.equal(git("rev-parse", "HEAD").toString(), head);
    assert.match(git("status", "--porcelain").toString(), /\?\? after-pin\.jsonl/u);
  }
  {
    const f = await publicationFixture(t, "jskit");
    const { consumer, git } = await consumerRepository(f);
    await declareAfterPin(consumer, git, [process.execPath, "-e", AFTER_PIN_SCRIPT]);
    const origin = git("ls-remote", "origin", "refs/heads/main").toString().split("\t")[0];
    const committed = f.run(["pin", "--from", f.repo, "--no-push"], {}, consumer);
    assert.equal(committed.status, 0, committed.stderr);
    assert.match(git("show", "--name-only", "--format=", "HEAD").toString(), /^after-pin\.jsonl$/mu);
    assert.equal(git("status", "--porcelain").toString(), "");
    assert.equal(git("ls-remote", "origin", "refs/heads/main").toString().split("\t")[0], origin, "nothing pushed");
  }
});

test("a failing afterPin command fails the pin before its commit, showing its output, and a malformed one is refused before any change", async t => {
  const f = await publicationFixture(t, "jskit");
  const { consumer, git } = await consumerRepository(f);
  await declareAfterPin(consumer, git, [process.execPath, "-e", "console.error('the copies could not be synced'); process.exit(3)"]);
  const head = git("rev-parse", "HEAD").toString();
  const failed = f.run(["pin", "--from", f.repo], {}, consumer);
  assert.notEqual(failed.status, 0, failed.stdout);
  assert.match(failed.stderr, /jskitRelease\.afterPin \[".+\] failed with exit code 3, so the pin was not committed\. the copies could not be synced/u);
  assert.equal(git("rev-parse", "HEAD").toString(), head);
  assert.equal(git("ls-remote", "origin", "refs/heads/main").toString().split("\t")[0] + "\n", head, "nothing pushed");

  // A malformed afterPin is refused before any change, so one consumer takes each in turn.
  const installs = (await f.calls()).filter(call => call.args[0] === "install").length;
  for (const afterPin of ["genesis skills sync", [], ["genesis", 3], ["genesis", " "], null]) {
    await declareAfterPin(consumer, git, afterPin);
    const declared = git("rev-parse", "HEAD").toString();
    for (const args of [[], ["--dry-run"], ["--no-commit"]]) {
      const refused = f.run(["pin", "--from", f.repo, ...args], {}, consumer);
      assert.notEqual(refused.status, 0, `${JSON.stringify(afterPin)} ${args}: ${refused.stdout}`);
      assert.match(refused.stderr, /package\.json jskitRelease\.afterPin must be a command and its arguments, a non-empty array of non-empty strings run without a shell/u);
    }
    assert.equal((await f.calls()).filter(call => call.args[0] === "install").length, installs, "nothing installed");
    assert.equal(git("status", "--porcelain").toString(), "", "nothing changed");
    assert.equal(git("rev-parse", "HEAD").toString(), declared, "nothing committed");
  }
});

// An app that declares @jskit-ai/jskit-catalog carries that catalog's block in AGENTS.md (jskit check's
// agents/jskit-block). The pin writes the block of the catalog it installed and commits it with the pins, so a release
// that changes the block never leaves its dependents failing their check until someone runs jskit agents.
test("pin writes the installed catalog's JSKIT block in AGENTS.md, and it joins the pin commit", async t => {
  const f = await publicationFixture(t, "jskit");
  const { consumer, git } = await consumerRepository(f);
  const catalog = fileURLToPath(new URL("../../jskit-catalog", import.meta.url));
  const block = await readFile(path.join(catalog, "app-guidance/AGENTS.block.md"), "utf8");
  const manifest = JSON.parse(await readFile(path.join(consumer, "package.json"), "utf8"));
  manifest.devDependencies = { "@jskit-ai/jskit-catalog": "0.2.116" };
  await writeFile(path.join(consumer, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  await writeFile(path.join(consumer, "AGENTS.md"), "<!-- jskit:begin app guidance (written by npx jskit agents; edit outside " +
    "this block) -->\nAn older catalog's guidance.\n<!-- jskit:end app guidance -->\n\n# Consumer\n\nThe app's own rules.\n");
  await writeFile(path.join(consumer, ".gitignore"), "node_modules/\n");
  git("add", "."); git("commit", "-m", "Declare the catalog"); git("push", "origin", "main");
  await mkdir(path.join(consumer, "node_modules/@jskit-ai"), { recursive: true });
  await symlink(catalog, path.join(consumer, "node_modules/@jskit-ai/jskit-catalog"), "dir");

  const dry = f.run(["pin", "--from", f.repo, "--dry-run"], {}, consumer);
  assert.equal(dry.status, 0, dry.stderr);
  const beforePin = await readFile(path.join(consumer, "AGENTS.md"), "utf8");

  const result = f.run(["pin", "--from", f.repo], {}, consumer);
  assert.equal(result.status, 0, result.stderr);
  const agents = await readFile(path.join(consumer, "AGENTS.md"), "utf8");
  assert.ok(agents.includes(`edit outside this block) -->\n${block}<!-- jskit:end app guidance -->`), agents.slice(0, 400));
  assert.doesNotMatch(agents, /An older catalog's guidance/u);
  assert.match(agents, /The app's own rules\./u);
  const committed = git("show", "--name-only", "--format=", "HEAD").toString().trim().split("\n");
  assert.ok(["AGENTS.md", "package.json"].every(file => committed.includes(file)), committed.join(", "));
  assert.equal(git("status", "--porcelain").toString(), "");
  // The dry run says it would write the block, and writes nothing.
  assert.match(dry.stdout, /^consumer: would write the installed catalog's JSKIT block in AGENTS\.md \(jskit agents\) after the install$/mu);
  assert.match(beforePin, /An older catalog's guidance/u, "a dry run writes nothing");
});

// A repository's modules are its root's npm workspaces and the folders its root's jskitRelease.manifests names (a module
// it composes itself). An entry the workspaces already cover is redundant, which the pin says, and a folder that holds
// no package.json is refused before any change.
test("pin refuses a jskitRelease.manifests folder that holds no package.json, and names the entries the workspaces cover", async t => {
  const f = await publicationFixture(t, "jskit");
  const { consumer, git } = await consumerRepository(f);
  const file = path.join(consumer, "package.json");
  const declare = async (manifests, message) => {
    const root = JSON.parse(await readFile(file, "utf8"));
    root.jskitRelease = { manifests };
    await writeFile(file, JSON.stringify(root, null, 2) + "\n");
    git("commit", "-am", message); git("push", "origin", "main");
  };
  await declare(["composed/y", "packages/*", "composed/gone"], "Name a module that is gone");
  for (const args of [["--dry-run"], ["--no-commit"], []]) {
    const refused = f.run(["pin", "--from", f.repo, ...args], {}, consumer);
    assert.notEqual(refused.status, 0, `${args}: ${refused.stdout}`);
    assert.match(refused.stderr, /package\.json jskitRelease\.manifests names composed\/gone, which holds no package\.json/u);
  }
  assert.equal((await f.calls()).filter(call => call.args[0] === "install").length, 0, "nothing installed");
  assert.equal(git("status", "--porcelain").toString(), "", "nothing changed");

  await declare(["composed/y", "packages/*"], "Name the modules");
  const dry = f.run(["pin", "--from", f.repo, "--dry-run"], {}, consumer);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^consumer: package\.json jskitRelease\.manifests names packages\/\*, which the root's workspaces already name: remove those entries; the workspaces find each module\.$/mu);
  assert.match(dry.stdout, /composed\/y\/package\.json: dependencies\.@jskit-ai\/a 0\.9\.0 -> 1\.0\.0/u);
});

// An app whose root declares @jskit-ai/jskit-catalog has one JSKIT version, that catalog's: the pin of a release that
// publishes the catalog runs the released catalog's own writer (the one jskit update runs), which sets the root's catalog
// to its exact version and every other @jskit-ai/* entry, in the root and in each workspace module, to the catalog's
// version of the package, exact whatever range it had. Other released packages still follow their versions.
async function catalogApp(f) {
  const consumer = path.join(f.directory, "app");
  const files = {
    "package.json": { name: "app", private: true, workspaces: ["modules/*"], jskitRelease: { manifests: ["composed/z"] },
      scripts: { "jskit:update": "npx --yes @jskit-ai/jskit-catalog@latest update", "jskit:check": "jskit check" },
      dependencies: { "@jskit-ai/a": "^0.9.0", "tool-compiler": "^0.9.0", "left-pad": "^1.0.0" },
      devDependencies: { "@jskit-ai/jskit-catalog": "0.9.0" } },
    "modules/x/package.json": { name: "x", private: true, dependencies: { "@jskit-ai/b": "0.9.0" },
      optionalDependencies: { "@jskit-ai/a": "~0.9.1" } },
    // A module the app composes itself, named by jskitRelease.manifests rather than the workspaces.
    "composed/z/package.json": { name: "z", private: true, devDependencies: { "@jskit-ai/a": "^0.9.0" } },
    "package-lock.json": { name: "app", lockfileVersion: 3, packages: { "": { name: "app" },
      "node_modules/@jskit-ai/a": { version: "0.9.0" }, "node_modules/left-pad": { version: "1.0.0" } } },
    ".gitignore": "node_modules/\n"
  };
  for (const [file, value] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(consumer, file)), { recursive: true });
    await writeFile(path.join(consumer, file), typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
  }
  const git = (...args) => execFileSync("git", args, { cwd: consumer, stdio: "pipe" });
  git("init", "--initial-branch=main");
  git("config", "user.email", "release-test@example.invalid");
  git("config", "user.name", "Release test");
  git("config", "commit.gpgsign", "false");
  git("add", "."); git("commit", "-m", "App");
  execFileSync("git", ["init", "--bare", "--initial-branch=main", path.join(f.directory, "app.git")], { stdio: "pipe" });
  git("remote", "add", "origin", path.join(f.directory, "app.git"));
  git("push", "origin", "main");
  // The pin's jskit agents step runs the installed catalog, which the fixture's npm does not install.
  await mkdir(path.join(consumer, "node_modules/@jskit-ai"), { recursive: true });
  await symlink(fileURLToPath(new URL("../../jskit-catalog", import.meta.url)), path.join(consumer, "node_modules/@jskit-ai/jskit-catalog"), "dir");
  return { consumer, git };
}

test("pin sets a catalog app's catalog and every JSKIT entry in its root and workspaces to the released catalog's versions", async t => {
  const f = await publicationFixture(t, "jskit");
  await f.addPackage("@jskit-ai/jskit-catalog", { files: ["catalog", "scripts"] });
  f.regenerate();
  // Another repository's release in the same pin, whose package the app depends on with a range.
  const other = await publicationFixture(t, "file-linked");
  const { consumer, git } = await catalogApp(f);
  const before = await snapshotFiles(consumer);

  const dry = f.run(["pin", "--from", f.repo, "--from", other.repo, "--dry-run"], {}, consumer);
  assert.equal(dry.status, 0, dry.stderr);
  for (const line of ["package.json: dependencies.@jskit-ai/a ^0.9.0 -> 1.0.0", "package.json: devDependencies.@jskit-ai/jskit-catalog 0.9.0 -> 1.0.0",
    "package.json: dependencies.tool-compiler ^0.9.0 -> ^1.0.0", "modules/x/package.json: dependencies.@jskit-ai/b 0.9.0 -> 1.0.0",
    "modules/x/package.json: optionalDependencies.@jskit-ai/a ~0.9.1 -> 1.0.0", "composed/z/package.json: devDependencies.@jskit-ai/a ^0.9.0 -> 1.0.0"]) {
    assert.ok(dry.stdout.split("\n").includes(`app: ${line}`), `${line}\n${dry.stdout}`);
  }
  assert.deepEqual(await snapshotFiles(consumer), before, "a dry run writes nothing");

  const result = f.run(["pin", "--from", f.repo, "--from", other.repo, "--no-commit"], {}, consumer);
  assert.equal(result.status, 0, result.stderr);
  const root = JSON.parse(await readFile(path.join(consumer, "package.json"), "utf8"));
  assert.deepEqual(root.dependencies, { "@jskit-ai/a": "1.0.0", "tool-compiler": "^1.0.0", "left-pad": "^1.0.0" });
  assert.deepEqual(root.devDependencies, { "@jskit-ai/jskit-catalog": "1.0.0" });
  const module = JSON.parse(await readFile(path.join(consumer, "modules/x/package.json"), "utf8"));
  assert.deepEqual([module.dependencies, module.optionalDependencies], [{ "@jskit-ai/b": "1.0.0" }, { "@jskit-ai/a": "1.0.0" }]);
  assert.deepEqual(JSON.parse(await readFile(path.join(consumer, "composed/z/package.json"), "utf8")).devDependencies, { "@jskit-ai/a": "1.0.0" });
  assert.equal((await f.calls()).filter(call => call.args[0] === "install").length, 1);

  const repeat = f.run(["pin", "--from", f.repo, "--from", other.repo, "--dry-run"], {}, consumer);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(repeat.stdout, /pins already match the released versions/u);
  assert.equal(git("rev-parse", "HEAD").toString(), git("ls-remote", "origin", "refs/heads/main").toString().split("\t")[0] + "\n", "nothing committed");
});

test("pin moves the JSKIT entries of a catalog app's module that only a file: dependency names", async t => {
  const f = await publicationFixture(t, "jskit");
  await f.addPackage("@jskit-ai/jskit-catalog", { files: ["catalog", "scripts"] });
  f.regenerate();
  const { consumer, git } = await catalogApp(f);
  const root = JSON.parse(await readFile(path.join(consumer, "package.json"), "utf8"));
  root.dependencies["local-lib"] = "file:./vendor/local-lib";
  await writeFile(path.join(consumer, "package.json"), JSON.stringify(root, null, 2) + "\n");
  await mkdir(path.join(consumer, "vendor/local-lib"), { recursive: true });
  await writeFile(path.join(consumer, "vendor/local-lib/package.json"),
    JSON.stringify({ name: "local-lib", private: true, dependencies: { "@jskit-ai/b": "0.9.0" } }, null, 2) + "\n");
  git("add", "."); git("commit", "-m", "A module only a file: dependency names"); git("push", "origin", "main");
  const dry = f.run(["pin", "--from", f.repo, "--dry-run"], {}, consumer);
  assert.equal(dry.status, 0, dry.stderr);
  assert.ok(dry.stdout.split("\n").includes("app: vendor/local-lib/package.json: dependencies.@jskit-ai/b 0.9.0 -> 1.0.0"), dry.stdout);
});

// A release publishes the packages that changed; the catalog lists the others at their earlier versions. The pin moves
// an entry that is not the catalog's version, whichever it is, and names no entry that already is.
test("pin of a release that moves only some packages moves those, and leaves an entry already at the catalog's version", async t => {
  const f = await publicationFixture(t, "jskit");
  await f.addPackage("@jskit-ai/jskit-catalog", { files: ["catalog", "scripts"] });
  for (const name of ["@jskit-ai/a", "@jskit-ai/jskit-catalog"]) {
    const record = f.packages.find(entry => entry.name === name);
    record.packageJson.version = "1.0.1";
    await writeFile(path.join(record.dir, "package.json"), JSON.stringify(record.packageJson) + "\n");
  }
  f.regenerate();
  const { consumer } = await catalogApp(f);
  const file = path.join(consumer, "modules/x/package.json");
  const module = JSON.parse(await readFile(file, "utf8"));
  module.dependencies["@jskit-ai/b"] = "1.0.0";
  await writeFile(file, JSON.stringify(module, null, 2) + "\n");
  const dry = f.run(["pin", "--from", f.repo, "--dry-run"], {}, consumer);
  assert.equal(dry.status, 0, dry.stderr);
  const lines = dry.stdout.split("\n");
  for (const line of ["package.json: dependencies.@jskit-ai/a ^0.9.0 -> 1.0.1", "package.json: devDependencies.@jskit-ai/jskit-catalog 0.9.0 -> 1.0.1",
    "modules/x/package.json: optionalDependencies.@jskit-ai/a ~0.9.1 -> 1.0.1"]) {
    assert.ok(lines.includes(`app: ${line}`), `${line}\n${dry.stdout}`);
  }
  assert.doesNotMatch(dry.stdout, /@jskit-ai\/b/u, "b, unchanged in this release and already the catalog's 1.0.0, is not touched");
});

test("pin refuses a release whose catalog was not regenerated for it, before changing anything", async t => {
  const f = await publicationFixture(t, "jskit");
  await f.addPackage("@jskit-ai/jskit-catalog", { files: ["catalog", "scripts"] });
  f.regenerate();
  const record = f.packages.find(entry => entry.name === "@jskit-ai/a");
  record.packageJson.version = "1.0.1";
  await writeFile(path.join(record.dir, "package.json"), JSON.stringify(record.packageJson) + "\n");
  const { consumer, git } = await catalogApp(f);
  const refused = f.run(["pin", "--from", f.repo, "--no-commit"], {}, consumer);
  assert.notEqual(refused.status, 0, refused.stdout);
  assert.match(refused.stderr, /catalog\/packages\.json lists @jskit-ai\/a@1\.0\.0, which the release's packages do not have: the checkout's catalog was not regenerated for this release, so the pin moved nothing\./u);
  assert.equal((await f.calls()).filter(call => call.args[0] === "install").length, 0, "nothing installed");
  assert.equal(git("status", "--porcelain").toString(), "", "nothing changed");
});

// The pin, jskit update and jskit check read one module set: the root, its workspaces (with ! exclusions and ** patterns),
// its jskitRelease.manifests folders and the folders its file: dependencies name inside it, never a build, dist, tmp,
// coverage, node_modules or dot folder that a pattern matches.
test("the release's manifests are the catalog's modules of the same repository", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-release-modules-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (folder, manifest) => {
    await mkdir(path.join(root, folder), { recursive: true });
    await writeFile(path.join(root, folder, "package.json"), JSON.stringify({ private: true, ...manifest }) + "\n");
  };
  await write(".", { name: "app", workspaces: ["packages/*", "apps/**", "!packages/skipped"], jskitRelease: { manifests: ["composed/*"] },
    dependencies: { "local-lib": "file:./vendor/local-lib", outside: "file:../outside" } });
  for (const folder of ["packages/a", "packages/skipped", "packages/dist", "packages/build", "packages/tmp", "packages/coverage",
    "packages/.hidden", "apps/web", "apps/web/client", "apps/web/node_modules/x", "composed/z", "composed/dist"]) {
    await write(folder, { name: folder.replaceAll("/", "-") });
  }
  await write("vendor/local-lib", { name: "local-lib", dependencies: { deeper: "file:../deeper" } });
  await write("vendor/deeper", { name: "deeper" });
  const relative = file => path.relative(root, file).split(path.sep).join("/");
  const { appManifests } = await import("../../jskit-catalog/scripts/project-packages.mjs");
  const catalog = (await appManifests(root)).map(relative).sort();
  assert.deepEqual(catalog, ["apps/web/client/package.json", "apps/web/package.json", "composed/z/package.json", "package.json",
    "packages/a/package.json", "vendor/deeper/package.json", "vendor/local-lib/package.json"]);
  assert.deepEqual((await discoverManifests(root)).map(manifest => relative(manifest.packageJsonPath)).sort(), catalog);

  // An entry that names the root is refused by both, as the root is always read as the root.
  const rootJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  rootJson.jskitRelease.manifests.push(".");
  await writeFile(path.join(root, "package.json"), JSON.stringify(rootJson) + "\n");
  const refusal = /package\.json jskitRelease\.manifests names \., which is the repository's root, not a module: the root is always read as the root\. Remove the entry\./u;
  await assert.rejects(discoverManifests(root), refusal);
  await assert.rejects(appManifests(root), /jskitRelease\.manifests names \., which is the app's root, not a module/u);
});

test("pin refuses a catalog app's JSKIT package the released catalog does not list, before changing anything", async t => {
  const f = await publicationFixture(t, "jskit");
  await f.addPackage("@jskit-ai/jskit-catalog", { files: ["catalog", "scripts"] });
  f.regenerate();
  const { consumer, git } = await catalogApp(f);
  const file = path.join(consumer, "modules/x/package.json");
  const module = JSON.parse(await readFile(file, "utf8"));
  module.dependencies["@jskit-ai/not-released"] = "0.1.0";
  await writeFile(file, JSON.stringify(module, null, 2) + "\n");
  git("commit", "-am", "Depend on an unknown package"); git("push", "origin", "main");
  const refused = f.run(["pin", "--from", f.repo, "--no-commit"], {}, consumer);
  assert.notEqual(refused.status, 0, refused.stdout);
  assert.match(refused.stderr, /missing from the coordinated catalog: @jskit-ai\/not-released/u);
  assert.equal((await f.calls()).filter(call => call.args[0] === "install").length, 0, "nothing installed");
  assert.equal(git("status", "--porcelain").toString(), "", "nothing changed");
});

test("pin refuses a catalog writer with no planProjectUpdate, one whose plan names no manifests, and an uninstalled catalog, committing nothing", async t => {
  const f = await publicationFixture(t, "jskit");
  await f.addPackage("@jskit-ai/jskit-catalog", { files: ["catalog", "scripts"] });
  f.regenerate();
  const { consumer, git } = await catalogApp(f);
  const writer = path.join(f.repo, "tooling/jskit-catalog/scripts/project-packages.mjs");
  const original = await readFile(writer, "utf8");
  const head = git("rev-parse", "HEAD").toString();
  const refused = async (args, refusal, installs) => {
    const result = f.run(["pin", "--from", f.repo, ...args], {}, consumer);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, refusal);
    assert.equal((await f.calls()).filter(call => call.args[0] === "install").length, installs);
    assert.equal(git("rev-parse", "HEAD").toString(), head, "nothing committed");
    assert.equal(git("ls-remote", "origin", "refs/heads/main").toString().split("\t")[0] + "\n", head, "nothing pushed");
  };

  await writeFile(writer, "export const appManifests = () => [];\n");
  await refused(["--no-commit"], new RegExp(`${writer.replaceAll(/[.*+?^${}()|[\]\\/]/gu, "\\$&")} has no planProjectUpdate, the writer of an ` +
    "app's JSKIT versions that jskit update runs, so the pin moved nothing\\.", "u"), 0);
  assert.equal(git("status", "--porcelain").toString(), "", "nothing changed");

  await writeFile(writer, "export async function planProjectUpdate() { return { updates: [] }; }\n");
  await refused(["--no-commit"], /project-packages\.mjs's planProjectUpdate names no app modules \(manifests\), the set jskit update and jskit check read, so the pin moved nothing: pin from a JSKIT checkout whose catalog writer names them\./u, 0);
  assert.equal(git("status", "--porcelain").toString(), "", "nothing changed");

  await writeFile(writer, original);
  await rm(path.join(consumer, "node_modules/@jskit-ai/jskit-catalog"));
  await refused([], new RegExp(`@jskit-ai/jskit-catalog is not installed in ${(await realpath(consumer)).replaceAll(/[.*+?^${}()|[\]\\/]/gu, "\\$&")} ` +
    "\\(.*\\), so the pin was not committed\\.", "u"), 1);
});
