import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import { createWebBuildResponses } from "../../../packages/kernel/server/http/webBuild.js";
import { checkWebBuildServing, formatWebBuildServingReport } from "../scripts/web-build-serving.mjs";

const SCRIPT = `export const rows = [${Array.from({ length: 200 }, (_, index) => `"row ${index}"`).join(", ")}];\n`;
const STYLES = `${Array.from({ length: 100 }, (_, index) => `.row-${index} { color: red; }`).join("\n")}\n`;
const PAGE = "<!doctype html><html><head>" +
  "<script type=\"module\" crossorigin src=\"/assets/index-AbCd12_-.js\"></script>" +
  "<link rel=\"stylesheet\" crossorigin href=\"/assets/index-Xy9_ab12.css\">" +
  "<link rel=\"icon\" href=\"/favicon.svg\"></head><body><div id=\"app\"></div></body></html>";

// A server sending a web build, its page from `/` and each file of dist/ from its own path, the way `serve` says.
async function withServer(serve, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-web-build-serving-"));
  const distRoot = path.join(root, "dist");
  const app = Fastify();
  try {
    await mkdir(path.join(distRoot, "assets"), { recursive: true });
    await writeFile(path.join(distRoot, "assets", "index-AbCd12_-.js"), SCRIPT);
    await writeFile(path.join(distRoot, "assets", "index-Xy9_ab12.css"), STYLES);
    await writeFile(path.join(distRoot, "favicon.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>");
    await app.register(fastifyStatic, { root: distRoot, index: false, serve: false });
    serve(app, distRoot);
    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    await run(baseUrl);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
}

test("a server that sends its build through the kernel's web build responses passes", async () => {
  await withServer((app, distRoot) => {
    const webBuild = createWebBuildResponses({ distRoot });
    app.setNotFoundHandler((request, reply) => {
      const pathname = new URL(request.url, "http://app").pathname;
      return pathname === "/" ? webBuild.sendDocument(reply, PAGE) : webBuild.sendFile(reply, pathname.slice(1));
    });
  }, async (baseUrl) => {
    const result = await checkWebBuildServing({ baseUrl });
    assert.deepEqual(result, { checked: true, files: 2, findings: [] });
    assert.equal(formatWebBuildServingReport(result),
      "The server sends its web build as browsers should keep it: 2 content-hashed file(s) kept for good and " +
      "compressed, the page revalidated on every load.");
  });
});

test("a server that revalidates its hashed files, leaves its page's caching open and compresses nothing fails, naming the fix", async () => {
  await withServer((app) => {
    app.setNotFoundHandler((request, reply) => {
      const pathname = new URL(request.url, "http://app").pathname;
      return pathname === "/" ? reply.type("text/html; charset=utf-8").send(PAGE) : reply.sendFile(pathname.slice(1));
    });
  }, async (baseUrl) => {
    const result = await checkWebBuildServing({ baseUrl });
    assert.equal(result.checked, true);
    assert.deepEqual(result.findings.map(({ path: file, rule }) => `${file} ${rule}`), [
      "/ page-revalidated",
      "/assets/index-AbCd12_-.js kept-for-good",
      "/assets/index-AbCd12_-.js compressed",
      "/assets/index-Xy9_ab12.css kept-for-good",
      "/assets/index-Xy9_ab12.css compressed"
    ]);
    const report = formatWebBuildServingReport(result);
    assert.match(report, /^\/assets\/index-AbCd12_-\.js: Cache-Control is "public, max-age=0"/mu);
    assert.match(report, /createWebBuildResponses\(\{ distRoot \}\) from @jskit-ai\/kernel\/server\/http/u);
    assert.match(report, /https:\/\/mobily-enterprises\.github\.io\/jskit-ai\/guide\/framework\/speed-pass#serving-the-build/u);
  });
});

test("a server whose / answers no page sends no web build to check", async () => {
  await withServer((app) => {
    app.get("/", () => ({ ok: true }));
  }, async (baseUrl) => {
    const result = await checkWebBuildServing({ baseUrl });
    assert.deepEqual(result, { checked: false, files: 0, findings: [] });
    assert.match(formatWebBuildServingReport(result), /answers no page at \//u);
  });
});
