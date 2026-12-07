import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { usage } from "../scripts/jskit.mjs";
import { checkServerSetup } from "../scripts/server-setup.mjs";

const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL("../scripts/jskit.mjs", import.meta.url));
const PATTERNS = fileURLToPath(new URL("../../../packages/agent-docs/patterns/", import.meta.url));

// An app the rest of plain jskit check passes, with this server.js.
async function withServer(server, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-server-setup-"));
  try {
    const files = {
      "package.json": `${JSON.stringify({ name: "proxied", private: true, type: "module" }, null, 2)}\n`,
      "package-lock.json": `${JSON.stringify({ name: "proxied", lockfileVersion: 3, packages: { "": { name: "proxied" } } }, null, 2)}\n`,
      ...(server === null ? {} : { "server.js": server })
    };
    for (const [file, content] of Object.entries(files)) await writeFile(path.join(root, file), content);
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function findings(root) {
  return (await checkServerSetup({ projectRoot: root })).findings.map(({ file, line, rule }) => `${file}:${line} ${rule}`);
}

const created = (options) => `import Fastify from "fastify";\n\nexport function createServer({ runtimeEnv }) {\n  const app = Fastify(${options});\n  return app;\n}\n`;

test("jskit check names an app server.js that creates Fastify without trustProxy, which behind a proxy sees every visitor as the proxy", async () => {
  await withServer(created("{\n    logger: true\n  }"), async (root) => {
    assert.deepEqual(await findings(root), ["server.js:4 server/trust-proxy"]);
    const failure = await execFileAsync(process.execPath, [CLI_PATH, "check", "--root", root]).then(() => null, (error) => error);
    assert.equal(failure?.code, 1);
    assert.match(failure.stderr, /^server\.js:4 {2}server\/trust-proxy {2}Fastify is created without trustProxy, so behind a reverse proxy every request comes from the proxy: request\.ip, the logs and the per-address rate limits see one visitor\. Pass `trustProxy: resolveTrustedProxies\(runtimeEnv\)` from @jskit-ai\/kernel\/server\/http\.\n {2}https:\/\/mobily-enterprises\.github\.io\/jskit-ai\/guide\/app-setup\/authentication#sign-in-protection$/mu);
  });
  // No options at all, Fastify imported under another name or its named export, a trustProxy only in a comment or a string.
  const missing = [
    created(""),
    "import createFastify from \"fastify\";\nconst app = createFastify({ logger: true });\n",
    "import { fastify as start } from \"fastify\";\nconst app = start({ logger: true });\n",
    "const Fastify = require(\"fastify\");\nconst app = Fastify({ logger: true });\n",
    created("{\n    // trustProxy: resolveTrustedProxies(runtimeEnv),\n    logger: { name: \"trustProxy\" }\n  }")
  ];
  for (const server of missing) {
    await withServer(server, async (root) => {
      assert.equal((await findings(root)).length, 1, server);
    });
  }
});

test("jskit check accepts the foundation patterns' servers, and a server that sets trustProxy itself or passes options it cannot read", async () => {
  for (const pattern of ["minimal-foundation", "shell-foundation"]) {
    const server = await readFile(path.join(PATTERNS, pattern, "example", "server.js"), "utf8");
    await withServer(server, async (root) => {
      assert.deepEqual(await findings(root), [], pattern);
      const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, "check", "--root", root]);
      assert.match(stdout, /^JSKIT server sets Fastify's trustProxy in 1 server\(s\)\.$/mu, pattern);
    });
  }
  // A trustProxy the app chose, written out or shorthand; options built elsewhere or spread, which a source read cannot
  // see into; no server.js; a server.js that does not create Fastify.
  const accepted = [
    created("{ trustProxy: true }"),
    created("{ logger: true, trustProxy: \"10.0.0.5\" }"),
    created("{ trustProxy }"),
    created("options"),
    created("{ ...options, logger: true }"),
    null,
    "export const createServer = () => null;\n"
  ];
  for (const server of accepted) {
    await withServer(server, async (root) => {
      assert.deepEqual(await findings(root), [], String(server));
    });
  }
});

test("jskit check fails a server.js that sends files with reply.sendFile() itself, naming the fix and the guide", async () => {
  const server = "import Fastify from \"fastify\";\n" +
    "const app = Fastify({ trustProxy: true });\n" +
    "app.setNotFoundHandler((request, reply) => {\n" +
    "  // reply.sendFile(\"old.js\") in a comment is not a call\n" +
    "  return reply.sendFile(request.url.slice(1), { maxAge: 1000 });\n" +
    "});\n";
  await withServer(server, async (root) => {
    const result = await checkServerSetup({ projectRoot: root });
    assert.equal(result.ok, false);
    assert.deepEqual(await findings(root), ["server.js:5 server/web-build-cache"]);
    // It is an error, not a warning: the exit code is 1, and the report names the fix and the guide section.
    const failure = await execFileAsync(process.execPath, [CLI_PATH, "check", "--root", root]).then(() => null, (error) => error);
    assert.equal(failure?.code, 1);
    assert.doesNotMatch(failure.stderr + failure.stdout, /warning:|warns in this JSKIT release/u);
    assert.match(failure.stderr, /^server\.js:5 {2}server\/web-build-cache {2}server\.js sends a file with reply\.sendFile\(\).*createWebBuildResponses\(\{ distRoot \}\) from @jskit-ai\/kernel\/server\/http.*\n {2}https:\/\/mobily-enterprises\.github\.io\/jskit-ai\/guide\/framework\/speed-pass#serving-the-build$/mu);
  });
  const sent = server.replace("app.setNotFoundHandler(", "const webBuild = createWebBuildResponses({ distRoot });\napp.setNotFoundHandler(")
    .replace("return reply.sendFile(", "return webBuild.sendFile(reply, ");
  await withServer(sent, async (root) => {
    assert.deepEqual(await findings(root), []);
  });
});

test("jskit check passes a reply.sendFile() call excused with its reason on the line before, and fails one excused without a reason", async () => {
  const server = (excuse) => "import Fastify from \"fastify\";\n" +
    "const app = Fastify({ trustProxy: true });\n" +
    "app.setNotFoundHandler((request, reply) => {\n" +
    `  ${excuse}\n` +
    "  return reply.sendFile(request.url.slice(1), { maxAge: 31536000000, immutable: true });\n" +
    "});\n";
  await withServer(server("// readable-check: allow server/web-build-cache - the build writes .br and .gz copies @fastify/static sends"), async (root) => {
    assert.deepEqual(await findings(root), []);
  });
  for (const excuse of ["// readable-check: allow server/web-build-cache", "// readable-check: allow server/web-build-cache - ", "// readable-check: allow server/trust-proxy - not this rule"]) {
    await withServer(server(excuse), async (root) => {
      assert.deepEqual(await findings(root), ["server.js:5 server/web-build-cache"], excuse);
    });
  }
  // The message names the exception, and that a browser run still checks what the server sends.
  await withServer(server(""), async (root) => {
    const [finding] = (await checkServerSetup({ projectRoot: root })).findings;
    assert.match(finding.message, /readable-check: allow server\/web-build-cache - <reason>/u);
  });
});

test("jskit check's usage names the server rule", () => {
  assert.match(usage(), /creates\s+Fastify\s+without\s+a\s+trustProxy\s+option\s+\(server\/trust-proxy\)/u);
  assert.match(usage(), /reply\.sendFile\(\)\s+itself\s+\(server\/web-build-cache\)/u);
});
