import { execFileSync, spawnSync } from "node:child_process";
import { compareVersions } from "./manifests.mjs";
import { npmEnvironment } from "./npm-publication.mjs";

// npm trusted publishing (`publish --trusted-publishing`, the publish workflow's mode): the checks a publish makes, before
// any upload, that npm will take each upload from this GitHub Actions job's OIDC identity, with provenance.

// The GitHub repository ("owner/name") origin names, or "" when origin is not on GitHub.
function githubRepository(url) {
  const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/u.exec(String(url || "").trim());
  return match ? match[1] : "";
}

// npm trusted publishing (GitHub Actions OIDC) needs npm 11.5.1 or later.
const TRUSTED_PUBLISHING_NPM = "11.5.1";

/**
 * Refuses a trusted publish anywhere but a GitHub Actions job that can ask for its OIDC identity (`permissions:
 * id-token: write`), with no npm token in its environment (npm would fall back to one) and an npm that publishes
 * through OIDC.
 */
function assertTrustedPublishingEnvironment(repoRoot, env = process.env) {
  for (const name of ["NPM_TOKEN", "NODE_AUTH_TOKEN"]) {
    if (String(env[name] || "").trim()) {
      throw new Error(`--trusted-publishing publishes with GitHub Actions OIDC, never an npm token, and ${name} is set: remove it from the job.`);
    }
  }
  if (env.GITHUB_ACTIONS !== "true") {
    throw new Error("--trusted-publishing runs only in a GitHub Actions job (the publish workflow), whose OIDC identity npm trusts; " +
      "from a maintainer's machine, run jskit-release publish logged in with `npm login`.");
  }
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new Error("--trusted-publishing needs the job's OIDC identity: give the job `permissions: id-token: write`.");
  }
  const version = execFileSync("npm", ["--version"], { cwd: repoRoot, env: npmEnvironment(env), encoding: "utf8", timeout: 120_000 }).trim();
  if (!/^\d+\.\d+\.\d+/u.test(version) || compareVersions(version, TRUSTED_PUBLISHING_NPM) < 0) {
    throw new Error(`npm trusted publishing needs npm ${TRUSTED_PUBLISHING_NPM} or later; this job has npm ${version}.`);
  }
}

// The GitHub repository ("owner/name") a package.json `repository` names, or "".
function manifestRepository(packageJson) {
  const value = typeof packageJson.repository === "string" ? packageJson.repository : packageJson.repository?.url;
  const shorthand = /^(?:github:)?([^/:@\s]+\/[^/:\s]+)$/u.exec(String(value || "").trim());
  return shorthand ? shorthand[1].replace(/\.git$/u, "") : githubRepository(value);
}

/**
 * Refuses, before any upload, packages whose provenance npm would reject: a trusted publish carries provenance, and npm
 * accepts it only when the package's repository.url names the repository the workflow runs in, exactly.
 */
function assertTrustedRepository(records, repoRoot, env = process.env) {
  const repository = String(env.GITHUB_REPOSITORY || "").trim()
    || githubRepository(spawnSync("git", ["remote", "get-url", "origin"], { cwd: repoRoot, encoding: "utf8" }).stdout);
  if (!repository) throw new Error("--trusted-publishing publishes from a GitHub repository, and neither GITHUB_REPOSITORY nor origin names one.");
  const wrong = records.map(record => [record.name, manifestRepository(record.packageJson)]).filter(([, named]) => named !== repository);
  if (wrong.length) {
    throw new Error(`npm trusted publishing publishes provenance, which needs each package's package.json repository.url to name ` +
      `github.com/${repository} exactly, and these do not:\n${wrong.map(([name, named]) => `- ${name} (${named ? `names ${named}` : "no repository"})`)
        .join("\n")}\nSet each one's "repository": { "type": "git", "url": "git+https://github.com/${repository}.git", "directory": "<its folder>" }, ` +
      "prepare and land that release, then publish again.");
  }
}

// One HTTP request of the trusted-publisher check: its status (0 when it never got an answer), its JSON body, and a
// reason to show.
async function requestJson(url, init) {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = null; }
    return { status: response.status, body, reason: `${response.status} ${body?.message || text.slice(0, 200) || response.statusText}` };
  } catch (error) {
    return { status: 0, body: null, reason: error.message };
  }
}

/**
 * Refuses the whole run, before any upload, when npm would not let this job publish one of `names`. npm's publish
 * trades the job's GitHub Actions OIDC token for a publish credential one package at a time (npm's lib/utils/oidc.js:
 * POST <registry>/-/npm/v1/oidc/token/exchange/package/<name>), and when a package's trusted publisher refuses that
 * trade (npm expires an entry no publish used within about two days of its creation) npm goes on without a credential
 * and that upload fails with ENEEDAUTH, after earlier packages were uploaded. The same exchange, made first for every
 * package, uploads nothing; the short-lived credentials it returns are left unused.
 */
async function assertTrustedPublishers(names, registry, env = process.env) {
  const audience = `npm:${new URL(registry).hostname}`;
  const request = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  request.searchParams.append("audience", audience);
  const identity = await requestJson(request, { headers: { Accept: "application/json", Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` } });
  if (!identity.body?.value) {
    throw new Error(`GitHub gave this job no OIDC token for ${audience} (${identity.reason}), so nothing was uploaded: run the publish workflow again.`);
  }
  const results = await Promise.all(names.map(async (name) => [name, await requestJson(
    new URL(`/-/npm/v1/oidc/token/exchange/package/${name.replace("/", "%2f")}`, registry),
    { method: "POST", headers: { Accept: "application/json", Authorization: `Bearer ${identity.body.value}` } })]));
  const failed = results.filter(([, result]) => !result.body?.token);
  if (!failed.length) return;
  throw new Error(`npm would not let this workflow publish ${failed.length} of the ${names.length} packages this release uploads, so nothing ` +
    `was uploaded:\n${failed.map(([name, result]) => `- ${name} (${result.reason}): ${result.status >= 400 && result.status < 500
      ? "recreate its trusted publisher on npmjs.com" : "npm could not be asked; run the publish workflow again"}`).join("\n")}\n`);
}

export { assertTrustedPublishers, assertTrustedPublishingEnvironment, assertTrustedRepository, githubRepository };
