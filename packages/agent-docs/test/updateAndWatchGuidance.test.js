import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = async (relativePath) => (await readFile(path.join(packageRoot, relativePath), "utf8")).replace(/\s+/gu, " ");

// What an app's agent reads first: the block `npx jskit agents` writes in every app's AGENTS.md, the foundations'
// copies of it, their generated skill copies, and the jskit skill itself.
const AGENT_ENTRY_POINTS = [
  "../../tooling/jskit-catalog/app-guidance/AGENTS.block.md",
  "patterns/minimal-foundation/example/AGENTS.md",
  "patterns/shell-foundation/example/AGENTS.md",
  "skills/jskit/references/patterns/app/minimal-foundation/example/AGENTS.md",
  "skills/jskit/references/patterns/app/shell-foundation/example/AGENTS.md",
  "skills/jskit/SKILL.md"
];

// The owner asked, on 28 Nov, that an app told to update to the latest JSKIT runs `npm run jskit:update` and moves no
// JSKIT version by hand; a project whose own rules say who moves its JSKIT versions (a repository whose maintainers
// move its pins) follows them, still by no hand edit.
test("an app's agent told to update JSKIT runs npm run jskit:update and moves no JSKIT version by hand", async () => {
  for (const relativePath of [...AGENT_ENTRY_POINTS, "site/guide/app-setup/upgrading-jskit.md", "guide/agent/app-setup/upgrading-jskit.md"]) {
    const source = await read(relativePath);
    assert.match(source, /update, upgrade or bump JSKIT, or anything like it/u, relativePath);
    assert.match(source, /run `npm run jskit:update`/u, relativePath);
    assert.match(source, /move no JSKIT version by hand: never edit an `@jskit-ai\/\*` version in a `package\.json` or run `npm install @jskit-ai\/<package>@<version>`/u, relativePath);
    assert.match(source, /this project's own rules say who moves its JSKIT versions/u, relativePath);
  }
});

// The owner asked, on 3 Dec, that a long check's log is watched while it runs: a process that has gone quiet far longer
// than its work needs is stopped by its own process id and investigated, never waited on.
test("an app's agent watches a long run's log and stops a stalled process by the id it started, never waiting on it", async () => {
  for (const relativePath of [
    ...AGENT_ENTRY_POINTS,
    "site/guide/framework/typed-features.md",
    "guide/agent/framework/typed-features.md",
    "skills/jskit/references/typed-features.md"
  ]) {
    const source = await read(relativePath);
    assert.match(source, /Watch a long run's log \(a test run, build, migration or CI job\) as it runs/u, relativePath);
    assert.match(source, /A process quiet far longer than its work needs has stalled: stop it by the process id you started, never by name, find out why and report what its log showed; never wait on it\./u, relativePath);
  }
});

// A JSKIT package goes into an application with `npx jskit add`, which pins the installed catalog's version; a guide
// command that runs `npm install @jskit-ai/...` installs the latest release instead, which `jskit check` refuses.
// Only upgrading-jskit.md quotes that command, as the thing never to run.
test("no guide page installs a JSKIT package with npm install", async () => {
  const guideRoot = path.join(packageRoot, "site/guide");
  const pages = (await readdir(guideRoot, { recursive: true })).filter((file) => file.endsWith(".md"));
  const offenders = [];
  for (const page of pages) {
    if (page === path.join("app-setup", "upgrading-jskit.md")) continue;
    const source = await readFile(path.join(guideRoot, page), "utf8");
    if (/npm (?:install|i) (?:[^\n`]*\s)?@jskit-ai\//u.test(source)) offenders.push(page);
  }
  assert.deepEqual(offenders, []);
});
