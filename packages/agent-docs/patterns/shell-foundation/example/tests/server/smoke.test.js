import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createServer } from "../../server.js";

// The server under test gets a test-only environment, never .env or the whole environment of the shell that started
// the run, which may hold a development environment's real keys.
const RUNTIME_ENV = Object.freeze({
  APP_ENV: "test",
  LOG_LEVEL: "warn",
  SERVER_SURFACE: "all",
  HOST: "127.0.0.1",
  PORT: "0"
});

const notFound = (method, pathname) => ({
  message: `Route ${method}:${pathname} not found`,
  error: "Not Found",
  statusCode: 404
});

async function writeJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(value), "utf8");
}

// A server on an app root of the test's own: the server reads its build and its installed packages from the folder it
// starts in, so the test starts it in a temporary folder, with a built frontend or without one.
async function serverIn(context, { build = false, packages = {} } = {}) {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "foundation-server-"));
  context.after(() => rm(appRoot, { recursive: true, force: true }));
  const dependencies = Object.fromEntries(Object.keys(packages).map((name) => [name, "1.0.0"]));
  await writeJson(path.join(appRoot, "package.json"), { name: "app", private: true, type: "module", dependencies });
  for (const [name, files] of Object.entries(packages)) {
    for (const [file, source] of Object.entries(files)) {
      const filePath = path.join(appRoot, "node_modules", ...name.split("/"), file);
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, typeof source === "string" ? source : JSON.stringify(source), "utf8");
    }
  }
  if (build) {
    await mkdir(path.join(appRoot, "dist", "assets"), { recursive: true });
    await writeFile(path.join(appRoot, "dist", "index.html"), "<!doctype html><title>Built app</title>", "utf8");
    await writeFile(path.join(appRoot, "dist", "assets", "app.js"), "console.log('built');\n", "utf8");
  }
  const previous = process.cwd();
  process.chdir(appRoot);
  let app;
  try {
    app = await createServer({ runtimeEnv: RUNTIME_ENV });
  } finally {
    process.chdir(previous);
  }
  context.after(() => app.close());
  return app;
}

test("GET /api/health reports the installed runtime's health checks", async (context) => {
  const app = await createServer({ runtimeEnv: RUNTIME_ENV });
  context.after(() => app.close());
  const response = await app.inject({
    method: "GET",
    url: "/api/health"
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { ok: true, checks: {}, app: "reading-room" });
});

test("GET /api/health answers 503 while a registered health check fails", async (context) => {
  const app = await serverIn(context, {
    packages: {
      "@fixture/failing-health": {
        "package.json": {
          name: "@fixture/failing-health",
          version: "1.0.0",
          type: "module",
          jskit: { kind: "runtime", runtime: { server: { providers: [{ entrypoint: "provider.js", export: "FailingHealthProvider" }] } } }
        },
        "provider.js": "export const FailingHealthProvider = {\n" +
          "  id: \"fixture.failing-health\",\n" +
          "  optional: { health: \"runtime.health\" },\n" +
          "  setup({ health }) {\n" +
          "    health.register(\"fixture\", async () => { throw new Error(\"Fixture unreachable.\"); });\n" +
          "  }\n" +
          "};\n"
      }
    }
  });
  const response = await app.inject({ method: "GET", url: "/api/health" });

  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.json(), { ok: false, checks: { fixture: { ok: false } }, app: "reading-room" });
});

test("an unknown API path and a page request that is not GET or HEAD answer a JSON 404", async (context) => {
  const app = await serverIn(context, { build: true });

  const api = await app.inject({ method: "GET", url: "/api/missing" });
  assert.equal(api.statusCode, 404);
  assert.deepEqual(api.json(), notFound("GET", "/api/missing"));

  const post = await app.inject({ method: "POST", url: "/home", payload: {} });
  assert.equal(post.statusCode, 404);
  assert.deepEqual(post.json(), notFound("POST", "/home"));
});

test("a built app serves its files and its page", async (context) => {
  const app = await serverIn(context, { build: true });

  const asset = await app.inject({ method: "GET", url: "/assets/app.js" });
  assert.equal(asset.statusCode, 200);
  assert.equal(asset.body, "console.log('built');\n");

  const page = await app.inject({ method: "GET", url: "/home" });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers["content-type"], /^text\/html/u);
  assert.equal(page.body, "<!doctype html><title>Built app</title>");
});

test("a built app refuses a missing file and any file outside dist", async (context) => {
  const app = await serverIn(context, { build: true });

  // The app root's own package.json sits beside dist, never inside it.
  for (const url of ["/missing.png", "/../package.json", "/assets/..%2F..%2Fpackage.json"]) {
    const response = await app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 404, url);
    assert.equal(response.json().error, "Not Found", url);
  }
});

test("without a frontend build, a page route says the build is missing", async (context) => {
  const app = await serverIn(context);

  const page = await app.inject({ method: "GET", url: "/home" });
  assert.equal(page.statusCode, 404);
  assert.deepEqual(page.json(), { error: "Frontend build is not available. Run `npm run build`." });

  const asset = await app.inject({ method: "GET", url: "/assets/app.js" });
  assert.equal(asset.statusCode, 404);
  assert.deepEqual(asset.json(), notFound("GET", "/assets/app.js"));
});
