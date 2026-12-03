import { spawn } from "node:child_process";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { createRequire } from "node:module";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";
import { fileExists, toPosixPath } from "./files.mjs";

// `jskit build --mobile`: the app's screens built to be bundled in its Capacitor app. Vite builds with a relative base
// (the screens load from capacitor://localhost or https://localhost, not the server), in the `mobile` mode
// (import.meta.env.MODE, so app code can leave out what only the web wants, such as install prompts), into the
// webDir capacitor.config.json names. The server's address is config.mobile.apiBaseUrl, which the client config
// already carries. JSKIT registers no service worker in an app; the build fails when one lands in the output anyway,
// since a service worker in a bundled app would serve stale screens.
//
// Live updates: an app whose package.json names `jskit.mobile.minNativeVersion` also gets its screens as a live bundle.
// The build writes jskit-bundle.json (the bundle's version) beside the screens, then mobile-bundle.zip of the webDir
// and mobile-bundle.manifest.json (the manifest @jskit-ai/mobile-capacitor/shared/bundleManifest defines, signed with
// MOBILE_BUNDLE_SIGNING_KEY when it is set), for `jskit mobile-bundle publish`. The bundle's version is the app's
// package.json version and the build number (--build-number, else MOBILE_BUILD_NUMBER, else 0). The native fingerprint
// is every installed Capacitor plugin (a package whose package.json has a `capacitor` field, and @capacitor/ios and
// android) with its version: when it differs from the one recorded for minNativeVersion (`jskit.mobile.native`), the
// build fails unless minNativeVersion was raised, in which case it records the new pair. A bundle that needs newer
// native code therefore always says so.

const SERVICE_WORKER_NAMES = Object.freeze(["sw.js", "service-worker.js", "serviceWorker.js"]);

const BUNDLE_FILE = "jskit-bundle.json";
const ZIP_FILE = "mobile-bundle.zip";
const MANIFEST_FILE = "mobile-bundle.manifest.json";
const NATIVE_RUNTIMES = Object.freeze(["@capacitor/ios", "@capacitor/android"]);

function usage() {
  return "Usage: jskit build --mobile [--root <path>] [--build-number <n>]  (the web build stays npm run build)";
}

function parseBuildArgs(argv) {
  const options = { mobile: false, appRoot: process.cwd(), buildNumber: "" };
  const args = [...argv];
  while (args.length > 0) {
    const argument = String(args.shift());
    if (argument === "--mobile") {
      options.mobile = true;
    } else if (argument === "--root") {
      const value = String(args.shift() || "").trim();
      if (!value) throw new Error("--root requires a path.");
      options.appRoot = path.resolve(value);
    } else if (argument === "--build-number") {
      options.buildNumber = String(args.shift() || "").trim();
      if (!/^\d+$/u.test(options.buildNumber)) throw new Error("--build-number requires a whole number.");
    } else {
      throw new Error(`Unknown argument: ${argument}\n${usage()}`);
    }
  }
  if (!options.mobile) {
    throw new Error(usage());
  }
  return options;
}

/**
 * The webDir capacitor.config.json names, relative to the app root.
 * @param {string} appRoot
 */
async function readWebDir(appRoot) {
  const configPath = path.join(appRoot, "capacitor.config.json");
  if (!(await fileExists(configPath))) {
    throw new Error("jskit build --mobile reads capacitor.config.json, and this app has none (a .ts config is not read).");
  }
  const webDir = String(JSON.parse(await readFile(configPath, "utf8")).webDir || "").trim();
  if (!webDir || path.isAbsolute(webDir) || webDir.split(/[\\/]/u).includes("..")) {
    throw new Error("capacitor.config.json's webDir must name a folder inside the app, such as \"dist\".");
  }
  return webDir;
}

/**
 * The app's config.mobile.apiBaseUrl, which must be an absolute https (or, for a local server, http) address.
 * @param {string} appRoot
 */
async function readApiBaseUrl(appRoot) {
  const { config } = await import(pathToFileURL(path.join(appRoot, "config/public.js")).href);
  const apiBaseUrl = String(config?.mobile?.apiBaseUrl || "").trim();
  let parsed = null;
  try {
    parsed = new URL(apiBaseUrl);
  } catch {}
  if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    throw new Error("config.mobile.apiBaseUrl in config/public.js must be the server's absolute address for a mobile build.");
  }
  return apiBaseUrl;
}

