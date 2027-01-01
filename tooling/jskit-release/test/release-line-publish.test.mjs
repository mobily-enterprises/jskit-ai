import assert from "node:assert/strict";
import test from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "../src/release.mjs";
import { publicationFixture, publicationTemplate, startExchangeServer } from "./support/npm-publication-fixture.mjs";

// `jskit-release publish --line <major>.<minor>` publishes only @jskit-ai/jskit-catalog, a version of that older line,
// from origin's release/<line> branch, under the line-<line> dist-tag: latest keeps naming the newest line's catalog.

// The fixture's template is made as the file loads, outside every test's time limit (Node bills a top-level before hook
// to the first test).
await publicationTemplate("jskit");

const CATALOG = "@jskit-ai/jskit-catalog";
const REPOSITORY = "mobily-enterprises/jskit-ai";
const OIDC = {
  NPM_TOKEN: "", NODE_AUTH_TOKEN: "", GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: REPOSITORY, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token"
};

async function editJson(file, change) {
  const value = JSON.parse(await readFile(file, "utf8"));
  change(value);
  await writeFile(file, JSON.stringify(value) + "\n");
}

// npm has the fixture's packages a and b at 1.0.0 and the catalog at 0.2.246 and 0.3.2, its latest; main is that state.
// origin's release/0.2 branch holds a hand-prepared catalog 0.2.247 whose catalog/packages.json pins a@1.0.0 and b@1.0.0
// (`pins` replaces those), beside what a line branch holds of the other packages: a's files differ from its published
// 1.0.0, and b depends on a version of a the checkout does not have.
async function lineFixture(t, { pins = {} } = {}) {
  const f = await publicationFixture(t, "jskit");
  const index = await f.addPackage(CATALOG, {
    version: "0.3.2", files: ["catalog", "scripts"], repository: { type: "git", url: `git+https://github.com/${REPOSITORY}.git` }
  });
  f.regenerate();
  await f.syncLockfile();
  await f.published(index, { version: "0.2.246" });
  await f.publishedAll();
  f.git("add", ".");
  f.git("commit", "-qm", "Catalog 0.3.2");
  f.git("push", "--quiet", "origin", "main");
  f.git("switch", "--quiet", "-c", "release/0.2");
  f.catalog = f.packages[index];
  f.catalogIndex = index;
  await editJson(path.join(f.catalog.dir, "package.json"), manifest => { manifest.version = "0.2.247"; });
  await editJson(path.join(f.catalog.dir, "catalog", "packages.json"), catalog => {
    Object.assign(catalog.release.packages, { [CATALOG]: "0.2.247", ...pins });
  });
  await writeFile(path.join(f.packages[0].dir, "index.js"), "export const value = 2;\n");
  await editJson(path.join(f.packages[1].dir, "package.json"), manifest => { manifest.dependencies["@jskit-ai/a"] = "0.9.0"; });
  f.git("add", ".");
  f.git("commit", "-qm", "Catalog 0.2.247");
  f.git("push", "--quiet", "origin", "release/0.2");
  return f;
}

const uploads = calls => calls.filter(call => call.args[0] === "publish")
  .map(call => [path.basename(call.args[1]), call.args[call.args.indexOf("--tag") + 1]]);
const catalogTags = async f => JSON.parse(await readFile(path.join(f.directory, "registry.json"), "utf8"))["#tags"][CATALOG];

test("--line is publish's alone, takes a <major>.<minor> line, and combines with --trusted-publishing and --dry-run", () => {
  assert.equal(parseArgs(["publish", "--line", "0.2"]).line, "0.2");
  assert.equal(parseArgs(["publish", "--line=12.34"]).line, "12.34");
  const trusted = parseArgs(["publish", "--line", "0.2", "--trusted-publishing", "--dry-run"]);
  assert.deepEqual([trusted.line, trusted.trustedPublishing, trusted.dryRun], ["0.2", true, true]);
  for (const value of ["0.2.1", "v0.2", "0", "0.x", "", "--dry-run"]) {
    assert.throws(() => parseArgs(["publish", "--line", value]),
      new RegExp(`^Error: --line requires a release line as <major>\\.<minor> \\(0\\.2, say\\), not "${value.replace(/\./gu, "\\.")}"\\.$`, "u"));
  }
  assert.throws(() => parseArgs(["publish", "--line"]), /--line requires a release line as <major>\.<minor> \(0\.2, say\), not ""\./u);
  assert.throws(() => parseArgs(["prepare", "--line", "0.2"]), /Unknown argument: --line/u);
  assert.throws(() => parseArgs(["pin", "--from", "/tmp/a", "--line", "0.2"]), /Unknown argument: --line/u);
  assert.throws(() => parseArgs(["publish", "--line", "0.2", "--ci-override", "Production is down, publish anyway"]),
    /--ci-override cannot be combined with --line: a line release waits for no CI, so there is nothing to override\./u);
});

