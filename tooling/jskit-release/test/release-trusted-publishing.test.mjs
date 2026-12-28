import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { publicationFixture, publicationTemplate, publishFixtureBaseline } from "./support/npm-publication-fixture.mjs";

// npm trusted publishing: the publish workflow (.github/workflows/publish-packages.yml) publishes through GitHub
// Actions OIDC, with no npm token. `jskit-release publish --trusted-publishing` runs there.
const REPOSITORY = "mobily-enterprises/jskit-ai";
const REPOSITORY_URL = `git+https://github.com/${REPOSITORY}.git`;
// A GitHub Actions job granted `permissions: id-token: write`, with no npm token anywhere. Its ID-token endpoint,
// ACTIONS_ID_TOKEN_REQUEST_URL, is the fixture's stand-in server (trustedFixture).
const OIDC = {
  NPM_TOKEN: "", NODE_AUTH_TOKEN: "", GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: REPOSITORY, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token"
};
// The fixture's template is made as the file loads, outside every test's time limit (Node bills a top-level before hook
// to the first test).
await publicationTemplate("jskit");

const EXCHANGE_SERVER = fileURLToPath(new URL("./support/oidc-exchange-server.mjs", import.meta.url));

// Starts the stand-in for GitHub's ID-token endpoint and npm's OIDC exchange (support/oidc-exchange-server.mjs), whose
// exchange refuses the packages `refused` names, as npm refuses one whose trusted publisher expired.
async function startExchangeServer(t, directory, refused) {
  const log = path.join(directory, "oidc.jsonl");
  await writeFile(log, "");
  const server = spawn(process.execPath, [EXCHANGE_SERVER, log, refused.join(",")], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(server, "exit");
  t.after(async () => {
    server.kill();
    await exited;
  });
  const port = await new Promise((resolve, reject) => {
    server.once("error", reject);
    exited.then(([code]) => reject(new Error(`The OIDC stand-in exited (${code}) before listening.`)));
    server.stdout.once("data", data => resolve(String(data).trim()));
  });
  server.stdout.destroy();
  const origin = `http://127.0.0.1:${port}`;
  const requests = async () => (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  // How the stand-in answers from now on: "" as GitHub and npm do, or a failure (support/oidc-exchange-server.mjs).
  const answerAs = mode => writeFile(`${log}.mode`, mode);
  return { origin, requests, answerAs };
}

async function setManifest(record, change) {
  const file = path.join(record.dir, "package.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  change(manifest);
  await writeFile(file, JSON.stringify(manifest) + "\n");
}

// The fixture's packages (and, with `catalog`, the catalog that pins them) published as 1.0.0; then each package names
// its repository (`repositories`, by package index: a URL, or null for none), and, with `added`, a package npm never
// had joins; that change is prepared, committed and pushed to main, as a maintainer's `jskit-release prepare` lands
// the release commit the workflow publishes. From then on any push from the checkout leaves a marker and fails.
// A trusted run (--trusted-publishing) gets the stand-in as its ID-token endpoint and its registry, so npm's OIDC
// exchange reaches it; `refused` names the packages whose trusted publisher it refuses.
async function trustedFixture(t, { catalog = false, repositories = [], added = false, prepared = true, refused = [] } = {}) {
  const f = await publicationFixture(t, "jskit");
  const exchange = await startExchangeServer(t, f.directory, refused);
  f.oidcRequests = exchange.requests;
  f.oidcAnswerAs = exchange.answerAs;
  const run = f.run;
  f.run = (args, env = {}, cwd) => run(args.includes("--trusted-publishing") ? [...args, "--registry", exchange.origin] : args,
    { ACTIONS_ID_TOKEN_REQUEST_URL: `${exchange.origin}/id-token`, ...env }, cwd);
  if (catalog) await f.addPackage("@jskit-ai/jskit-catalog", { files: ["catalog", "scripts"] });
  await publishFixtureBaseline(f);
  if (added) await f.addPackage("@jskit-ai/c");
  for (const [index, record] of f.packages.entries()) {
    const url = index in repositories ? repositories[index] : REPOSITORY_URL;
    await setManifest(record, manifest => {
      if (url) manifest.repository = { type: "git", url };
      else delete manifest.repository;
    });
  }
  if (!prepared) await writeFile(path.join(f.packages[0].dir, "index.js"), "export const value = 2;\n");
  await f.syncLockfile();
  f.git("add", ".");
  f.git("commit", "-qm", "Name the repository");
  if (prepared) {
    const prepare = f.run(["prepare"]);
    assert.equal(prepare.status, 0, prepare.stderr);
    f.git("add", ".");
    f.git("commit", "-qm", "Release");
  }
  f.git("push", "--quiet", "origin", "main");
  f.pushMarker = path.join(f.directory, "pushed");
  await writeFile(path.join(f.repo, ".git/hooks/pre-push"), `#!/bin/sh\ntouch "${f.pushMarker}"\nexit 1\n`, { mode: 0o755 });
  f.head = () => f.git("rev-parse", "HEAD").toString().trim();
  return f;
}

const uploads = calls => calls.filter(call => call.args[0] === "publish")
  .map(call => [path.basename(call.args[1]), call.args[call.args.indexOf("--tag") + 1]]);

test("publish --trusted-publishing uploads the release main holds with provenance and no token, and commits and pushes nothing", async t => {
  const f = await trustedFixture(t);
  const head = f.head();
  const calls = (await f.calls()).length;
  // actions/checkout leaves the job on the main branch: trusted publishing still only uploads what HEAD holds.
  assert.equal(f.git("branch", "--show-current").toString().trim(), "main");
  const result = f.run(["publish", "--trusted-publishing"], OIDC);
  assert.equal(result.status, 0, result.stderr);
  const made = (await f.calls()).slice(calls);
  assert.deepEqual(uploads(made), [["jskit-ai-a-1.0.1.tgz", "latest"], ["jskit-ai-b-1.0.1.tgz", "latest"]]);
  for (const call of made.filter(call => call.args[0] === "publish")) assert.ok(call.args.includes("--provenance"), call.args.join(" "));
  // npm authenticates each upload with the job's OIDC identity: no token file, no token in its environment, no whoami.
  assert.deepEqual(made.filter(call => call.args.includes("--userconfig") || call.config || call.authEnv).map(call => call.args.join(" ")), []);
  assert.equal(made.some(call => call.args[0] === "whoami"), false);
  // Before uploading, npm's OIDC exchange confirmed this job may publish each package it uploads.
  assert.deepEqual((await f.oidcRequests()).map(request => request.path).filter(line => line.includes("/exchange/")).sort(),
    ["@jskit-ai%2fa", "@jskit-ai%2fb"].map(name => `/-/npm/v1/oidc/token/exchange/package/${name}`));
  assert.equal(f.head(), head, "nothing was bumped or committed");
  assert.equal(f.git("status", "--porcelain").toString(), "");
  assert.equal(existsSync(f.pushMarker), false, "nothing was pushed");
});

// The publish workflow publishes without waiting for CI (the owner, 17 Dec 2026): it never asks GitHub for the runs.
test("publish --trusted-publishing from a GitHub origin never reads the commit's CI", async t => {
  const f = await trustedFixture(t);
  await f.githubOrigin(REPOSITORY, { runs: { total_count: 1, workflow_runs: [{ name: "Verify", event: "push", status: "completed", conclusion: "failure" }] } });
  const result = f.run(["publish", "--trusted-publishing"], OIDC);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(uploads(await f.calls()), [["jskit-ai-a-1.0.1.tgz", "latest"], ["jskit-ai-b-1.0.1.tgz", "latest"]]);
  assert.deepEqual(await f.ghCalls(), []);
});

test("publish --trusted-publishing refuses an npm token, a run outside a GitHub Actions job with id-token: write, and an old npm, before any npm call", async t => {
  const f = await trustedFixture(t);
  const calls = (await f.calls()).length;
  const cases = [
    [{ NPM_TOKEN: "npm_secret" }, /--trusted-publishing publishes with GitHub Actions OIDC, never an npm token, and NPM_TOKEN is set: remove it from the job/u],
    [{ NODE_AUTH_TOKEN: "npm_secret" }, /--trusted-publishing publishes with GitHub Actions OIDC, never an npm token, and NODE_AUTH_TOKEN is set: remove it from the job/u],
    [{ GITHUB_ACTIONS: "" }, /--trusted-publishing runs only in a GitHub Actions job \(the publish workflow\)/u],
    [{ ACTIONS_ID_TOKEN_REQUEST_URL: "" }, /--trusted-publishing needs the job's OIDC identity: give the job `permissions: id-token: write`/u],
    [{ RELEASE_TEST_NPM_VERSION: "11.5.0" }, /npm trusted publishing needs npm 11\.5\.1 or later; this job has npm 11\.5\.0/u]
  ];
  for (const [env, refusal] of cases) {
    const result = f.run(["publish", "--trusted-publishing"], { ...OIDC, ...env });
    assert.equal(result.status, 1, JSON.stringify(env));
    assert.match(result.stderr, refusal);
  }
  assert.deepEqual((await f.calls()).slice(calls), [], "no npm call: each run is refused before preparing");
  assert.equal(existsSync(f.pushMarker), false);
});

test("publish --trusted-publishing on main refuses, naming the fix, a HEAD that still needs preparation, and commits nothing", async t => {
  const f = await trustedFixture(t, { prepared: false });
  const head = f.head();
  const result = f.run(["publish", "--trusted-publishing"], OIDC);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Trusted publishing uploads only a release HEAD already holds, and preparing it would change \d+ file/u);
  assert.match(result.stderr, /run `jskit-release prepare` on main, commit and push the release commit, and run the publish workflow again once its CI passes/u);
  assert.deepEqual(uploads(await f.calls()), []);
  assert.equal(f.head(), head);
  assert.equal(f.git("status", "--porcelain").toString(), "", "the refused preparation changed nothing");
  assert.equal(existsSync(f.pushMarker), false);
});

// Its own timeout, about twice its longest (jskit test gives a test 10 s): 5.1 s in three green Verify runs (9 Dec 2026).
test("publish --trusted-publishing refuses, before any upload, a package whose repository is not the workflow's, and so does its dry run", { timeout: 15_000 }, async t => {
  const f = await trustedFixture(t, { repositories: [REPOSITORY_URL, null] });
  const refusal = /npm trusted publishing publishes provenance, which needs each package's package\.json repository\.url to name github\.com\/mobily-enterprises\/jskit-ai exactly, and these do not:\n- @jskit-ai\/b \(no repository\)/u;
  const dryRun = f.run(["publish", "--trusted-publishing", "--dry-run"], { ...OIDC, ACTIONS_ID_TOKEN_REQUEST_URL: "" });
  assert.equal(dryRun.status, 1);
  assert.match(dryRun.stderr, refusal);
  const result = f.run(["publish", "--trusted-publishing"], OIDC);
  assert.equal(result.status, 1);
  assert.match(result.stderr, refusal);
  assert.deepEqual(uploads(await f.calls()), []);
});

test("publish --trusted-publishing refuses the whole run before any upload, naming each package whose trusted publisher npm refuses this job", async t => {
  const f = await trustedFixture(t, { catalog: true, refused: ["@jskit-ai/b", "@jskit-ai/jskit-catalog"] });
  const result = f.run(["publish", "--trusted-publishing"], OIDC);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /npm would not let this workflow publish 2 of the 3 packages this release uploads, so nothing was uploaded:\n- @jskit-ai\/b \(404 No trusted publisher configuration matches @jskit-ai\/b\): recreate its trusted publisher on npmjs\.com\n- @jskit-ai\/jskit-catalog \(404 No trusted publisher configuration matches @jskit-ai\/jskit-catalog\): recreate its trusted publisher on npmjs\.com\n/u);
  assert.deepEqual(uploads(await f.calls()), []);
  // One ID token, for the registry's audience, then npm's own exchange for every package the release would upload.
  const requests = await f.oidcRequests();
  assert.equal(`${requests[0].method} ${requests[0].path}`, "GET /id-token");
  assert.deepEqual(requests.slice(1).map(request => `${request.method} ${request.path}`).sort(),
    ["@jskit-ai%2fa", "@jskit-ai%2fb", "@jskit-ai%2fjskit-catalog"].map(name => `POST /-/npm/v1/oidc/token/exchange/package/${name}`));
  assert.equal(requests[0].audience, "npm:127.0.0.1");
  assert.ok(requests.slice(1).every(request => request.authorization === "Bearer github-oidc-id-token"));
});

test("publish --trusted-publishing refuses, before any upload, a package npm has never had", async t => {
  const f = await trustedFixture(t, { added: true });
  const result = f.run(["publish", "--trusted-publishing"], OIDC);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /npm trusted publishing cannot create a package, and npm has never had @jskit-ai\/c: publish its first version from a maintainer's machine \(jskit-release publish\), add its trusted publisher on npmjs\.com, then run the publish workflow again/u);
  assert.deepEqual(uploads(await f.calls()), []);
});

// Its own timeout, about twice its longest (jskit test gives a test 10 s): 5.4 s in three green Verify runs (9 Dec 2026).
test("publish --trusted-publishing uploads the catalog under latest only once npm serves its pins, and never moves a dist-tag", { timeout: 15_000 }, async t => {
  const f = await trustedFixture(t, { catalog: true });
  const calls = (await f.calls()).length;
  const waited = f.run(["publish", "--trusted-publishing"],
    { ...OIDC, JSKIT_RELEASE_RETRY_DELAY_MS: "0", JSKIT_RELEASE_SERVE_ATTEMPTS: "2", RELEASE_TEST_HIDE_VERSION: "1.0.1" });
  assert.equal(waited.status, 1);
  assert.match(waited.stderr, /@jskit-ai\/jskit-catalog@1\.0\.1 is not uploaded yet: trusted publishing uploads it under latest once npm serves every version it pins as latest, and it does not serve these yet:\n- @jskit-ai\/a@1\.0\.1 \(not served, latest 1\.0\.0\)/u);
  const first = (await f.calls()).slice(calls);
  assert.deepEqual(uploads(first), [["jskit-ai-a-1.0.1.tgz", "latest"], ["jskit-ai-b-1.0.1.tgz", "latest"]]);

  const rerun = f.run(["publish", "--trusted-publishing"], { ...OIDC, JSKIT_RELEASE_RETRY_DELAY_MS: "0" });
  assert.equal(rerun.status, 0, rerun.stderr);
  const all = (await f.calls()).slice(calls);
  assert.deepEqual(uploads(all.slice(first.length)), [["jskit-ai-jskit-catalog-1.0.1.tgz", "latest"]]);
  assert.equal(all.some(call => call.args[0] === "dist-tag"), false);
  const registry = JSON.parse(await readFile(path.join(f.directory, "registry.json"), "utf8"));
  assert.deepEqual(registry["#tags"]["@jskit-ai/jskit-catalog"], { latest: "1.0.1" });
});

test("publish --trusted-publishing refuses, naming the command, a catalog a token publish left under next", async t => {
  const f = await trustedFixture(t, { catalog: true });
  // What a maintainer's token publish leaves when its wait for npm failed (release-publication.test.mjs proves it): the
  // release up, the catalog under next and latest still on 1.0.0. Written into the registry directly: running that
  // publish here took 2.2 s of the test's 7.7 s, and up to 11.9 s in all on a busy test machine.
  await f.publishedAll();
  const registryFile = path.join(f.directory, "registry.json");
  const registry = JSON.parse(await readFile(registryFile, "utf8"));
  registry["#tags"]["@jskit-ai/jskit-catalog"] = { latest: "1.0.0", next: "1.0.1" };
  await writeFile(registryFile, JSON.stringify(registry));
  const calls = (await f.calls()).length;
  const result = f.run(["publish", "--trusted-publishing"], { ...OIDC, JSKIT_RELEASE_RETRY_DELAY_MS: "0" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /@jskit-ai\/jskit-catalog@1\.0\.1 is published under next and latest names 1\.0\.0: trusted publishing moves no dist-tag, so move it from a maintainer's machine: npm dist-tag add @jskit-ai\/jskit-catalog@1\.0\.1 latest/u);
  const made = (await f.calls()).slice(calls);
  assert.deepEqual(uploads(made), []);
  assert.equal(made.some(call => call.args[0] === "dist-tag"), false);
});

test("publish --trusted-publishing refuses before any upload when GitHub gives no OIDC token, and when npm's exchange cannot be asked", async t => {
  const f = await trustedFixture(t);
  const head = f.head();
  await f.oidcAnswerAs("no-id-token");
  const untokened = f.run(["publish", "--trusted-publishing"], OIDC);
  assert.equal(untokened.status, 1);
  assert.match(untokened.stderr, /GitHub gave this job no OIDC token for npm:127\.0\.0\.1 \(200 \{"count":0\}\), so nothing was uploaded: run the publish workflow again\./u);
  assert.deepEqual((await f.oidcRequests()).map(request => request.path), ["/id-token"], "no exchange without an ID token");

  await f.oidcAnswerAs("exchange-unavailable");
  const unavailable = f.run(["publish", "--trusted-publishing"], OIDC);
  assert.equal(unavailable.status, 1);
  assert.match(unavailable.stderr, /npm would not let this workflow publish 2 of the 2 packages this release uploads, so nothing was uploaded:\n- @jskit-ai\/a \(503 Service Unavailable\): npm could not be asked; run the publish workflow again\n- @jskit-ai\/b \(503 Service Unavailable\): npm could not be asked; run the publish workflow again\n/u);

  assert.deepEqual(uploads(await f.calls()), []);
  assert.equal(f.head(), head);
  assert.equal(existsSync(f.pushMarker), false);
});
