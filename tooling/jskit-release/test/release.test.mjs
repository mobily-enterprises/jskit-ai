import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertNoOutsidePathDependencies,
  assertReleaseCheckout,
  ciVerdict,
  recordCiOverride,
  collectPublishDependencies,
  collectPatternPackageJsonPaths,
  discoverReleasePackages,
  nextVersion,
  parseArgs,
  topologicalPublishOrder,
  updatePackageDependencyVersions,
  updatePatternPackageJsonContents,
  validateReleaseState
} from "../src/release.mjs";
import { currentVersionMap, redundantReleaseManifests } from "../src/manifests.mjs";
import { testEnvironment } from "./support/environment.mjs";

const JSKIT_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

test("release commands have one explicit intent", () => {
  assert.deepEqual(parseArgs(["prepare"]), {
    intent: "prepare",
    cwd: process.cwd(),
    dryRun: false,
    noCommit: false,
    noPush: false,
    branch: "main",
    registry: "https://registry.npmjs.org",
    from: [],
    ciOverride: "",
    trustedPublishing: false
  });
  assert.deepEqual(parseArgs(["publish", "--dry-run", "--registry", "registry.example.test/", "--cwd", "/tmp/target"]), {
    intent: "publish",
    cwd: "/tmp/target",
    dryRun: true,
    noCommit: false,
    noPush: false,
    branch: "main",
    registry: "https://registry.example.test",
    from: [],
    ciOverride: "",
    trustedPublishing: false
  });
  assert.deepEqual(parseArgs(["pin", "--from", "/tmp/a", "--from=/tmp/b", "--cwd=/tmp/target"]).from, ["/tmp/a", "/tmp/b"]);
  assert.equal(parseArgs(["pin", "--from", "/tmp/a", "--no-commit"]).noCommit, true);
  assert.throws(() => parseArgs(["publish", "--no-commit"]), /Unknown argument: --no-commit/u);
  assert.deepEqual(parseArgs(["pin", "--from", "/tmp/a", "--branch", "public", "--no-push"]),
    { ...parseArgs(["pin", "--from", "/tmp/a"]), branch: "public", noPush: true });
  assert.equal(parseArgs(["pin", "--from", "/tmp/a", "--branch=accounts-hub"]).branch, "accounts-hub");
  assert.throws(() => parseArgs(["pin", "--from", "/tmp/a", "--branch"]), /--branch requires a branch name/u);
  assert.throws(() => parseArgs(["pin", "--from", "/tmp/a", "--branch", "--no-push"]), /--branch requires a branch name/u);
  assert.throws(() => parseArgs(["pin", "--from", "/tmp/a", "--no-commit", "--no-push"]), /cannot be combined/u);
  assert.throws(() => parseArgs(["publish", "--branch", "public"]), /Unknown argument: --branch/u);
  assert.throws(() => parseArgs(["publish", "--no-push"]), /Unknown argument: --no-push/u);
  assert.throws(() => parseArgs([]), /prepare\|publish\|pin/u);
  assert.throws(() => parseArgs(["prepare", "--only", "kernel"]), /Unknown argument/u);
  assert.throws(() => parseArgs(["publish", "--from", "/tmp/a"]), /Unknown argument/u);
  assert.throws(() => parseArgs(["pin"]), /requires at least one --from/u);
  assert.equal(parseArgs(["publish", "--registry=registry.example.test"]).registry, "https://registry.example.test");
  assert.throws(() => parseArgs(["publish", "--registry"]), /--registry requires a URL/u);
  assert.throws(() => parseArgs(["publish", "--registry="]), /--registry requires a URL/u);
});

test("prepare increments exact patch versions, or moves to the next line", () => {
  assert.equal(nextVersion("0.2.182"), "0.2.183");
  assert.equal(nextVersion("0.2.182", { newLine: true }), "0.3.0");
  assert.equal(nextVersion("1.4.2", { newLine: true }), "2.0.0");
  assert.throws(() => nextVersion("0.x"), /x\.y\.z/u);
});

test("prepare updates ordinary npm dependency versions", () => {
  const packageJson = {
    dependencies: {
      "@jskit-ai/kernel": "0.1.1",
      vue: "^3.5.0"
    }
  };
  const versions = new Map([
    ["@jskit-ai/kernel", "0.1.2"]
  ]);

  assert.equal(updatePackageDependencyVersions(packageJson, versions), true);
  assert.equal(packageJson.dependencies["@jskit-ai/kernel"], "0.1.2");
  assert.equal(packageJson.dependencies.vue, "^3.5.0");
  assert.equal(updatePackageDependencyVersions(packageJson, versions), false);
});

