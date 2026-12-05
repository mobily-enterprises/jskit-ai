import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import { createWebBuildResponses } from "@jskit-ai/kernel/server/http";

const SCRIPT = `export const rows = [${Array.from({ length: 200 }, (_, index) => `"row ${index}"`).join(", ")}];\n`;
const KEPT = "public, max-age=31536000, immutable";

// A web build as Vite leaves it in dist/, served the way the foundations' server.js serves it.
async function withBuild(run) {
  const root = await mkdtemp(path.join(tmpdir(), "jskit-web-build-"));
  const distRoot = path.join(root, "dist");
  try {
    await mkdir(path.join(distRoot, "assets"), { recursive: true });
    await writeFile(path.join(distRoot, "assets", "index-AbCd12_-.js"), SCRIPT);
    await writeFile(path.join(distRoot, "assets", "tiny-AbCd12_-.js"), "export {};\n");
    await writeFile(path.join(distRoot, "assets", "logo-AbCd12_-.png"), Buffer.alloc(2048, 7));
    await writeFile(path.join(distRoot, "favicon.svg"), `<svg xmlns="http://www.w3.org/2000/svg">${" ".repeat(2048)}</svg>`);
    await writeFile(path.join(root, "outside-AbCd12_-.js"), SCRIPT);
    const app = Fastify();
    await app.register(fastifyStatic, { root: distRoot, index: false, serve: false });
    const webBuild = createWebBuildResponses({ distRoot });
    app.get("/", (request, reply) => webBuild.sendDocument(reply, "<!doctype html><title>app</title>"));
    app.get("/file", (request, reply) => webBuild.sendFile(reply, String(request.query.path)));
    try {
      await run((filePath, headers = {}) => app.inject({ url: "/file", query: { path: filePath }, headers }), app);
    } finally {
      await app.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a content-hashed file of the build is kept for good and compressed with what the browser accepts", async () => {
  await withBuild(async (send) => {
    const brotli = await send("assets/index-AbCd12_-.js", { "accept-encoding": "gzip, deflate, br" });
    assert.equal(brotli.statusCode, 200);
    assert.equal(brotli.headers["cache-control"], KEPT);
    assert.equal(brotli.headers["content-encoding"], "br");
    assert.match(String(brotli.headers.vary), /accept-encoding/iu);
    assert.match(String(brotli.headers["content-type"]), /^text\/javascript/u);
    assert.equal(brotliDecompressSync(brotli.rawPayload).toString(), SCRIPT);
    assert.ok(brotli.rawPayload.length < SCRIPT.length / 2);

    const gzip = await send("assets/index-AbCd12_-.js", { "accept-encoding": "gzip" });
    assert.equal(gzip.headers["content-encoding"], "gzip");
    assert.equal(gunzipSync(gzip.rawPayload).toString(), SCRIPT);
    // A browser that refuses brotli gets gzip; one that accepts neither gets the file as it is.
    assert.equal((await send("assets/index-AbCd12_-.js", { "accept-encoding": "br;q=0, gzip;q=0.5" })).headers["content-encoding"], "gzip");
    const plain = await send("assets/index-AbCd12_-.js");
    assert.equal(plain.headers["content-encoding"], undefined);
    assert.equal(plain.headers["cache-control"], KEPT);
    assert.match(String(plain.headers.vary), /accept-encoding/iu);
    assert.equal(plain.payload, SCRIPT);
  });
});

test("a hashed image or a tiny script is kept for good as it is; another file of the build is revalidated", async () => {
  await withBuild(async (send) => {
    for (const filePath of ["assets/logo-AbCd12_-.png", "assets/tiny-AbCd12_-.js"]) {
      const answer = await send(filePath, { "accept-encoding": "br, gzip" });
      assert.equal(answer.statusCode, 200, filePath);
      assert.equal(answer.headers["cache-control"], KEPT, filePath);
      assert.equal(answer.headers["content-encoding"], undefined, filePath);
    }
    const favicon = await send("favicon.svg", { "accept-encoding": "br, gzip" });
    assert.equal(favicon.statusCode, 200);
    assert.doesNotMatch(String(favicon.headers["cache-control"]), /immutable/u);
    assert.match(String(favicon.headers["cache-control"]), /max-age=0/u);
  });
});

test("the page shell is revalidated on every load, and no file outside the build or missing from it is sent", async () => {
  await withBuild(async (send, app) => {
    const page = await app.inject({ url: "/" });
    assert.equal(page.statusCode, 200);
    assert.equal(page.headers["cache-control"], "no-cache");
    assert.match(String(page.headers["content-type"]), /^text\/html; charset=utf-8$/u);
    assert.equal(page.payload, "<!doctype html><title>app</title>");

    const outside = await send("assets/../../outside-AbCd12_-.js", { "accept-encoding": "br" });
    assert.notEqual(outside.statusCode, 200);
    assert.doesNotMatch(outside.payload, /row 1/u);
    const missing = await send("assets/gone-AbCd12_-.js", { "accept-encoding": "br" });
    assert.equal(missing.statusCode, 404);
  });
});
