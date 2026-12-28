import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { makeExecutableTestDirectory } from "../../test-support/testDirectory.mjs";
import { testEnvironment } from "../../test-support/testEnvironment.mjs";
import { FIXTURE_HEALTH_PATH, FIXTURE_SELECT_PATH } from "../fixtureHostSettings.mjs";
import { freePort } from "../ports.mjs";

const FIXTURE_HOST = fileURLToPath(new URL("../fixtureHost.mjs", import.meta.url));
// A time long before any build the host starts in this file, given to each file the test writes: the host keeps no
// build whose input changed at or after the build's start, and a file's time has a clock tick's resolution.
const LONG_AGO = new Date("2026-01-01T00:00:00.000Z");
const BUILD_RESULT = /^\[fixture-host\] app\/vite\.config\.mjs: (built in [\d.]+s\.|build unchanged, reused\.|built, not kept for reuse, as .+ changed while it ran\.)$/u;

// The app's Vite config: when the file touch-during-build lies beside the app, the build removes it and writes
// src/main.js again, unchanged, as an editor saving it while the build runs would.
const VITE_CONFIG = `import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

export default {
  plugins: [{
    name: "touch-during-build",
    buildEnd() {
      if (!existsSync("../touch-during-build")) return;
      rmSync("../touch-during-build");
      writeFileSync("src/main.js", readFileSync("src/main.js"));
    }
  }]
};
`;

/** The host in its own process, serving from `appRoot` on a free port, with a test-only environment, once for the file. */
async function startHost(appRoot) {
  const port = await freePort();
  const child = spawn(process.execPath, [FIXTURE_HOST], {
    cwd: appRoot,
    env: testEnvironment({ HOST: "127.0.0.1", PORT: String(port) }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  test.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }
  });
  const results = [];
  const waiting = [];
  let output = "";
  let pending = "";
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  child.stdout.on("data", (chunk) => {
    output += chunk;
    pending += chunk;
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const line of lines) {
      const match = BUILD_RESULT.exec(line);
      if (match) results.push(match[1]);
    }
    for (const waiter of waiting.splice(0)) waiter();
  });
  const exited = once(child, "exit").then(([code]) => {
    throw new Error(`The fixture host exited ${code}:\n${output}`);
  });
  exited.catch(() => {});
  const url = (pathname) => `http://127.0.0.1:${port}${pathname}`;
  // The host is ready once its line saying so is out.
  while (!output.includes("[fixture-host] Serving JSKIT's browser test fixtures on")) {
    await Promise.race([new Promise((resolve) => waiting.push(resolve)), exited]);
  }
  assert.deepEqual(await (await fetch(url(FIXTURE_HEALTH_PATH))).json(), { ok: true });

  let taken = 0;
  return {
    url,
    /** Selects the app and answers what the host said of its build: built, reused, or built and not kept. */
    async select() {
      const response = await fetch(url(FIXTURE_SELECT_PATH), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fixtureRoot: "app" })
      });
      assert.equal(response.status, 200, await response.clone().text());
      // The build's line was written before the answer, through another pipe: it arrives on its own turn.
      while (results.length <= taken) {
        await Promise.race([new Promise((resolve) => waiting.push(resolve)), exited]);
      }
      return results[taken++];
    }
  };
}

async function write(file, content) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  await utimes(file, LONG_AGO, LONG_AGO);
}

const appRoot = realpathSync(await makeExecutableTestDirectory("jskit-fixture-host-"));
const app = path.join(appRoot, "app");
const cache = path.join(appRoot, "node_modules", ".cache", "jskit-fixture-host");
/** The one build folder of the app's config, env and mode, and the builds in it. */
const buildFolder = () => {
  const folders = readdirSync(cache);
  assert.equal(folders.length, 1, folders.join(", "));
  return path.join(cache, folders[0]);
};
const builds = () => readdirSync(buildFolder()).filter((name) => name.startsWith("build-")).sort();

await write(path.join(app, "vite.config.mjs"), VITE_CONFIG);
await write(path.join(app, "index.html"),
  '<!doctype html><html lang="en"><head><title>Fixture host app</title></head><body><script type="module" src="/src/main.js"></script></body></html>\n');
await write(path.join(app, "src", "main.js"), 'document.title = "first";\n');

const host = await startHost(appRoot);
// After the host's own after hook has stopped it.
test.after(() => rm(appRoot, { recursive: true, force: true }));

test("a fixture app is built on its first use, served at the host's root, and reused while its inputs are unchanged", async () => {
  assert.match(await host.select(), /^built in /u);
  const page = await (await fetch(host.url("/"))).text();
  assert.match(page, /<title>Fixture host app<\/title>/u);
  assert.equal(builds().length, 1);

  assert.equal(await host.select(), "build unchanged, reused.");
  assert.equal(builds().length, 1);
});

test("a changed input or a file added to a source folder rebuilds, and only the two newest builds stay", async () => {
  await write(path.join(app, "src", "main.js"), 'document.title = "second";\n');
  assert.match(await host.select(), /^built in /u);
  const [, script] = (await (await fetch(host.url("/"))).text()).match(/src="(\/assets\/[^"]+\.js)"/u) ?? [];
  assert.match(await (await fetch(host.url(script))).text(), /"second"/u, "the new build is served");

  const before = builds();
  await write(path.join(app, "src", "notes.txt"), "read by no module\n");
  assert.match(await host.select(), /^built in /u);
  const after = builds();
  assert.equal(after.length, 2, after.join(", "));
  assert.equal(after.includes(before.at(-1)), true, "the build before the newest one stays");
  assert.equal(await host.select(), "build unchanged, reused.");
});

test("a build lock a dead process holds is taken over", async () => {
  // A process id that held a lock and has since exited.
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  const lock = path.join(buildFolder(), "lock");
  await writeFile(lock, String(pid));

  assert.equal(await host.select(), "build unchanged, reused.");
  assert.equal(existsSync(lock), false, "the lock is released after the build");
});

test("a build during which an input changed is not kept for reuse, so the next selection builds again", async () => {
  // A changed input starts a build, during which the app's config writes src/main.js again.
  await write(path.join(app, "src", "main.js"), 'document.title = "third";\n');
  await writeFile(path.join(appRoot, "touch-during-build"), "");
  assert.equal(await host.select(), `built, not kept for reuse, as ${path.join(app, "src", "main.js")} changed while it ran.`);
  assert.equal(existsSync(path.join(appRoot, "touch-during-build")), false);

  await utimes(path.join(app, "src", "main.js"), LONG_AGO, LONG_AGO);
  assert.match(await host.select(), /^built in /u);
  assert.equal(await host.select(), "build unchanged, reused.");
});