test("version updates keep ^/~ ranges and leave protocol specs alone", () => {
  const packageJson = {
    dependencies: { a: "^0.1.1", b: "~0.1.1", c: "file:packages/c", d: ">=0.1.0" }
  };
  const versions = new Map([["a", "0.2.0"], ["b", "0.2.0"], ["c", "0.2.0"], ["d", "0.2.0"]]);
  const changes = [];
  assert.equal(updatePackageDependencyVersions(packageJson, versions, changes), true);
  assert.deepEqual(packageJson.dependencies, { a: "^0.2.0", b: "~0.2.0", c: "file:packages/c", d: ">=0.1.0" });
  assert.deepEqual(changes, ["dependencies.a ^0.1.1 -> ^0.2.0", "dependencies.b ~0.1.1 -> ~0.2.0"]);
});

test("publishable packages are the non-private root, workspaces, declared manifests and in-repository file: dependencies", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jskit-release-discovery-"));
  try {
    const manifests = {
      "package.json": { name: "root-tool", version: "1.0.0", workspaces: ["packages/*"],
        jskitRelease: { manifests: ["composed/*"] },
        devDependencies: { "vendored": "file:vendor/vendored", "outside": "file:../outside" } },
      "composed/extra/package.json": { name: "composed-extra", version: "1.0.0" },
      "packages/public/package.json": { name: "@scope/public", version: "1.0.0" },
      "packages/internal/package.json": { name: "@scope/internal", version: "1.0.0", private: true,
        dependencies: { "nested": "file:../../nested" } },
      "packages/nameless/package.json": {},
      "vendor/vendored/package.json": { name: "vendored", version: "2.0.0" },
      "nested/package.json": { name: "nested", version: "3.0.0" },
      "unrelated/package.json": { name: "unrelated", version: "1.0.0" },
      "packages/public/node_modules/dep/package.json": { name: "dep", version: "1.0.0" }
    };
    for (const [file, json] of Object.entries(manifests)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), JSON.stringify(json));
    }
    const records = await discoverReleasePackages(root);
    assert.deepEqual(records.map(record => [record.name, path.relative(root, record.dir)]), [
      ["@scope/public", "packages/public"], ["composed-extra", "composed/extra"], ["nested", "nested"], ["root-tool", ""],
      ["vendored", "vendor/vendored"]
    ]);
    // A folder jskitRelease.manifests names that holds no package.json is refused.
    const rootManifest = path.join(root, "package.json");
    await writeFile(rootManifest, JSON.stringify({ ...manifests["package.json"], jskitRelease: { manifests: ["composed/*", "composed/gone"] } }));
    await assert.rejects(discoverReleasePackages(root), /package\.json jskitRelease\.manifests names composed\/gone, which holds no package\.json/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a publishable package may depend on a local path only inside the repository", () => {
  const root = path.join(tmpdir(), "release-root");
  const record = (name, field, dependencies) => ({ name, dir: path.join(root, "packages", name), packageJson: { [field]: dependencies } });
  // Registry, alias, git and workspace specs, and relative paths that stay inside the repository, are accepted.
  assert.doesNotThrow(() => assertNoOutsidePathDependencies([
    record("inside", "dependencies", { a: "1.0.0", b: "^2.0.0", c: "npm:other@1.0.0", d: "github:owner/repo", e: "workspace:*",
      f: "file:../sibling", g: "link:../../vendor/g", h: "./local", i: "portal:../sibling" }),
    record("root-tool", "devDependencies", { root: "file:../.." })
  ], root));
  assert.throws(() => assertNoOutsidePathDependencies([
    record("pinned", "dependencies", { "@scope/kernel": "file:/tmp/kernel-build", url: "file:///tmp/kernel.tgz" }),
    record("linked", "devDependencies", { tool: "link:../../../outside" }),
    record("bare", "peerDependencies", { peer: "/opt/peer", home: "~/checkout/home" }),
    record("optional", "optionalDependencies", { native: "../../../native", portal: "portal:../../../portal" })
  ], root), {
    message: [
      "Publishable packages depend on local paths that npm would publish as written:",
      "- pinned: dependencies.@scope/kernel is file:/tmp/kernel-build, an absolute path on this machine",
      "- pinned: dependencies.url is file:///tmp/kernel.tgz, an absolute path on this machine",
      "- linked: devDependencies.tool is link:../../../outside, a path outside the repository",
      "- bare: peerDependencies.peer is /opt/peer, an absolute path on this machine",
      "- bare: peerDependencies.home is ~/checkout/home, an absolute path on this machine",
      "- optional: optionalDependencies.native is ../../../native, a path outside the repository",
      "- optional: optionalDependencies.portal is portal:../../../portal, a path outside the repository",
      "Depend on a released version (or a path inside the repository) before preparing or publishing."
    ].join("\n")
  });
});

