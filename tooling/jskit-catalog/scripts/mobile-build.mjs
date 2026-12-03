import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fileExists } from "./files.mjs";

// `jskit build --mobile`: the app's screens built to be bundled in its Capacitor app. Vite builds with a relative base
// (the screens load from capacitor://localhost or https://localhost, not the server), in the `mobile` mode
// (import.meta.env.MODE, so app code can leave out what only the web wants, such as install prompts), into the
// webDir capacitor.config.json names. The server's address is config.mobile.apiBaseUrl, which the client config
// already carries. JSKIT registers no service worker in an app; the build fails when one lands in the output anyway,
// since a service worker in a bundled app would serve stale screens.

const SERVICE_WORKER_NAMES = Object.freeze(["sw.js", "service-worker.js", "serviceWorker.js"]);

function usage() {
  return "Usage: jskit build --mobile [--root <path>]  (the web build stays npm run build)";
}

function parseBuildArgs(argv) {
  const options = { mobile: false, appRoot: process.cwd() };
  const args = [...argv];
  while (args.length > 0) {
    const argument = String(args.shift());
    if (argument === "--mobile") {
      options.mobile = true;
    } else if (argument === "--root") {
      const value = String(args.shift() || "").trim();
      if (!value) throw new Error("--root requires a path.");
      options.appRoot = path.resolve(value);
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

/**
 * Builds the app's screens for its Capacitor app.
 * @param {{ appRoot: string, build?: (appRoot: string, args: string[]) => Promise<void> }} options
 * @returns {Promise<{ webDir: string, apiBaseUrl: string }>}
 */
async function buildMobile({ appRoot, build = runVite }) {
  const webDir = await readWebDir(appRoot);
  const apiBaseUrl = await readApiBaseUrl(appRoot);
  await build(appRoot, ["--mode", "mobile", "--base", "./", "--outDir", webDir, "--emptyOutDir"]);
  const workers = await serviceWorkersIn(path.join(appRoot, webDir));
  if (workers.length > 0) {
    throw new Error(`The mobile build holds a service worker, which a bundled app must not: ${workers.map((file) => path.relative(appRoot, file)).join(", ")}.`);
  }
  return { webDir, apiBaseUrl };
}

/** @param {string[]} argv */
async function runBuild(argv) {
  const { appRoot } = parseBuildArgs(argv);
  const { webDir, apiBaseUrl } = await buildMobile({ appRoot });
  process.stdout.write(`Mobile build in ${webDir}, calling ${apiBaseUrl}. Next: npx cap sync\n`);
  return 0;
}

export { buildMobile, runBuild };
