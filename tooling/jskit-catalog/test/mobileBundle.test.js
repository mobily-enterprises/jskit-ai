import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inflateRawSync } from "node:zlib";
import { verifyBundleSignature } from "@jskit-ai/mobile-capacitor/shared/bundleManifest";
import { buildMobile } from "../scripts/mobile-build.mjs";
import { generateBundleKey, runMobileBundle } from "../scripts/mobile-bundle.mjs";

/** An app with live updates (jskit.mobile.minNativeVersion), the Capacitor plugins it has installed, and its config. */
async function makeApp(t, { plugins = { "@capacitor/app": "9.0.2" }, mobile = { minNativeVersion: "2.0" } } = {}) {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-mobile-bundle-"));
  t.after(() => rm(appRoot, { recursive: true, force: true }));
  await writeFile(path.join(appRoot, "capacitor.config.json"), JSON.stringify({ appId: "com.example.app", webDir: "dist" }));
  await mkdir(path.join(appRoot, "config"));
  await writeFile(path.join(appRoot, "config/public.js"), "export const config = { mobile: { apiBaseUrl: \"https://api.example.com\" } };\n");
  await installPlugins(appRoot, plugins, mobile);
  return appRoot;
}

async function installPlugins(appRoot, plugins, mobile) {
  const dependencies = { vue: "^3.5.0", ...Object.fromEntries(Object.keys(plugins).map((name) => [name, "*"])) };
  const existing = await readFile(path.join(appRoot, "package.json"), "utf8").then(JSON.parse).catch(() => ({}));
  await writeFile(path.join(appRoot, "package.json"), JSON.stringify({
    name: "example-app",
    version: "2.4.0",
    type: "module",
    dependencies,
    jskit: { mobile: { ...existing.jskit?.mobile, ...mobile } }
  }));
  for (const [name, version] of Object.entries({ vue: "3.5.1", ...plugins })) {
    const directory = path.join(appRoot, "node_modules", name);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "package.json"), JSON.stringify({ name, version, ...(name === "vue" ? {} : { capacitor: { ios: {}, android: {} } }) }));
  }
}

const vite = (files) => async (appRoot, args) => {
  const outDir = path.join(appRoot, args[args.indexOf("--outDir") + 1]);
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(outDir, file)), { recursive: true });
    await writeFile(path.join(outDir, file), content);
  }
};

/** Each entry of a zip, by name, inflated: read from its central directory as an unzipper does. */
function unzip(zip) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const entries = {};
  for (let index = 0; index < count; index += 1) {
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString();
    const local = zip.readUInt32LE(at + 42);
    const compressed = zip.readUInt32LE(at + 20);
    const start = local + 30 + zip.readUInt16LE(local + 26);
    entries[name] = inflateRawSync(zip.subarray(start, start + compressed)).toString();
    at += 46 + nameLength;
  }
  return entries;
}

test("a mobile build of an app with live updates writes its bundle: the screens zipped with their version, and the manifest signed", async (t) => {
  const appRoot = await makeApp(t);
  const key = generateBundleKey();
  const result = await buildMobile({
    appRoot,
    build: vite({ "index.html": "<div id=app></div>", "assets/app.js": "console.log(1)" }),
    buildNumber: "37",
    signingKey: key.signingKey,
    now: () => Date.parse("2026-12-03T10:00:00.000Z")
  });
  assert.deepEqual(result.bundle, { version: "2.4.0.37", signed: true });
  const zip = await readFile(path.join(appRoot, "mobile-bundle.zip"));
  assert.deepEqual(unzip(zip), { "assets/app.js": "console.log(1)", "index.html": "<div id=app></div>", "jskit-bundle.json": "{\"version\":\"2.4.0.37\"}\n" });
  const { manifest, signature } = JSON.parse(await readFile(path.join(appRoot, "mobile-bundle.manifest.json"), "utf8"));
  assert.deepEqual(manifest, {
    version: "2.4.0.37",
    sha256: createHash("sha256").update(zip).digest("hex"),
    size: zip.length,
    minNativeVersion: "2.0",
    maxNativeVersion: "",
    nativeFingerprint: "@capacitor/app@9.0.2",
    builtAt: "2026-12-03T10:00:00.000Z"
  });
  assert.equal(await verifyBundleSignature({ manifest, signature, publicKey: key.publicKey }), true);
  assert.equal(await verifyBundleSignature({ manifest, signature, publicKey: generateBundleKey().publicKey }), false);
  // An app without jskit.mobile.minNativeVersion has no live updates: the build is as before.
  const plain = await makeApp(t, { mobile: {} });
  assert.equal((await buildMobile({ appRoot: plain, build: vite({ "index.html": "" }) })).bundle, null);
});