test("prepare updates concrete package manifests inside patterns", () => {
  const source = `{
  "dependencies": {
    "@jskit-ai/kernel": "0.1.1"
  }
}\n`;
  const update = updatePatternPackageJsonContents(
    source,
    new Map([["@jskit-ai/kernel", "0.1.2"]])
  );

  assert.equal(update.changed, true);
  assert.match(update.contents, /"@jskit-ai\/kernel": "0\.1\.2"/u);
});

test("release checks include standalone examples and exclude installed dependencies", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jskit-release-examples-"));
  try {
    const paths = ["patterns/feature/example/package.json", "examples/conversation/package.json",
      "examples/conversation/node_modules/dependency/package.json"];
    for (const relative of paths) {
      await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
      await writeFile(path.join(root, relative), "{}");
    }
    assert.deepEqual(await collectPatternPackageJsonPaths(root), paths.slice(0, 2).map((entry) => path.join(root, entry)).sort());
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("publish order places dependencies before consumers", () => {
  assert.deepEqual(topologicalPublishOrder([
    { name: "@jskit-ai/http-web", localDependencies: new Set(["@jskit-ai/http-runtime"]) },
    { name: "@jskit-ai/http-runtime", localDependencies: new Set(["@jskit-ai/kernel"]) },
    { name: "@jskit-ai/kernel", localDependencies: new Set() }
  ]), [
    "@jskit-ai/kernel",
    "@jskit-ai/http-runtime",
    "@jskit-ai/http-web"
  ]);
});

test("publish order follows only npm dependencies", () => {
  const dependencies = collectPublishDependencies({
    dependencies: {
      "@jskit-ai/kernel": "0.1.2"
    }
  }, new Set(["@jskit-ai/example", "@jskit-ai/kernel"]));

  assert.deepEqual([...dependencies], ["@jskit-ai/kernel"]);
});

test("package dependency cycles are invalid", () => {
  assert.throws(
    () => topologicalPublishOrder([
      { name: "@jskit-ai/a", localDependencies: new Set(["@jskit-ai/b"]) },
      { name: "@jskit-ai/b", localDependencies: new Set(["@jskit-ai/a"]) }
    ]),
    /must be acyclic.*@jskit-ai\/a, @jskit-ai\/b/u
  );
});

test("repository package state is one coordinated exact graph", async () => {
  await validateReleaseState(await discoverReleasePackages(JSKIT_ROOT), JSKIT_ROOT);
});

test("publication requires clean main matching the remote main commit", async (t) => {
  const workspaceTemp = path.join(process.cwd(), ".tmp");
  await mkdir(workspaceTemp, { recursive: true });
  const root = await mkdtemp(path.join(workspaceTemp, "jskit-release-checkout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = path.join(root, "checkout");
  const remote = path.join(root, "remote.git");
  await mkdir(checkout);
  const git = (...args) => execFileSync("git", args, {
    cwd: checkout,
    stdio: "pipe",
    env: testEnvironment(root, {
      GIT_AUTHOR_NAME: "Release Test",
      GIT_AUTHOR_EMAIL: "release@example.test",
      GIT_COMMITTER_NAME: "Release Test",
      GIT_COMMITTER_EMAIL: "release@example.test"
    })
  });
  git("init", "--bare", "--initial-branch=main", remote);
  git("init", "--initial-branch=main");
  git("config", "commit.gpgsign", "false");
  await writeFile(path.join(checkout, "release.txt"), "released\n");
  git("add", "release.txt");
  git("commit", "-m", "Initial release");
  git("remote", "add", "origin", remote);
  git("push", "origin", "main");
  assert.doesNotThrow(() => assertReleaseCheckout(checkout));

  git("switch", "-c", "feature");
  assert.throws(() => assertReleaseCheckout(checkout), /^Error: Publish requires the main branch\.$/u);
  assert.throws(() => assertReleaseCheckout(checkout, { intent: "pin" }), /^Error: pin requires the main branch\.$/u);
  git("switch", "main");
  await writeFile(path.join(checkout, "release.txt"), "uncommitted\n");
  assert.throws(() => assertReleaseCheckout(checkout), /requires a clean checkout/u);
  git("restore", "release.txt");
  await writeFile(path.join(checkout, "untracked.txt"), "uncommitted\n");
  assert.throws(() => assertReleaseCheckout(checkout), /requires a clean checkout/u);
  await rm(path.join(checkout, "untracked.txt"));

  git("commit", "--allow-empty", "-m", "Unpublished release");
  assert.throws(() => assertReleaseCheckout(checkout), /requires HEAD to match/u);
  git("push", "origin", "main");
  assert.doesNotThrow(() => assertReleaseCheckout(checkout));
  git("reset", "--hard", "HEAD~1");
  assert.throws(() => assertReleaseCheckout(checkout), /requires HEAD to match/u);
  git("switch", "--detach");
  assert.throws(() => assertReleaseCheckout(checkout), /requires the main branch/u);

  // A named branch is held to the same rules against origin's commit for that branch.
  git("switch", "-c", "public", "main");
  assert.throws(() => assertReleaseCheckout(checkout, { branch: "public" }), /^Error: pin --branch public requires origin to have a public branch\.$/u);
  git("push", "origin", "public");
  assert.doesNotThrow(() => assertReleaseCheckout(checkout, { branch: "public" }));
  assert.throws(() => assertReleaseCheckout(checkout), /^Error: Publish requires the main branch\.$/u);
  git("switch", "main");
  assert.throws(() => assertReleaseCheckout(checkout, { branch: "public" }), /^Error: pin --branch public requires the public branch\.$/u);
  git("switch", "public");
  git("commit", "--allow-empty", "-m", "Unpushed starter work");
  assert.throws(() => assertReleaseCheckout(checkout, { branch: "public" }),
    /pin --branch public requires HEAD to match origin's public branch; reconcile and push public first/u);
  assert.doesNotThrow(() => assertReleaseCheckout(checkout, { branch: "public", allowAhead: true }));
});

// 0.2.179 and 0.2.180 were published while main's PostgreSQL job was red: publication now waits for green CI.
test("publication takes a commit whose CI on push all passed, and names what is not green otherwise", () => {
  const run = (name, status, conclusion, event = "push") => ({ name, status, conclusion, event });
  assert.equal(ciVerdict([run("Verify", "completed", "success"), run("Docs", "completed", "skipped")]), "green");
  assert.equal(ciVerdict([]), "no CI run on push has started for this commit yet");
  assert.equal(ciVerdict([run("Verify", "completed", "success", "pull_request")]), "no CI run on push has started for this commit yet");
  assert.equal(ciVerdict([run("Verify", "in_progress", null)]), "CI is still running (Verify)");
  assert.equal(ciVerdict([run("Verify", "completed", "failure"), run("Docs", "completed", "success")]), "CI is failure in Verify");
  assert.equal(parseArgs(["publish", "--ci-override", "Production is down; the red job is the unrelated list search"]).ciOverride,
    "Production is down; the red job is the unrelated list search");
  assert.throws(() => parseArgs(["publish", "--ci-override", "ok"]), /requires the reason/u);
  assert.throws(() => parseArgs(["prepare", "--ci-override", "a reason in words"]), /Unknown argument/u);
});

// The publish workflow publishes the release on main without waiting for CI, as the owner asked (17 Dec 2026): it
// cannot read the commit's runs (no actions: read, no GH_TOKEN), and jskit-release's CI gate is a maintainer's
// publish's alone.
test("the publish workflow publishes without waiting for CI: it cannot read the commit's runs", async () => {
  const { readFile } = await import("node:fs/promises");
  const workflow = await readFile(new URL("../../../.github/workflows/publish-packages.yml", import.meta.url), "utf8");
  assert.doesNotMatch(workflow, /^\s*actions: read/mu);
  assert.doesNotMatch(workflow, /GH_TOKEN/u);
});

// npm trusted publishing (GitHub Actions OIDC) replaces the long-lived npm token: --trusted-publishing is publish's
// mode for the publish workflow, which never waits for CI, so --ci-override has nothing to override there.
test("--trusted-publishing is publish's mode alone, and takes no --ci-override", () => {
  assert.equal(parseArgs(["publish", "--trusted-publishing"]).trustedPublishing, true);
  assert.equal(parseArgs(["publish", "--trusted-publishing", "--dry-run"]).dryRun, true);
  assert.throws(() => parseArgs(["prepare", "--trusted-publishing"]), /Unknown argument: --trusted-publishing/u);
  assert.throws(() => parseArgs(["pin", "--from", "/tmp/a", "--trusted-publishing"]), /Unknown argument: --trusted-publishing/u);
  assert.throws(() => parseArgs(["publish", "--trusted-publishing", "--ci-override", "Production is down, publish anyway"]),
    /--ci-override cannot be combined with --trusted-publishing: the publish workflow does not wait for CI/u);
});

// A --ci-override is a Git note pushed to origin's refs/notes/release-overrides. A fresh clone has none of the notes
// other maintainers pushed, so appending to its empty notes and pushing was refused ("[rejected] ... (fetch first)"),
// and the publish stopped.
test("a --ci-override recorded from a fresh clone joins the notes origin already holds", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const directory = await mkdtemp(path.join(tmpdir(), "release-override-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Release test", "-c", "user.email=release-test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe", env: testEnvironment(directory) }).trim();
  const origin = path.join(directory, "origin.git");
  git(directory, "init", "--bare", "--initial-branch=main", origin);
  const first = path.join(directory, "first");
  git(directory, "clone", "--quiet", origin, first);
  git(first, "commit", "--quiet", "--allow-empty", "-m", "One");
  git(first, "push", "--quiet", "origin", "main");
  git(first, "notes", "--ref=release-overrides", "add", "-m", "An earlier override", "HEAD");
  git(first, "push", "--quiet", "origin", "refs/notes/release-overrides");
  git(first, "commit", "--quiet", "--allow-empty", "-m", "Two");
  git(first, "push", "--quiet", "origin", "main");

  const fresh = path.join(directory, "fresh");
  git(directory, "clone", "--quiet", origin, fresh);
  git(fresh, "config", "user.name", "Release test");
  git(fresh, "config", "user.email", "release-test@example.invalid");
  recordCiOverride(fresh, git(fresh, "rev-parse", "HEAD"), "Published while CI is still running (Verify): a reason");
  const notes = git(first, "ls-remote", "origin", "refs/notes/release-overrides").split(/\s+/u)[0];
  git(first, "fetch", "--quiet", "origin", `+refs/notes/release-overrides:refs/notes/release-overrides`);
  assert.equal(notes, git(first, "rev-parse", "refs/notes/release-overrides"), "origin holds the notes commit the fetch took");
  assert.equal(git(first, "notes", "--ref=release-overrides", "show", "HEAD~1"), "An earlier override");
  assert.match(git(first, "notes", "--ref=release-overrides", "show", "HEAD"), /a reason$/u);
});

test("release discovery refuses a package name two directories declare, a version that is not x.y.z, and jskitRelease.manifests that is not a list of folders", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "jskit-release-refusals-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (file, json) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), JSON.stringify(json));
  };
  await write("package.json", { name: "root-tool", private: true, workspaces: ["packages/*"] });
  await write("packages/one/package.json", { name: "@scope/same", version: "1.0.0" });
  await write("packages/two/package.json", { name: "@scope/same", version: "1.0.1" });
  await assert.rejects(discoverReleasePackages(root), { message: "@scope/same is declared by more than one package directory." });
  await write("packages/two/package.json", { name: "@scope/other", version: "1.0.1", private: true });
  assert.deepEqual((await discoverReleasePackages(root)).map(record => record.name), ["@scope/same"], "a private one is no release");

  const record = version => ({ name: "@scope/same", packageJson: { version } });
  assert.deepEqual([...currentVersionMap([record("1.2.3"), { name: "b", packageJson: { version: " 0.0.1 " } }])],
    [["@scope/same", "1.2.3"], ["b", "0.0.1"]]);
  for (const version of ["1.2", "^1.2.3", "1.2.3-beta.1", "", undefined, "v1.2.3"]) {
    assert.throws(() => currentVersionMap([record(version)]), { message: "@scope/same must use an exact x.y.z version." }, String(version));
  }

  for (const manifests of ["composed/*", [], ["composed/x", ""], ["composed/x", "  "], [3], { folder: "composed/x" }, null]) {
    const message = `package.json jskitRelease.manifests must be a list of module folders; it is ${JSON.stringify(manifests)}.`;
    if (Array.isArray(manifests) && manifests.length === 0) {
      assert.deepEqual(await redundantReleaseManifests(root, { jskitRelease: { manifests } }), [], "an empty list names nothing");
      continue;
    }
    await assert.rejects(redundantReleaseManifests(root, { jskitRelease: { manifests } }), { message }, JSON.stringify(manifests));
    await write("package.json", { name: "root-tool", private: true, workspaces: ["packages/*"], jskitRelease: { manifests } });
    await assert.rejects(discoverReleasePackages(root), { message }, `discovery: ${JSON.stringify(manifests)}`);
  }
});
