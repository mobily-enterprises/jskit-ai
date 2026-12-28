import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { testEnvironment } from "../../../tooling/test-support/testEnvironment.mjs";
import { inspectVueArchitecture } from "../src/inspectVueArchitecture.js";
import { project } from "./support/inspection.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

async function runCli(root, input, args, nodeArgs = [], stdin = JSON.stringify(input)) {
  // A test-only environment: the CLI and the child it launches never see the
  // environment of the shell that started the tests, and keep the run's network guard.
  const child = spawn(process.execPath, [...nodeArgs, CLI, ...args], { cwd: root, env: testEnvironment(), stdio: ["pipe", "pipe", "pipe"] });
  // The CLI may refuse its input before reading all of it.
  child.stdin.on("error", () => {});
  const stdout = [];
  const stderr = [];
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  child.stdin.end(stdin);
  const [code] = await once(child, "close");
  return { code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") };
}

const SOURCE = {
  "packages/notes/src/server/routes.js": [
    "import { createActionRouteScope } from \"@jskit-ai/kernel/server/http\";",
    "export function registerRoutes(http) {",
    "  const routes = createActionRouteScope(http, { routeBase: \"/app/:slug\", relativePath: \"notes\" });",
    "  routes.actionRoute(\"GET\", \"/items\", { actionId: \"notes.list\" });",
    "}",
    ""
  ].join("\n"),
  "src/notes.js": "export function list() { return fetch(\"/api/notes/items\"); }\nexport function use() { return list(); }\n"
};

// One CLI run took 6.9 s on a two-CPU test machine running other files.
test("the CLI's --calls and --api-prefix-alias output equals the library's", { timeout: 15000 }, async (t) => {
  const { root, input } = await project(t, SOURCE);
  const { code, stdout, stderr } = await runCli(root, input, ["--http-scope", "demo", "--api-prefix-alias", "/api/notes=/api/app/:slug/notes", "--calls"]);
  assert.equal(stderr, "");
  assert.equal(code, 0);
  const expected = await inspectVueArchitecture({
    projectRoot: root, input, httpScope: "demo", calls: true,
    apiPrefixAliases: [{ client: "/api/notes", route: "/api/app/:slug/notes" }]
  });
  assert.deepEqual(JSON.parse(stdout), expected);
  assert.equal(expected.operationUses[0].keyCertainty, "exact");
  assert.equal(expected.calls[0].callee, "list");
});

// Two CLI runs; it passed the 10 s default bound only on an idle machine, and
// one run took 6.9 s on a two-CPU test machine running other files.
test("a caller's own memory bound runs the inspection in place", { timeout: 30000 }, async (t) => {
  const { root, input } = await project(t, SOURCE);
  const bounded = await runCli(root, input, ["--calls"], ["--max-old-space-size=512"]);
  const launched = await runCli(root, input, ["--calls"]);
  assert.equal(bounded.code, 0);
  assert.equal(bounded.stdout, launched.stdout);
});

test("a launched inspection's refusal is the CLI's own message and exit code", async (t) => {
  const { root, input } = await project(t, SOURCE);
  await writeFile(path.join(root, "src/notes.js"), "export function changed() {}\n");
  const refused = await runCli(root, input, ["--calls"]);
  assert.equal(refused.code, 1);
  assert.equal(refused.stderr, "Source changed or exceeded inspection bounds: src/notes.js\n");
  assert.equal(refused.stdout, "");
});

test("the CLI refuses malformed and duplicate prefix aliases", async (t) => {
  const { root, input } = await project(t, SOURCE);
  const malformed = await runCli(root, input, ["--api-prefix-alias", "/api/notes"]);
  assert.equal(malformed.code, 1);
  assert.equal(malformed.stderr, "Use --api-prefix-alias client-prefix=route-prefix.\n");
  const duplicate = await runCli(root, input, ["--api-prefix-alias", "/api/a=/x", "--api-prefix-alias", "/api/a=/y"]);
  assert.equal(duplicate.code, 1);
  assert.equal(duplicate.stderr, "Duplicate API prefix alias.\n");
  const trailing = await runCli(root, input, ["--api-prefix-alias", "/api/a/=/x"]);
  assert.equal(trailing.code, 1);
  assert.match(trailing.stderr, /without a trailing slash/u);
});

const ALIASED = {
  "src/lib/paths.js": "export const NOTES = \"/notes\";\n",
  "src/server/NotesFeature.js": [
    "import { defineFeature } from \"@jskit-ai/kernel/server/features\";",
    "import { NOTES } from \"@/lib/paths.js\";",
    "export const NotesFeature = defineFeature({ setup({ http }) { http.router.register(\"GET\", \"/notes\", {}, () => NOTES); return {}; } });",
    ""
  ].join("\n")
};

test("the CLI's --alias and --api-base-path output equals the library's", async (t) => {
  const { root, input } = await project(t, ALIASED);
  const { code, stdout, stderr } = await runCli(root, input, ["--http-scope", "demo", "--alias", "@=src", "--api-base-path", "/api"]);
  assert.equal(stderr, "");
  assert.equal(code, 0);
  const expected = await inspectVueArchitecture({ projectRoot: root, input, httpScope: "demo", aliases: { "@": "src" }, apiBasePath: "/api" });
  assert.deepEqual(JSON.parse(stdout), expected);
  assert.deepEqual(expected.imports.map((use) => [use.specifier, use.targetFile]).filter(([specifier]) => specifier.startsWith("@/")),
    [["@/lib/paths.js", "src/lib/paths.js"]]);
  assert.deepEqual(expected.entryOperations.map((entry) => entry.key.operation), ["/api/notes"]);
});

test("the CLI refuses a duplicate alias", async (t) => {
  const { root, input } = await project(t, ALIASED);
  const duplicate = await runCli(root, input, ["--alias", "@=src", "--alias", "@=lib"]);
  assert.equal(duplicate.code, 1);
  assert.equal(duplicate.stderr, "Duplicate architecture alias.\n");
  assert.equal(duplicate.stdout, "");
});

test("the CLI refuses stdin over 4 MiB", async (t) => {
  const { root, input } = await project(t, ALIASED);
  const refused = await runCli(root, input, [], [], Buffer.alloc(4 * 1024 * 1024 + 1, 0x20));
  assert.equal(refused.code, 1);
  assert.equal(refused.stderr, "Architecture inspection input exceeds 4 MiB.\n");
  assert.equal(refused.stdout, "");
});