test("the build fails when native code changed and minNativeVersion was not raised, and records the change once it is", async (t) => {
  const appRoot = await makeApp(t);
  const build = vite({ "index.html": "" });
  await buildMobile({ appRoot, build });
  assert.deepEqual(JSON.parse(await readFile(path.join(appRoot, "package.json"), "utf8")).jskit.mobile.native, { version: "2.0", fingerprint: "@capacitor/app@9.0.2" });

  await installPlugins(appRoot, { "@capacitor/app": "9.0.2", "@capacitor/camera": "9.0.1" }, {});
  await assert.rejects(buildMobile({ appRoot, build }), /native code changed since native 2\.0 \(\+@capacitor\/camera@9\.0\.1\).*minNativeVersion was not raised/su);
  await installPlugins(appRoot, { "@capacitor/app": "9.0.3" }, {});
  await assert.rejects(buildMobile({ appRoot, build }), /\+@capacitor\/app@9\.0\.3, -@capacitor\/app@9\.0\.2/u);

  await installPlugins(appRoot, { "@capacitor/app": "9.0.2", "@capacitor/camera": "9.0.1" }, { minNativeVersion: "2.1" });
  const { bundle } = await buildMobile({ appRoot, build, buildNumber: "2" });
  assert.deepEqual(bundle, { version: "2.4.0.2", signed: false });
  assert.deepEqual(JSON.parse(await readFile(path.join(appRoot, "package.json"), "utf8")).jskit.mobile.native,
    { version: "2.1", fingerprint: "@capacitor/app@9.0.2,@capacitor/camera@9.0.1" });
  assert.equal(JSON.parse(await readFile(path.join(appRoot, "mobile-bundle.manifest.json"), "utf8")).manifest.minNativeVersion, "2.1");
});

test("publish sends the signed bundle with the service key, and refuses an unsigned one before calling the server", async (t) => {
  const appRoot = await makeApp(t);
  const key = generateBundleKey();
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url: String(url), headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify(init.method === "GET"
      ? { channel: "beta", pinnedVersion: "", paused: false, bundles: [{ version: "2.4.0.1", status: "active", minNativeVersion: "2.0", maxNativeVersion: "", applied: 3, failures: 1 }], next: null }
      : { id: "1", channel: "beta", version: "2.4.0.1" }), { status: 200 });
  };
  const output = [];
  const io = { env: { JSKIT_SERVICE_KEY: "svc-key" }, fetchImpl, write: (text) => output.push(text) };
  const server = ["--server", "https://app.example.com", "--as", "ops@example.com"];

  await buildMobile({ appRoot, build: vite({ "index.html": "" }), buildNumber: "1" });
  await assert.rejects(runMobileBundle(["publish", "--channel", "beta", "--root", appRoot, ...server], io), /unsigned/u);
  assert.equal(sent.length, 0);

  await buildMobile({ appRoot, build: vite({ "index.html": "" }), buildNumber: "1", signingKey: key.signingKey });
  assert.equal(await runMobileBundle(["publish", "--channel", "beta", "--root", appRoot, ...server], io), 0);
  const [publish] = sent;
  assert.equal(publish.url, "https://app.example.com/api/mobile/bundles");
  assert.deepEqual([publish.headers.authorization, publish.headers["act-as-user"]], ["Bearer svc-key", "ops@example.com"]);
  assert.equal(publish.body.channel, "beta");
  assert.equal(Buffer.from(publish.body.zip, "base64").equals(await readFile(path.join(appRoot, "mobile-bundle.zip"))), true);
  assert.equal(await verifyBundleSignature({ manifest: publish.body.manifest, signature: publish.body.signature, publicKey: key.publicKey }), true);

  assert.equal(await runMobileBundle(["status", "beta", ...server], io), 0);
  assert.equal(sent[1].url, "https://app.example.com/api/mobile/bundles/status?channel=beta");
  assert.match(output.join(""), /2\.4\.0\.1 {2}active {2}native 2\.0 and up {2}applied 3, failed 1/u);
  await assert.rejects(runMobileBundle(["status", "beta", ...server], { ...io, env: {} }), /JSKIT_SERVICE_KEY/u);
});