function runVite(appRoot, args) {
  return new Promise((resolve, reject) => {
    const child = spawn("npx", ["vite", "build", ...args], { cwd: appRoot, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`vite build exited with ${code}.`))));
  });
}

async function serviceWorkersIn(directory) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && SERVICE_WORKER_NAMES.includes(entry.name)) {
      found.push(path.join(entry.parentPath, entry.name));
    }
  }
  return found;
}

/** Each file under a directory, relative to it with "/" separators, sorted, so a zip of the same files is the same. */
async function filesUnder(directory) {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  return entries.filter((entry) => entry.isFile())
    .map((entry) => toPosixPath(path.relative(directory, path.join(entry.parentPath, entry.name))))
    .sort();
}

/**
 * A zip of the files (deflated, with a fixed time so the same files make the same bytes), as the live update plugin
 * unpacks it.
 * @param {{ name: string, data: Buffer }[]} files
 */
function zipFiles(files) {
  const DOS_TIME = 0;
  const DOS_DATE = (1 << 5) | 1;
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBytes = Buffer.from(name, "utf8");
    const compressed = deflateRawSync(data);
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, compressed);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/**
 * The native code the app's binary carries: every installed Capacitor plugin and native runtime, "name@version",
 * sorted and joined with commas.
 * @param {string} appRoot
 * @param {Record<string, unknown>} packageJson
 */
async function nativeFingerprint(appRoot, packageJson) {
  const require = createRequire(path.join(appRoot, "package.json"));
  const names = Object.keys({ ...packageJson.dependencies, ...packageJson.devDependencies, ...packageJson.optionalDependencies });
  const native = [];
  for (const name of names.sort()) {
    let manifest;
    try {
      manifest = JSON.parse(await readFile(require.resolve(`${name}/package.json`), "utf8"));
    } catch {
      continue;
    }
    if (manifest.capacitor || NATIVE_RUNTIMES.includes(name)) native.push(`${name}@${manifest.version}`);
  }
  return native.join(",");
}

/** The entries of one fingerprint that the other lacks: what was added, removed or moved to another version. */
function fingerprintChanges(recorded, current) {
  const before = new Set(String(recorded || "").split(",").filter(Boolean));
  const after = new Set(current.split(",").filter(Boolean));
  return [...[...after].filter((entry) => !before.has(entry)).map((entry) => `+${entry}`),
    ...[...before].filter((entry) => !after.has(entry)).map((entry) => `-${entry}`)];
}

/**
 * The live bundle of a mobile build, when package.json names jskit.mobile.minNativeVersion: jskit-bundle.json in the
 * webDir, then mobile-bundle.zip and mobile-bundle.manifest.json in the app's root. The native fingerprint guard runs
 * first and may record a raised minNativeVersion's fingerprint in package.json.
 */