test("publish --line refuses, before any npm call, a HEAD that is not origin's release/<line> branch", async t => {
  const f = await lineFixture(t);
  f.git("switch", "--quiet", "main");
  const onMain = f.run(["publish", "--line", "0.2"]);
  assert.equal(onMain.status, 1);
  assert.match(onMain.stderr, /publish --line 0\.2 requires HEAD to match origin's release\/0\.2 branch; bring this release onto origin's release\/0\.2 and update this checkout to it first\./u);
  const missing = f.run(["publish", "--line", "0.1"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /publish --line 0\.1 requires origin to have a release\/0\.1 branch\./u);
  f.git("switch", "--quiet", "release/0.2");
  f.git("commit", "--allow-empty", "-qm", "Unpushed");
  const unpushed = f.run(["publish", "--line", "0.2", "--dry-run"]);
  assert.equal(unpushed.status, 1);
  assert.match(unpushed.stderr, /publish --line 0\.2 requires HEAD to match origin's release\/0\.2 branch; reconcile and push release\/0\.2 first\./u);
  assert.deepEqual(await f.calls(), []);
});

test("publish --line refuses, before any npm call, a catalog whose version is not on the line, naming both", async t => {
  const f = await lineFixture(t);
  f.git("push", "--quiet", "origin", "HEAD:release/0.3");
  const result = f.run(["publish", "--line", "0.3"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /publish --line 0\.3 publishes only a 0\.3\.x @jskit-ai\/jskit-catalog, and this checkout's is 0\.2\.247\./u);
  assert.deepEqual(await f.calls(), []);
});

test("publish --line refuses, naming each and uploading nothing, a version the catalog pins that npm does not have", async t => {
  const f = await lineFixture(t, { pins: { "@jskit-ai/a": "1.0.9", "@jskit-ai/b": "1.0.7" } });
  const result = f.run(["publish", "--line", "0.2"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /@jskit-ai\/jskit-catalog@0\.2\.247 pins versions npm does not have, so nothing was uploaded:\n- @jskit-ai\/a@1\.0\.9\n- @jskit-ai\/b@1\.0\.7\nA line release publishes only the catalog: publish those versions first, or pin published ones on release\/0\.2\./u);
  assert.deepEqual(uploads(await f.calls()), []);
});

test("publish --line refuses a newer catalog on its own line, uploading nothing", async t => {
  const f = await lineFixture(t);
  await f.published(f.catalogIndex, { version: "0.2.248" });
  const result = f.run(["publish", "--line", "0.2"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /@jskit-ai\/jskit-catalog: checkout version 0\.2\.247 is behind published 0\.2\.248 on the 0\.2 line\. Update release\/0\.2 before publishing it\./u);
  assert.deepEqual(uploads(await f.calls()), []);
});

// npm's latest is the 0.3 line's 0.3.2, newer than 0.2.247 but on another line, and a's files differ from its published
// 1.0.0: neither refuses, and only the catalog goes up, under line-0.2.
test("publish --line uploads only the catalog, under line-<line> and never latest; its dry run and a rerun upload nothing", async t => {
  const f = await lineFixture(t);
  const dryRun = f.run(["publish", "--line", "0.2", "--dry-run"]);
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.match(dryRun.stdout, /Publish --line 0\.2 would upload @jskit-ai\/jskit-catalog@0\.2\.247 under the line-0\.2 dist-tag; latest stays where it is\.\nPublish dry-run complete\./u);
  assert.deepEqual(uploads(await f.calls()), []);

  const result = f.run(["publish", "--line", "0.2"]);
  assert.equal(result.status, 0, result.stderr);
  const calls = await f.calls();
  assert.deepEqual(uploads(calls), [["jskit-ai-jskit-catalog-0.2.247.tgz", "line-0.2"]]);
  const upload = calls.find(call => call.args[0] === "publish");
  assert.deepEqual(upload.args.slice(2, 6), ["--access", "public", "--tag", "line-0.2"]);
  assert.equal(upload.args.includes("--provenance"), false);
  assert.equal(calls.some(call => call.args[0] === "dist-tag"), false);
  // Only the catalog is packed: the other packages are neither compared with npm nor refused.
  assert.deepEqual([...new Set(calls.filter(call => call.args[0] === "pack").map(call => call.cwd))], [f.catalog.dir]);
  assert.deepEqual(await catalogTags(f), { latest: "0.3.2", "line-0.2": "0.2.247" });
  assert.equal(f.git("status", "--porcelain").toString(), "");

  const rerun = f.run(["publish", "--line", "0.2"]);
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.match(rerun.stdout, /@jskit-ai\/jskit-catalog@0\.2\.247 is already published; publish --line 0\.2 uploads nothing\./u);
  const again = f.run(["publish", "--line", "0.2", "--dry-run"]);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /@jskit-ai\/jskit-catalog@0\.2\.247 is already published; publish --line 0\.2 uploads nothing\.\nPublish dry-run complete\./u);
  assert.equal(uploads(await f.calls()).length, 1);
});

test("publish --line refuses different contents under a catalog version npm already has", async t => {
  const f = await lineFixture(t);
  await f.published(f.catalogIndex);
  await editJson(path.join(f.catalog.dir, "catalog", "packages.json"), catalog => { catalog.edited = true; });
  f.git("commit", "-qam", "Change the catalog");
  f.git("push", "--quiet", "origin", "release/0.2");
  const result = f.run(["publish", "--line", "0.2"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /@jskit-ai\/jskit-catalog@0\.2\.247: published contents differ at package\/catalog\/packages\.json\. Prepare a new version\./u);
  assert.deepEqual(uploads(await f.calls()), []);
});

test("publish --line --trusted-publishing uploads only the catalog under line-<line> with provenance, through the job's OIDC identity", async t => {
  const f = await lineFixture(t);
  const exchange = await startExchangeServer(t, f.directory, []);
  const result = f.run(["publish", "--line", "0.2", "--trusted-publishing", "--registry", exchange.origin],
    { ...OIDC, ACTIONS_ID_TOKEN_REQUEST_URL: `${exchange.origin}/id-token` });
  assert.equal(result.status, 0, result.stderr);
  const calls = await f.calls();
  assert.deepEqual(uploads(calls), [["jskit-ai-jskit-catalog-0.2.247.tgz", "line-0.2"]]);
  assert.ok(calls.find(call => call.args[0] === "publish").args.includes("--provenance"));
  assert.deepEqual(calls.filter(call => call.args.includes("--userconfig") || call.config || call.authEnv).map(call => call.args.join(" ")), []);
  assert.equal(calls.some(call => call.args[0] === "whoami" || call.args[0] === "dist-tag"), false);
  assert.deepEqual((await exchange.requests()).map(request => request.path).filter(line => line.includes("/exchange/")),
    ["/-/npm/v1/oidc/token/exchange/package/@jskit-ai%2fjskit-catalog"]);
  assert.deepEqual(await catalogTags(f), { latest: "0.3.2", "line-0.2": "0.2.247" });
});

// The publish workflow runs a line release from release/<line> alone, and the line reaches its script through an
// environment variable the script validates, never as text GitHub writes into the script.
test("the publish workflow publishes a line's catalog only from release/<line>, passing the line through its environment", async () => {
  const workflow = await readFile(new URL("../../../.github/workflows/publish-packages.yml", import.meta.url), "utf8");
  assert.match(workflow, /^ {6}line:\n {8}description: [^\n]*release\/<line>[^\n]*\n {8}required: false\n {8}type: string\n {8}default: ""\n/mu);
  assert.match(workflow, /^ {4}if: (?=[^\n]*\(github\.ref == 'refs\/heads\/main' && inputs\.line == ''\))(?=[^\n]*\(inputs\.line != '' && github\.ref == format\('refs\/heads\/release\/\{0\}', inputs\.line\)\))/mu);
  const uses = workflow.split("\n").filter(line => line.includes("inputs.line"));
  assert.deepEqual(uses.filter(line => !/^ +(if|LINE): /u.test(line)), [], "inputs.line appears only in if: and the LINE variable");
  assert.match(workflow, /^ +LINE: \$\{\{ inputs\.line \}\}$/mu);
  assert.match(workflow, /"\$LINE" =~ \^\[0-9\]\+\\\.\[0-9\]\+\$ \]\]/u);
  assert.match(workflow, /npm run npm-publish:dry-run -- --trusted-publishing[^\n]*--line "\$LINE"/u);
  assert.match(workflow, /npm run npm-publish -- --trusted-publishing[^\n]*--line "\$LINE"/u);
});