test("withdraw, pin, unpin, pause and resume send their channel change and print the channel's state, and refuse wrong positionals", async () => {
  const sent = [];
  const states = {
    "/api/mobile/bundles/withdraw": { ok: true },
    "/api/mobile/bundles/pin": { channel: "beta", pinnedVersion: "2.4.0.1", paused: false },
    "/api/mobile/bundles/unpin": { channel: "beta", pinnedVersion: "", paused: false },
    "/api/mobile/bundles/pause": { channel: "beta", pinnedVersion: "", paused: true }
  };
  const fetchImpl = async (url, init) => {
    sent.push({ method: init.method, url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    const state = states[new URL(url).pathname];
    return new Response(JSON.stringify(state.paused && JSON.parse(init.body).paused === false ? { ...state, paused: false } : state), { status: 200 });
  };
  const output = [];
  const io = { env: { JSKIT_SERVICE_KEY: "svc-key" }, fetchImpl, write: (text) => output.push(text) };
  const server = ["--server", "https://app.example.com", "--as", "ops@example.com"];
  const run = async (args) => {
    output.length = 0;
    assert.equal(await runMobileBundle([...args, ...server], io), 0);
    return output.join("");
  };

  assert.equal(await run(["withdraw", "2.4.0.2", "--channel", "beta"]),
    "Withdrew 2.4.0.2 on beta: devices running it move back on their next check.\n");
  assert.equal(await run(["pin", "beta", "2.4.0.1"]), "beta: pinned to 2.4.0.1.\n");
  assert.equal(await run(["unpin", "beta"]), "beta: newest bundle.\n");
  assert.equal(await run(["pause", "beta"]), "beta: newest bundle, paused.\n");
  assert.equal(await run(["resume", "beta"]), "beta: newest bundle.\n");
  assert.deepEqual(sent.map(({ method, url, body }) => [method, url, body]), [
    ["POST", "https://app.example.com/api/mobile/bundles/withdraw", { channel: "beta", version: "2.4.0.2" }],
    ["POST", "https://app.example.com/api/mobile/bundles/pin", { channel: "beta", version: "2.4.0.1" }],
    ["POST", "https://app.example.com/api/mobile/bundles/unpin", { channel: "beta" }],
    ["POST", "https://app.example.com/api/mobile/bundles/pause", { channel: "beta", paused: true }],
    ["POST", "https://app.example.com/api/mobile/bundles/pause", { channel: "beta", paused: false }]
  ]);
  for (const { headers } of sent) {
    assert.deepEqual(headers, { authorization: "Bearer svc-key", "act-as-user": "ops@example.com", "content-type": "application/json" });
  }

  const refusal = (args) => assert.rejects(runMobileBundle([...args, ...server], io), (error) => {
    assert.equal(error.message.split("\n\n")[0], {
      withdraw: "withdraw takes the version.",
      pin: "pin takes the channel and the version."
    }[args[0]] ?? `${args[0]} takes the channel.`);
    return true;
  });
  await refusal(["withdraw", "--channel", "beta"]);
  await refusal(["withdraw", "2.4.0.1", "2.4.0.2", "--channel", "beta"]);
  await refusal(["pin", "beta"]);
  await refusal(["pin", "beta", "2.4.0.1", "extra"]);
  for (const subcommand of ["unpin", "pause", "resume", "status"]) {
    await refusal([subcommand]);
    await refusal([subcommand, "beta", "production"]);
  }
  assert.equal(sent.length, 5, "a refused command calls nothing");
});