async function writeLiveBundle({ appRoot, webDir, buildNumber, signingKey, now }) {
  const packagePath = path.join(appRoot, "package.json");
  if (!(await fileExists(packagePath))) {
    return null;
  }
  const packageJson = JSON.parse(await readFile(packagePath, "utf8"));
  const mobile = packageJson.jskit?.mobile || {};
  const { compareVersions, isVersion, canonicalManifest } = await import("@jskit-ai/mobile-capacitor/shared/bundleManifest");
  if (!mobile.minNativeVersion) {
    return null;
  }
  if (!isVersion(String(mobile.minNativeVersion)) || (mobile.maxNativeVersion && !isVersion(String(mobile.maxNativeVersion)))) {
    throw new Error("package.json's jskit.mobile.minNativeVersion (and maxNativeVersion, when set) must be dotted versions such as 2.4.0.");
  }
  const version = `${packageJson.version}.${buildNumber || "0"}`;
  if (!isVersion(version)) {
    throw new Error(`A live bundle's version is package.json's version and the build number, at most four numbers; ${version} is not.`);
  }
  const fingerprint = await nativeFingerprint(appRoot, packageJson);
  const recorded = mobile.native || null;
  if (recorded && recorded.fingerprint !== fingerprint) {
    if (compareVersions(String(mobile.minNativeVersion), String(recorded.version)) <= 0) {
      throw new Error(`The app's native code changed since native ${recorded.version} (${fingerprintChanges(recorded.fingerprint, fingerprint).join(", ")}), ` +
        "and jskit.mobile.minNativeVersion was not raised: a bundle built now would run on apps without it. Raise " +
        "minNativeVersion in package.json to the native version that ships the change, then build again.");
    }
  }
  if (!recorded || recorded.fingerprint !== fingerprint) {
    packageJson.jskit = { ...packageJson.jskit, mobile: { ...mobile, native: { version: String(mobile.minNativeVersion), fingerprint } } };
    await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
  }
  const outDir = path.join(appRoot, webDir);
  await writeFile(path.join(outDir, BUNDLE_FILE), `${JSON.stringify({ version })}\n`);
  const files = await Promise.all((await filesUnder(outDir)).map(async (name) => ({ name, data: await readFile(path.join(outDir, name)) })));
  const zip = zipFiles(files);
  await writeFile(path.join(appRoot, ZIP_FILE), zip);
  const manifest = {
    version,
    sha256: createHash("sha256").update(zip).digest("hex"),
    size: zip.length,
    minNativeVersion: String(mobile.minNativeVersion),
    maxNativeVersion: String(mobile.maxNativeVersion || ""),
    nativeFingerprint: fingerprint,
    builtAt: new Date(now()).toISOString()
  };
  const signature = signingKey
    ? sign("sha256", canonicalManifest(manifest), {
      key: createPrivateKey({ key: Buffer.from(signingKey, "base64"), format: "der", type: "pkcs8" }),
      dsaEncoding: "ieee-p1363"
    }).toString("base64")
    : "";
  await writeFile(path.join(appRoot, MANIFEST_FILE), `${JSON.stringify({ manifest, signature }, null, 2)}\n`);
  return { version, signed: Boolean(signature) };
}

/**
 * Builds the app's screens for its Capacitor app, and its live bundle when the app has live updates.
 * @param {{ appRoot: string, build?: (appRoot: string, args: string[]) => Promise<void>, buildNumber?: string, signingKey?: string, now?: () => number }} options
 * @returns {Promise<{ webDir: string, apiBaseUrl: string, bundle: { version: string, signed: boolean } | null }>}
 */
async function buildMobile({ appRoot, build = runVite, buildNumber = "", signingKey = "", now = Date.now }) {
  const webDir = await readWebDir(appRoot);
  const apiBaseUrl = await readApiBaseUrl(appRoot);
  await build(appRoot, ["--mode", "mobile", "--base", "./", "--outDir", webDir, "--emptyOutDir"]);
  const workers = await serviceWorkersIn(path.join(appRoot, webDir));
  if (workers.length > 0) {
    throw new Error(`The mobile build holds a service worker, which a bundled app must not: ${workers.map((file) => path.relative(appRoot, file)).join(", ")}.`);
  }
  const bundle = await writeLiveBundle({ appRoot, webDir, buildNumber, signingKey, now });
  return { webDir, apiBaseUrl, bundle };
}

/** @param {string[]} argv */
async function runBuild(argv) {
  const { appRoot, buildNumber } = parseBuildArgs(argv);
  const { webDir, apiBaseUrl, bundle } = await buildMobile({
    appRoot,
    buildNumber: buildNumber || String(process.env.MOBILE_BUILD_NUMBER || "").trim(),
    signingKey: String(process.env.MOBILE_BUNDLE_SIGNING_KEY || "").trim()
  });
  process.stdout.write(`Mobile build in ${webDir}, calling ${apiBaseUrl}. Next: npx cap sync\n`);
  if (bundle) {
    process.stdout.write(`Live bundle ${bundle.version} in ${ZIP_FILE} and ${MANIFEST_FILE}` +
      (bundle.signed ? ". Publish it with jskit mobile-bundle publish.\n" : ", unsigned: set MOBILE_BUNDLE_SIGNING_KEY to publish it.\n"));
  }
  return 0;
}

export { MANIFEST_FILE, ZIP_FILE, buildMobile, runBuild };
