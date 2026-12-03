import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildMobile } from "../scripts/mobile-build.mjs";

async function makeApp({ webDir = "dist", apiBaseUrl = "https://api.example.com" } = {}) {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-mobile-build-"));
  await writeFile(path.join(appRoot, "capacitor.config.json"), JSON.stringify({ appId: "com.example.app", webDir }));
  await mkdir(path.join(appRoot, "config"));
  await writeFile(path.join(appRoot, "config/public.js"), `export const config = { mobile: { apiBaseUrl: ${JSON.stringify(apiBaseUrl)} } };\n`);
  return appRoot;
}

function fakeVite(files) {
  const calls = [];
  async function build(appRoot, args) {
    calls.push(args);
    const outDir = path.join(appRoot, args[args.indexOf("--outDir") + 1]);
    await mkdir(outDir, { recursive: true });
    for (const file of files) {
      await mkdir(path.dirname(path.join(outDir, file)), { recursive: true });
      await writeFile(path.join(outDir, file), "");
    }
  }
  return { build, calls };
}

test("the mobile build runs Vite with a relative base and the mobile mode into capacitor.config.json's webDir", async () => {
  const appRoot = await makeApp({ webDir: "www" });
  try {
    const vite = fakeVite(["index.html", "assets/app.js"]);
    assert.deepEqual(await buildMobile({ appRoot, build: vite.build }), { webDir: "www", apiBaseUrl: "https://api.example.com", bundle: null });
    assert.deepEqual(vite.calls, [["--mode", "mobile", "--base", "./", "--outDir", "www", "--emptyOutDir"]]);
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
});

test("the mobile build fails when a service worker lands in the output, naming it", async () => {
  const appRoot = await makeApp();
  try {
    await assert.rejects(buildMobile({ appRoot, build: fakeVite(["index.html", "sw.js"]).build }), /service worker.*dist\/sw\.js/u);
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
});

test("the mobile build refuses without the server's address or with a webDir outside the app", async () => {
  const noAddress = await makeApp({ apiBaseUrl: "" });
  const outside = await makeApp({ webDir: "../elsewhere" });
  try {
    const vite = fakeVite(["index.html"]);
    await assert.rejects(buildMobile({ appRoot: noAddress, build: vite.build }), /config\.mobile\.apiBaseUrl/u);
    await assert.rejects(buildMobile({ appRoot: outside, build: vite.build }), /webDir must name a folder inside the app/u);
    assert.equal(vite.calls.length, 0, "nothing is built when the inputs are wrong");
  } finally {
    await rm(noAddress, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
